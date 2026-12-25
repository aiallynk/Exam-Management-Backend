import { randomUUID } from 'node:crypto';
import { format as formatWithUtil } from 'node:util';
import pino from 'pino';
import pinoHttp from 'pino-http';
import prettyStream from 'pino-pretty';
import config from '../config/env.js';

// ─────────────────────────────────────────────────────────────────────────────
// Xamigo backend logger
//
// One logger, two faces:
//   • Local / staging  → colourful, emoji-tagged, human-readable lines.
//   • Production        → newline-delimited JSON (NDJSON) on stdout, the shape
//                         every log pipeline (Datadog / Loki / CloudWatch /
//                         ELK) ingests without a parser.
//
// Toggle the pretty face on anywhere with  LOG_PRETTY=true .
// Force JSON anywhere with                 LOG_PRETTY=false .
// Change verbosity with                    LOG_LEVEL=debug|info|warn|error .
// ─────────────────────────────────────────────────────────────────────────────

const ENV = config.nodeEnv || 'development';
const IS_PROD = ENV === 'production';
// `node --test` runs each file in a child process that carries this marker,
// even when NODE_ENV itself is left as "development".
const IS_TEST = ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);

const envFlag = (name) => {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return undefined;
};

// Tests get a silent, transport-free logger (no pino-pretty worker thread to
// leak into the node:test reporter or hold the process open).
const PRETTY = envFlag('LOG_PRETTY') ?? (!IS_PROD && !IS_TEST);
const LEVEL = String(process.env.LOG_LEVEL || '').trim().toLowerCase()
  || (IS_TEST ? 'silent' : IS_PROD ? 'info' : 'debug');

// Level → badge. Kept out of the JSON payload (pino writes `level` as a number
// there); this is purely for the pretty renderer.
const LEVEL_BADGE = {
  trace: '🔬 TRACE',
  debug: '🐛 DEBUG',
  info: '💡 INFO',
  warn: '⚠️  WARN',
  error: '🔴 ERROR',
  fatal: '💀 FATAL',
};

const EVENT_BADGE = {
  success: '✅ OK',
  startup: '🚀 BOOT',
  shutdown: '🛑 STOP',
  http: '🌐 HTTP',
  db: '🗄️  DB',
  job: '⚙️  JOB',
  security: '🔒 SEC',
};

// Secrets never reach a log sink, pretty or JSON.
const REDACT_PATHS = [
  'password', '*.password', '*.passwordHash', '*.currentPassword', '*.newPassword',
  'token', '*.token', '*.accessToken', '*.refreshToken', '*.idToken', '*.jwt',
  'secret', '*.secret', 'apiKey', '*.apiKey', 'api_key', '*.api_key',
  'authorization', '*.authorization', 'otp', '*.otp',
  'req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
];

// Colour + dim codes only when writing to an interactive terminal
// (`npm run dev`); a piped/collected stream stays plain text.
const USE_COLOR = Boolean(process.stdout.isTTY);
const dim = (text) => (USE_COLOR ? `\x1b[2m${text}\x1b[0m` : text);

// pino-pretty is attached as an in-process stream (not a worker-thread
// transport) so the function-valued prettifiers below actually run — worker
// transports structured-clone their options and cannot carry a function.
// Production never takes this path: it emits plain NDJSON on stdout.
const destination = PRETTY
  ? prettyStream({
      colorize: USE_COLOR,
      translateTime: 'SYS:HH:MM:ss.l',
      ignore: 'pid,hostname,service,env,evt,scope,component,context,reqId',
      singleLine: false,
      errorLikeObjectKeys: ['err', 'error'],
      messageFormat: (log, messageKey) => {
        const scope = log.scope || log.component || log.context;
        const msg = log[messageKey];
        return scope ? `${dim(`[${scope}]`)} ${msg}` : msg;
      },
      customPrettifiers: {
        time: (ts) => dim(ts),
        level: (_lvlValue, _key, log, extras) => {
          const label = String(extras?.label || '').toLowerCase();
          const badge = EVENT_BADGE[log?.evt] || LEVEL_BADGE[label] || label.toUpperCase();
          const colorize = extras?.colors?.[label];
          return typeof colorize === 'function' ? colorize(badge) : badge;
        },
      },
    })
  : undefined;

const baseOptions = {
  level: LEVEL,
  base: { service: 'xamigo-api', env: ENV },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: { paths: REDACT_PATHS, censor: '••redacted••' },
};

export const logger = destination ? pino(baseOptions, destination) : pino(baseOptions);

// A namespaced child logger, e.g. `const log = childLogger('answer-scripts')`.
export const childLogger = (scope, bindings = {}) => logger.child({ scope, ...bindings });

// ── Back-compatible helpers (drop-in for the previous logger API) ────────────

const splitScope = (message) => {
  const text = String(message ?? '');
  const match = text.match(/^\s*\[([A-Za-z0-9_.:\- ]{1,48})\]\s*/);
  return match ? { scope: match[1].trim(), message: text.slice(match[0].length) } : { scope: undefined, message: text };
};

// `context` is historically either a "scope" string or an object shaped like
// { context: 'scope.name', ...extraFields }. Both are supported.
const normalizeContext = (context) => {
  if (context && typeof context === 'object') {
    const { context: scope, ...fields } = context;
    return { scope: scope ? String(scope) : undefined, fields };
  }
  return { scope: context ? String(context) : undefined, fields: {} };
};

const emit = (level, message, context, extra = {}) => {
  const ctx = normalizeContext(context);
  const fromMessage = splitScope(message);
  logger[level](
    { ...(ctx.scope || fromMessage.scope ? { scope: ctx.scope || fromMessage.scope } : {}), ...ctx.fields, ...extra },
    fromMessage.message || '(no message)',
  );
};

export const logError = (error, context = '') => {
  if (error instanceof Error) {
    const ctx = normalizeContext(context);
    logger.error(
      { ...(ctx.scope ? { scope: ctx.scope } : {}), ...ctx.fields, err: error },
      error.message || 'error',
    );
    return;
  }
  emit('error', error, context);
};

export const logWarn = (message, context = '') => emit('warn', message, context);
export const logInfo = (message, context = '') => emit('info', message, context);
export const logDebug = (message, context = '') => emit('debug', message, context);

export const logSuccess = (message, meta = {}) => {
  const { scope, message: msg } = splitScope(message);
  logger.info({ evt: 'success', ...(scope ? { scope } : {}), ...meta }, msg);
};

// ── HTTP access log (replaces morgan) ───────────────────────────────────────

const statusEmoji = (code) => {
  if (code >= 500) return '🔥';
  if (code >= 400) return '🚫';
  if (code >= 300) return '↪️';
  if (code >= 200) return '✅';
  return '·';
};

const IGNORED_LOG_PATHS = /\/(ping|health|healthz|livez|readyz|favicon\.ico)$/;

export const requestLogger = pinoHttp({
  logger,
  genReqId: (req, res) => {
    const incoming = req.headers['x-request-id'] || req.headers['x-correlation-id'];
    const id = (typeof incoming === 'string' && incoming.slice(0, 64)) || randomUUID();
    res.setHeader('x-request-id', id);
    return id;
  },
  autoLogging: {
    ignore: (req) => {
      const url = (req.url || '').split('?')[0];
      return IGNORED_LOG_PATHS.test(url) || url.startsWith('/assets') || url.startsWith('/uploads');
    },
  },
  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) return 'error';
    if (res.statusCode >= 400) return 'warn';
    if (res.statusCode >= 300) return 'silent';
    return 'info';
  },
  customSuccessMessage: (req, res, responseTime) =>
    `${statusEmoji(res.statusCode)} ${res.statusCode} ${req.method} ${(req.originalUrl || req.url)} — ${responseTime}ms`,
  customErrorMessage: (req, res, err) =>
    `🔥 ${res.statusCode || 500} ${req.method} ${(req.originalUrl || req.url)} — ${err?.message || 'request failed'}`,
  customProps: () => ({ evt: 'http' }),
  serializers: {
    req: (req) => ({ id: req.id, method: req.method, url: req.url, ip: req.remoteAddress }),
    res: (res) => ({ statusCode: res.statusCode }),
  },
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    remove: true,
  },
});

// ── Decorative startup / shutdown lines ─────────────────────────────────────

export const logServerBanner = ({ port, url, apiUrl, lanUrl, nodeVersion } = {}) => {
  if (!PRETTY || !process.stdout.isTTY) {
    logger.info({ evt: 'startup', port, url, apiUrl, lanUrl, nodeVersion, level: LEVEL }, '🚀 Xamigo API is listening');
    return;
  }
  const raw = console._raw?.log || console.log;
  const line = (label, value) => raw.call(console, `  \x1b[2m${label.padEnd(11)}\x1b[0m ${value}`);
  raw.call(console, '');
  raw.call(console, '  \x1b[1m\x1b[36m🚀  Xamigo API\x1b[0m  \x1b[32m● online\x1b[0m');
  line('Local', `\x1b[4mhttp://localhost:${port}\x1b[0m`);
  if (lanUrl) line('Network', `\x1b[4m${lanUrl}\x1b[0m`);
  if (apiUrl) line('API base', apiUrl);
  line('Env', `${ENV}${IS_PROD ? '' : '  \x1b[2m(pretty logs — set LOG_PRETTY=false for JSON)\x1b[0m'}`);
  line('Log level', LEVEL);
  if (nodeVersion) line('Node', nodeVersion);
  raw.call(console, '');
};

export const logShutdown = (signal, meta = {}) => {
  logger.info({ evt: 'shutdown', signal, ...meta }, `🛑 Shutting down (${signal})`);
};

// ── console.* bridge ───────────────────────────────────────────────────────
// The codebase has ~570 direct console.* calls. Rather than rewrite each one,
// route them through pino so every line gets a level, a timestamp, structure,
// redaction and the same pretty/JSON treatment. Opt out with
// LOG_CONSOLE_BRIDGE=false. Never active under NODE_ENV=test (keeps the test
// reporter output clean) unless LOG_PRETTY=true is explicitly set.

let bridged = false;

const buildConsoleForwarder = (level) => (...args) => {
  let err;
  const errorArg = args.find((arg) => arg instanceof Error);
  if (errorArg) err = errorArg;

  let message;
  if (errorArg && args.length <= 2) {
    const label = args.find((arg) => typeof arg === 'string');
    message = label ? label.replace(/:\s*$/, '') : errorArg.message;
  } else {
    message = formatWithUtil(...args);
  }

  const { scope, message: cleaned } = splitScope(message);
  logger[level]({ ...(scope ? { scope } : {}), ...(err ? { err } : {}) }, cleaned || '(empty log)');
};

export const installConsoleBridge = () => {
  if (bridged) return;
  if (envFlag('LOG_CONSOLE_BRIDGE') === false) return;
  if (IS_TEST && envFlag('LOG_PRETTY') !== true) return;

  console._raw = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
  };

  console.log = buildConsoleForwarder('info');
  console.info = buildConsoleForwarder('info');
  console.warn = buildConsoleForwarder('warn');
  console.error = buildConsoleForwarder('error');
  console.debug = buildConsoleForwarder('debug');
  bridged = true;
};

export default logger;

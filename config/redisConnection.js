import IORedis from 'ioredis';
import { logger } from '../utils/logger.js';

// ─────────────────────────────────────────────────────────────────────────────
// Canonical Redis / BullMQ connection configuration.
//
// Every queue, worker, and job-status store in the backend reaches Redis
// through THIS module so local development, CI, and production all resolve the
// same effective connection from ONE environment variable:
//
//     REDIS_URL
//
//   local dev   REDIS_URL=redis://127.0.0.1:6379   (see docs/LOCAL_REDIS_DEVELOPMENT.md)
//   production  REDIS_URL=rediss://<managed-host>:<port>   (env-driven, never hardcoded here)
//
// BullMQ requires `maxRetriesPerRequest: null` and `enableReadyCheck: false`
// on the ioredis client it is handed; both are applied here so no call site
// has to remember them. Nothing in this file logs the URL, its password, or
// any provider credential — only host/port and error codes.
//
// This is NOT a per-request / per-job client factory. Call sites are expected
// to create one connection per role and memoize it (as they already do).
// ─────────────────────────────────────────────────────────────────────────────

export const REDIS_ENV_VAR = 'REDIS_URL';

// Read dynamically every call — tests and `getQueueMode()` toggle
// process.env.REDIS_URL at runtime and expect that to take effect.
export const getRedisUrl = () => String(process.env[REDIS_ENV_VAR] || '').trim();

export const isRedisConfigured = () => getRedisUrl().length > 0;

// Host / port only, parsed defensively. Never returns the password or the full
// URL — safe to log and to return from an authenticated diagnostics endpoint.
export const describeRedisTarget = () => {
  const url = getRedisUrl();
  if (!url) return { configured: false, host: null, port: null, tls: false };
  try {
    const parsed = new URL(url);
    return {
      configured: true,
      host: parsed.hostname || '127.0.0.1',
      port: Number(parsed.port || 6379),
      tls: parsed.protocol === 'rediss:',
    };
  } catch {
    return { configured: true, host: null, port: null, tls: false, unparseable: true };
  }
};

const isLoopbackHost = (host) => host === '127.0.0.1' || host === 'localhost' || host === '::1';

export const isLocalRedisTarget = () => {
  const { host } = describeRedisTarget();
  return host ? isLoopbackHost(host) : false;
};

// Bounded, quiet reconnect. ioredis' default retryStrategy grows without an
// upper bound and logs on every attempt; here the delay is capped at 2s and
// the warning is throttled to one line per client per ~30s. A Redis restart
// still recovers on its own — the delay is bounded, the attempts are not.
const buildConnectionOptions = (role) => {
  let warnedAt = 0;
  return {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    connectTimeout: 10_000,
    retryStrategy: (times) => {
      const delay = Math.min(times * 200, 2000);
      const now = Date.now();
      if (now - warnedAt > 30_000) {
        warnedAt = now;
        const { host, port } = describeRedisTarget();
        logger.warn(
          { evt: 'redis', role, attempt: times, host, port },
          `Redis (${role}) unavailable — retrying every ${delay}ms. Is Redis running? Try \`redis-cli ping\``,
        );
      }
      return delay;
    },
  };
};

// One ioredis client per (role) call site. Memoize the returned client — do
// NOT call this per request or per job.
export const createRedisConnection = (role = 'shared') => {
  const url = getRedisUrl();
  if (!url) {
    throw new Error(
      `${REDIS_ENV_VAR} is not set. Local development expects redis://127.0.0.1:6379 — see docs/LOCAL_REDIS_DEVELOPMENT.md`,
    );
  }
  const client = new IORedis(url, buildConnectionOptions(role));
  client.on('error', (error) => {
    // Error code + message only — never the URL or password.
    logger.debug({ evt: 'redis', role, code: error?.code }, `Redis (${role}) socket error: ${error?.message}`);
  });
  return client;
};

// Short, bounded connectivity probe for diagnostics and health checks. Uses
// its own throwaway client with NO offline queue so it fails fast instead of
// hanging when Redis is down.
export const pingRedis = async ({ timeoutMs = 2000 } = {}) => {
  if (!isRedisConfigured()) return { ok: false, reason: `${REDIS_ENV_VAR} not configured` };
  const probe = new IORedis(getRedisUrl(), {
    maxRetriesPerRequest: 1,
    enableReadyCheck: false,
    enableOfflineQueue: false,
    connectTimeout: timeoutMs,
    retryStrategy: () => null,
    lazyConnect: true,
  });
  probe.on('error', () => {});
  const started = Date.now();
  try {
    await probe.connect();
    const pong = await Promise.race([
      probe.ping(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('ping timed out')), timeoutMs)),
    ]);
    return { ok: pong === 'PONG', latencyMs: Date.now() - started };
  } catch (error) {
    return { ok: false, reason: error?.code || error?.message || 'connection failed' };
  } finally {
    probe.disconnect();
  }
};

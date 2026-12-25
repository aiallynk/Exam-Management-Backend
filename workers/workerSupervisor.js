// Runs under PM2 in place of the always-on knowledge and answer-script
// workers. The backup worker is not managed here: its cron schedules need it
// running all the time.
import '../config/env.js';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Queue } from 'bullmq';
import { createRedisConnection, isRedisConfigured } from '../config/redisConnection.js';
import { QUEUE_NAME, ANSWER_SCRIPT_QUEUE } from '../services/jobs/queueNames.js';
import { createWorkerSupervisor, queuesHaveWork } from '../services/jobs/workerSupervisorService.js';
import { supervisorKey } from '../services/jobs/supervisorState.js';
import { logger } from '../utils/logger.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const setting = (name, fallback, min) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? value : fallback;
};
const IDLE_MS = setting('WORKER_IDLE_SHUTDOWN_MS', 60_000, 1000);
const POLL_MS = setting('WORKER_SUPERVISOR_POLL_MS', 3000, 250);
const HEAP_MB = setting('WORKER_MAX_OLD_SPACE_MB', 512, 128);

if (!isRedisConfigured()) {
  console.error('[worker-supervisor] REDIS_URL is required.');
  process.exit(1);
}

const connection = createRedisConnection('worker-supervisor');
const prefix = process.env.JOB_QUEUE_PREFIX || 'xamigo';

const groups = [
  { name: 'knowledge', script: 'workers/knowledgeWorker.js', queueNames: [QUEUE_NAME] },
  { name: 'answer-script', script: 'workers/answerScriptWorker.js', queueNames: Object.values(ANSWER_SCRIPT_QUEUE) },
].map((group) => ({ ...group, queues: group.queueNames.map((name) => new Queue(name, { connection, prefix })) }));

const supervisor = createWorkerSupervisor({
  groups,
  idleMs: IDLE_MS,
  hasWork: (group, horizonMs) => queuesHaveWork(group.queues, { horizonMs }),
  startWorker: (group) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${HEAP_MB}`, group.script], {
      cwd: root,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    return child;
  },
  log: (level, message, detail = {}) => logger[level]({ evt: 'worker-supervisor', ...detail }, message),
});

let ticking = false;
const tick = async () => {
  if (ticking) return;
  ticking = true;
  try {
    await supervisor.tick();
    await connection.set(supervisorKey(), JSON.stringify({ at: new Date().toISOString(), groups: supervisor.snapshot() }), 'EX', 30);
  } catch (error) {
    logger.warn({ evt: 'worker-supervisor' }, `tick failed: ${error.message}`);
  } finally {
    ticking = false;
  }
};

const timer = setInterval(tick, POLL_MS);
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await supervisor.shutdown();
  await Promise.all(groups.flatMap((group) => group.queues.map((queue) => queue.close().catch(() => {}))));
  connection.disconnect();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

connection.config('GET', 'maxmemory-policy')
  .then(([, policy]) => {
    if (policy !== 'noeviction') logger.error({ evt: 'worker-supervisor', policy }, 'Redis maxmemory-policy must be noeviction or queued jobs can be lost');
  })
  .catch(() => {});

logger.info({ evt: 'worker-supervisor', idleMs: IDLE_MS, pollMs: POLL_MS }, 'worker supervisor started');
void tick();

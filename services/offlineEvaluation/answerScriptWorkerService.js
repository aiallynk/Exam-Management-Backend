import { Worker, DelayedError } from 'bullmq';
import offlineEvaluationConfig from '../../config/offlineEvaluationConfig.js';
import { getRedisUrl, createRedisConnection } from '../../config/redisConnection.js';
import { ANSWER_SCRIPT_QUEUE } from './answerScriptQueueService.js';
import { startAnswerScriptStaleSweep } from './answerScriptStaleSweep.js';
import { readOnDemandWorkerState } from '../jobs/supervisorState.js';
import { executeAnswerScriptJob, markAnswerScriptJobPermanentlyFailed } from './answerScriptJobHandlers.js';
import { logError } from '../../utils/logger.js';

const PREFIX = process.env.JOB_QUEUE_PREFIX || 'xamigo';
// Short and renewed while the job runs, so permits held by a killed worker
// free themselves in a minute instead of stalling that uploader for ten.
const PERMIT_TTL_MS = 60_000;
const HEARTBEAT_TTL_SECONDS = 60;
const workers = [];
let redis;
let heartbeatTimer;
let staleSweepTimer;

const acquireScript = `
local tenant = tonumber(redis.call('GET', KEYS[1]) or '0')
local uploader = tonumber(redis.call('GET', KEYS[2]) or '0')
if tenant >= tonumber(ARGV[1]) or uploader >= tonumber(ARGV[2]) then return 0 end
redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
redis.call('INCR', KEYS[2])
redis.call('PEXPIRE', KEYS[2], ARGV[3])
return 1
`;

const releaseScript = `
for index = 1, 2 do
  local current = tonumber(redis.call('GET', KEYS[index]) or '0')
  if current <= 1 then redis.call('DEL', KEYS[index]) else redis.call('DECR', KEYS[index]) end
end
return 1
`;

const permitKeys = (job, resourceClass) => [
  `${PREFIX}:answer-script:permit:${resourceClass}:tenant:${job.data.tenantId}`,
  `${PREFIX}:answer-script:permit:${resourceClass}:uploader:${job.data.tenantId}:${job.data.uploaderId}`,
];

const acquirePermit = async (job, resourceClass) => Number(await redis.eval(
  acquireScript,
  2,
  ...permitKeys(job, resourceClass),
  offlineEvaluationConfig.MAX_ACTIVE_PER_TENANT,
  offlineEvaluationConfig.MAX_ACTIVE_PER_UPLOADER,
  PERMIT_TTL_MS,
)) === 1;

const releasePermit = async (job, resourceClass) => redis.eval(releaseScript, 2, ...permitKeys(job, resourceClass));

const renewPermit = (job, resourceClass) => setInterval(() => {
  void Promise.all(permitKeys(job, resourceClass).map((key) => redis.pexpire(key, PERMIT_TTL_MS)))
    .catch((error) => logError(error, { context: 'answerScriptWorker.renewPermit', jobId: job.id }));
}, PERMIT_TTL_MS / 3);

const createWorker = ({ queueName, resourceClass, concurrency, limiter }) => {
  const connection = createRedisConnection(`answer-script-worker-${resourceClass}`);
  const worker = new Worker(
    queueName,
    async (job, token) => {
      const acquired = await acquirePermit(job, resourceClass);
      if (!acquired) {
        // Put the job back without consuming an attempt. This makes another
        // uploader's waiting job eligible instead of holding a worker slot.
        await job.moveToDelayed(Date.now() + 750 + Math.floor(Math.random() * 500), token);
        throw new DelayedError();
      }
      const renewal = renewPermit(job, resourceClass);
      try {
        return await executeAnswerScriptJob(job);
      } finally {
        clearInterval(renewal);
        await releasePermit(job, resourceClass).catch((error) => logError(error, { context: 'answerScriptWorker.releasePermit', jobId: job.id }));
      }
    },
    {
      connection,
      prefix: PREFIX,
      concurrency,
      ...(limiter ? { limiter } : {}),
    },
  );
  worker.on('failed', async (job, error) => {
    if (error instanceof DelayedError) return;
    logError(error, { context: 'answerScriptWorker.failed', queueName, jobId: job?.id, stage: job?.name });
    const attempts = Number(job?.opts?.attempts || 1);
    // A job that stalled too often fails as unrecoverable before using up its attempts.
    if (error?.name === 'UnrecoverableError' || Number(job?.attemptsMade || 0) >= attempts) await markAnswerScriptJobPermanentlyFailed(job, error);
  });
  workers.push(worker);
  return worker;
};

const touchHeartbeat = async () => {
  await redis.set(`${PREFIX}:answer-script-worker:heartbeat`, new Date().toISOString(), 'EX', HEARTBEAT_TTL_SECONDS);
};

export const startAnswerScriptWorkers = () => {
  if (!getRedisUrl()) throw new Error('REDIS_URL is required for answer-script workers.');
  if (workers.length) return workers;
  redis = createRedisConnection('answer-script-worker-permits');
  createWorker({
    queueName: ANSWER_SCRIPT_QUEUE.DOCUMENT,
    resourceClass: 'document',
    concurrency: offlineEvaluationConfig.DOCUMENT_CONCURRENCY,
  });
  createWorker({
    queueName: ANSWER_SCRIPT_QUEUE.AI,
    resourceClass: 'ai',
    concurrency: offlineEvaluationConfig.AI_CONCURRENCY,
    limiter: { max: offlineEvaluationConfig.PROVIDER_REQUESTS_PER_MINUTE, duration: 60_000 },
  });
  createWorker({
    queueName: ANSWER_SCRIPT_QUEUE.RENDER,
    resourceClass: 'render',
    concurrency: offlineEvaluationConfig.RENDER_CONCURRENCY,
  });
  heartbeatTimer = setInterval(() => void touchHeartbeat().catch((error) => logError(error, { context: 'answerScriptWorker.heartbeat' })), 15_000);
  staleSweepTimer = startAnswerScriptStaleSweep();
  void touchHeartbeat();
  return workers;
};

export const getAnswerScriptWorkerHeartbeat = async () => {
  if (!getRedisUrl()) return { status: 'UNAVAILABLE', lastSeenAt: null };
  const client = redis || createRedisConnection('answer-script-worker-permits');
  const value = await client.get(`${PREFIX}:answer-script-worker:heartbeat`);
  const fresh = Boolean(value) && Date.now() - new Date(value).getTime() <= 45_000;
  const onDemand = fresh ? null : await readOnDemandWorkerState(client, 'answer-script');
  if (!redis) await client.quit();
  if (onDemand === 'idle') return { status: 'IDLE', lastSeenAt: value || null };
  return { status: fresh ? 'HEALTHY' : 'STALE', lastSeenAt: value || null };
};

export const stopAnswerScriptWorkers = async () => {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  if (staleSweepTimer) clearInterval(staleSweepTimer);
  staleSweepTimer = null;
  await Promise.all(workers.splice(0).map((worker) => worker.close()));
  if (redis) await redis.quit();
  redis = null;
};

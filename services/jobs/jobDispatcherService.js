import { Queue } from 'bullmq';
import { logError } from '../../utils/logger.js';
import {
  getRedisUrl,
  createRedisConnection,
  describeRedisTarget,
} from '../../config/redisConnection.js';
import { executeKnowledgeJob } from './knowledgeJobHandlers.js';
import { saveJobStatus, getJobStatusRecord } from './jobStatusService.js';
import { markQuestionGenerationPermanentlyFailed } from './questionGenerationJobHandler.js';
import { withBoundedWorkloadConcurrency } from '../aiGenerationConcurrencyService.js';
import { QUEUE_NAME } from './queueNames.js';
import { removeFinishedJob } from './finishedJobCleanup.js';

export const JOB_TYPES = Object.freeze({
  CONTENT_INGESTION: 'CONTENT_INGESTION',
  CONTENT_INDEXING: 'CONTENT_INDEXING',
  CONTENT_EMBEDDING: 'CONTENT_EMBEDDING',
  QUESTION_MEMORY_INDEX: 'QUESTION_MEMORY_INDEX',
  QUESTION_EMBEDDING: 'QUESTION_EMBEDDING',
  QUESTION_GENERATION: 'QUESTION_GENERATION',
  GUIDELINE_INGESTION: 'GUIDELINE_INGESTION',
  GUIDELINE_INTERPRETATION: 'GUIDELINE_INTERPRETATION',
  ANSWER_SCRIPT_INGESTION: 'ANSWER_SCRIPT_INGESTION',
  ANSWER_SCRIPT_VISION: 'ANSWER_SCRIPT_VISION',
  ANSWER_SCRIPT_MAPPING: 'ANSWER_SCRIPT_MAPPING',
  ANSWER_SCRIPT_EVALUATION: 'ANSWER_SCRIPT_EVALUATION',
  EVALUATED_PDF_GENERATION: 'EVALUATED_PDF_GENERATION',
});

export const QUEUE_MODE = Object.freeze({
  DURABLE_QUEUE: 'DURABLE_QUEUE',
  IN_PROCESS_FALLBACK: 'IN_PROCESS_FALLBACK',
  UNAVAILABLE: 'UNAVAILABLE',
});

export { QUEUE_NAME };

let connection = null;
let queue = null;

// A durable enqueue must never hang the HTTP request that triggered it. BullMQ
// clients run with `maxRetriesPerRequest: null`, so a `queue.add()` issued
// while Redis is unreachable would queue forever instead of failing. This caps
// the wait; the caller (routes/ai.js) turns the rejection into a clean 503.
const ENQUEUE_TIMEOUT_MS = Number(process.env.JOB_ENQUEUE_TIMEOUT_MS || 5000);

const withEnqueueTimeout = (promise) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(
    () => reject(Object.assign(
      new Error('Timed out enqueuing job — the Redis-backed queue is unavailable.'),
      { code: 'QUEUE_ENQUEUE_TIMEOUT' },
    )),
    ENQUEUE_TIMEOUT_MS,
  )),
]);

export const getQueueMode = () => {
  if (getRedisUrl()) return QUEUE_MODE.DURABLE_QUEUE;
  if (process.env.NODE_ENV === 'production') return QUEUE_MODE.UNAVAILABLE;
  return QUEUE_MODE.IN_PROCESS_FALLBACK;
};

export const getQueueHealth = async () => {
  const mode = getQueueMode();
  const target = describeRedisTarget();
  const redis = { connected: false, host: target.host, port: target.port };
  if (mode === QUEUE_MODE.UNAVAILABLE) return { status: 'UNAVAILABLE', mode, redis, reason: 'Redis not configured in production' };
  if (mode === QUEUE_MODE.IN_PROCESS_FALLBACK) return { status: 'DEGRADED', mode, redis, reason: 'In-process fallback (development only)' };
  try {
    const q = getQueue();
    if (!q) return { status: 'UNAVAILABLE', mode, redis, reason: 'Queue not initialized' };
    // `prioritized` and `delayed` matter here: every QUESTION_GENERATION job is
    // enqueued with a priority, so BullMQ places it in the prioritized ZSET,
    // not the plain `waiting` list. Counting only `waiting` would report an
    // empty queue while a real backlog waits for a worker.
    const counts = await q.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed', 'completed');
    const pending = (counts.waiting || 0) + (counts.prioritized || 0) + (counts.delayed || 0);
    return { status: 'HEALTHY', mode, redis: { ...redis, connected: true }, counts: { ...counts, pending } };
  } catch (error) {
    return { status: 'DEGRADED', mode, redis, reason: error.message };
  }
};

const getConnection = () => {
  if (!connection) {
    if (!getRedisUrl()) return null;
    connection = createRedisConnection('knowledge-queue');
  }
  return connection;
};

const getQueue = () => {
  if (!queue) {
    const conn = getConnection();
    if (!conn) return null;
    queue = new Queue(QUEUE_NAME, {
      connection: conn,
      prefix: process.env.JOB_QUEUE_PREFIX || 'xamigo',
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 500,
        removeOnFail: 1000,
      },
    });
  }
  return queue;
};

export const dispatchJob = async ({ jobType, tenantId, correlationId, payload = {}, priority = undefined }) => {
  const mode = getQueueMode();
  // BullMQ >= 5.x rejects a custom job id containing ":" (it is the internal
  // key separator). Keep the id readable but colon-free and stable across the
  // durable and in-process paths.
  const jobId = `${jobType}__${correlationId || Date.now()}`;

  if (mode === QUEUE_MODE.DURABLE_QUEUE) {
    const q = getQueue();
    if (!q) throw new Error('Durable job queue is not available.');
    // Fail fast and clearly when Redis is down rather than letting the add
    // sit in ioredis' command queue until the request times out.
    if (connection && !['ready', 'connecting', 'connect', 'reconnecting'].includes(connection.status)) {
      throw Object.assign(
        new Error('The Redis-backed job queue is unavailable.'),
        { code: 'QUEUE_UNAVAILABLE' },
      );
    }
    // BullMQ treats lower positive values as higher priority. Callers only
    // supply a value when they have a real scheduling reason (for example,
    // generation jobs use a tenant-local depth so one burst does not sit in
    // front of every other tenant's first job). Never use this as an
    // authorization or admission-control mechanism.
    const options = { jobId };
    // One durable queue has explicit workload classes: interactive question
    // generation is dequeued before ingestion/reprocessing, while its caller
    // supplied tenant-depth priority still prevents one tenant burst from
    // permanently jumping every other tenant's first job.
    const defaultPriority = jobType === JOB_TYPES.QUESTION_GENERATION
      ? 1
      : [JOB_TYPES.CONTENT_INGESTION, JOB_TYPES.CONTENT_INDEXING, JOB_TYPES.CONTENT_EMBEDDING].includes(jobType)
        ? 50
        : undefined;
    const effectivePriority = Number.isInteger(priority) && priority > 0 ? priority : defaultPriority;
    if (Number.isInteger(effectivePriority) && effectivePriority > 0) options.priority = effectivePriority;
    await withEnqueueTimeout((async () => {
      // Every dispatch is a request to do the work, so a retained finished
      // job (re-index, retry) must not swallow it.
      await removeFinishedJob(q, jobId, { includeCompleted: true });
      await q.add(jobType, { tenantId, correlationId, payload }, options);
    })());
    await saveJobStatus(jobId, { jobType, tenantId, correlationId, status: 'QUEUED', progress: 0 });
    return { jobId, mode, status: 'QUEUED' };
  }

  if (mode === QUEUE_MODE.UNAVAILABLE) {
    throw new Error('Durable job processing is required in production but Redis is not configured.');
  }

  await saveJobStatus(jobId, { jobType, tenantId, correlationId, status: 'PROCESSING', progress: 0 });
  setImmediate(async () => {
    try {
      const ingestionJob = [JOB_TYPES.CONTENT_INGESTION, JOB_TYPES.CONTENT_INDEXING, JOB_TYPES.CONTENT_EMBEDDING].includes(jobType);
      const result = (jobType === JOB_TYPES.QUESTION_GENERATION || ingestionJob)
        ? await withBoundedWorkloadConcurrency({
          workload: jobType === JOB_TYPES.QUESTION_GENERATION ? 'GENERATION_JOB' : 'INGESTION',
          fn: () => executeKnowledgeJob(jobType, { tenantId, correlationId, payload, job: { id: jobId } }),
        })
        : await executeKnowledgeJob(jobType, { tenantId, correlationId, payload, job: { id: jobId } });
      await saveJobStatus(jobId, { jobType, tenantId, correlationId, status: 'COMPLETED', progress: 100, result });
    } catch (error) {
      logError(error, { context: 'jobDispatcherService.inProcess', jobType, jobId, tenantId });
      await saveJobStatus(jobId, { jobType, tenantId, correlationId, status: 'FAILED', error: error.message, code: error.code || null });
      if (jobType === JOB_TYPES.QUESTION_GENERATION) {
        await markQuestionGenerationPermanentlyFailed({ tenantId, generationRunId: payload.generationRunId, error });
      }
    }
  });
  return { jobId, mode, status: 'PROCESSING' };
};

export const getJobStatus = async (jobId) => getJobStatusRecord(jobId);

export const closeJobDispatcher = async () => {
  if (queue) await queue.close();
  if (connection) await connection.quit();
  queue = null;
  connection = null;
};

import { Worker } from 'bullmq';
import { QUEUE_NAME, getQueueMode, QUEUE_MODE } from './jobDispatcherService.js';
import { getRedisUrl, createRedisConnection } from '../../config/redisConnection.js';
import { executeKnowledgeJob } from './knowledgeJobHandlers.js';
import { saveJobStatus } from './jobStatusService.js';
import { isNonRetryableJobError } from './jobErrors.js';
import { logError } from '../../utils/logger.js';
import { markQuestionGenerationPermanentlyFailed } from './questionGenerationJobHandler.js';
import { withBoundedWorkloadConcurrency } from '../aiGenerationConcurrencyService.js';
import { JOB_TYPES } from './jobDispatcherService.js';
import { readOnDemandWorkerState } from './supervisorState.js';

const WORKER_HEARTBEAT_KEY = 'xamigo:knowledge-worker:heartbeat';
const HEARTBEAT_INTERVAL_MS = 15000;

let heartbeatTimer = null;
let heartbeatRedis = null;

const touchHeartbeat = async () => {
  if (!getRedisUrl()) return;
  if (!heartbeatRedis) heartbeatRedis = createRedisConnection('knowledge-worker-heartbeat');
  await heartbeatRedis.set(WORKER_HEARTBEAT_KEY, new Date().toISOString(), 'EX', 60);
};

export const getWorkerHeartbeat = async () => {
  if (!getRedisUrl()) return { status: 'UNAVAILABLE', reason: 'REDIS_URL not configured' };
  const client = heartbeatRedis || createRedisConnection('knowledge-worker-heartbeat');
  const value = await client.get(WORKER_HEARTBEAT_KEY);
  if (value && Date.now() - new Date(value).getTime() <= 45000) return { status: 'HEALTHY', lastSeenAt: value };
  if (await readOnDemandWorkerState(client, 'knowledge') === 'idle') return { status: 'IDLE', lastSeenAt: value || null };
  return { status: 'STALE', lastSeenAt: value || null };
};

export const createKnowledgeWorker = () => {
  const mode = getQueueMode();
  if (mode !== QUEUE_MODE.DURABLE_QUEUE) {
    throw new Error('Knowledge worker requires REDIS_URL and DURABLE_QUEUE mode.');
  }
  const connection = createRedisConnection('knowledge-worker');
  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      const jobId = job.id;
      const jobType = job.name;
      const { tenantId, correlationId, payload } = job.data || {};
      await saveJobStatus(jobId, {
        jobType,
        tenantId,
        correlationId,
        status: 'PROCESSING',
        progress: 0,
        attemptsMade: job.attemptsMade,
      });
      try {
        const contentIngestionTypes = new Set([
          JOB_TYPES.CONTENT_INGESTION,
          JOB_TYPES.CONTENT_INDEXING,
          JOB_TYPES.CONTENT_EMBEDDING,
        ]);
        const bounded = jobType === JOB_TYPES.QUESTION_GENERATION || contentIngestionTypes.has(jobType);
        const result = bounded
          ? await withBoundedWorkloadConcurrency({
            workload: jobType === JOB_TYPES.QUESTION_GENERATION ? 'GENERATION_JOB' : 'INGESTION',
            fn: () => executeKnowledgeJob(jobType, { tenantId, correlationId, payload, job }),
          })
          : await executeKnowledgeJob(jobType, { tenantId, correlationId, payload, job });
        await saveJobStatus(jobId, {
          jobType,
          tenantId,
          correlationId,
          status: 'COMPLETED',
          progress: 100,
          result,
          attemptsMade: job.attemptsMade,
        });
        return result;
      } catch (error) {
        await saveJobStatus(jobId, {
          jobType,
          tenantId,
          correlationId,
          status: 'FAILED',
          error: error.message,
          code: error.code || null,
          attemptsMade: job.attemptsMade,
        });
        if (isNonRetryableJobError(error)) throw error;
        throw error;
      }
    },
    {
      connection,
      prefix: process.env.JOB_QUEUE_PREFIX || 'xamigo',
      concurrency: Number(process.env.KNOWLEDGE_WORKER_CONCURRENCY || 2),
    }
  );

  worker.on('failed', (job, error) => {
    logError(error, { context: 'knowledgeWorker.failed', jobId: job?.id, jobType: job?.name });
    if (
      job?.name === 'QUESTION_GENERATION'
      && (error?.name === 'UnrecoverableError' || Number(job?.attemptsMade || 0) >= Number(job?.opts?.attempts || 1))
    ) {
      void markQuestionGenerationPermanentlyFailed({
        tenantId: job?.data?.tenantId,
        generationRunId: job?.data?.payload?.generationRunId,
        error,
      }).catch((markError) => logError(markError, { context: 'knowledgeWorker.questionGenerationFailure', jobId: job?.id }));
    }
  });

  heartbeatTimer = setInterval(() => {
    touchHeartbeat().catch((error) => logError(error, { context: 'knowledgeWorker.heartbeat' }));
  }, HEARTBEAT_INTERVAL_MS);
  void touchHeartbeat();

  return worker;
};

export const stopKnowledgeWorker = async (worker) => {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  if (worker) await worker.close();
  if (heartbeatRedis) await heartbeatRedis.quit();
  heartbeatRedis = null;
};

// Standalone local Redis / BullMQ diagnostic. Safe to run any time — it opens
// short-lived connections, reads queue counts, and exits. It performs ZERO AI
// calls and never prints the Redis URL, its password, or provider secrets.
//
//   npm run redis:check
//
// Exit code is non-zero when Redis is configured but unreachable.
import '../config/env.js';
import {
  describeRedisTarget,
  isRedisConfigured,
  isLocalRedisTarget,
  pingRedis,
  createRedisConnection,
} from '../config/redisConnection.js';
import { getQueueMode, getQueueHealth, closeJobDispatcher } from '../services/jobs/jobDispatcherService.js';
import { getWorkerHeartbeat } from '../services/jobs/knowledgeWorkerService.js';
import { getAnswerScriptQueueHealth, closeAnswerScriptQueues } from '../services/offlineEvaluation/answerScriptQueueService.js';

const line = (label, value) => console.log(`${label.padEnd(28)} ${value}`);

const main = async () => {
  const target = describeRedisTarget();
  line('Environment', process.env.NODE_ENV || 'development');
  line('REDIS_URL', isRedisConfigured() ? 'set' : 'NOT SET');
  line('Redis host', target.host || '(n/a)');
  line('Redis port', target.port || '(n/a)');
  line('Redis target', isLocalRedisTarget() ? 'local development' : (target.configured ? 'remote / managed' : '(n/a)'));
  line('Queue mode', getQueueMode());

  const ping = await pingRedis();
  line('Redis', ping.ok ? `CONNECTED (${ping.latencyMs}ms)` : `UNAVAILABLE — ${ping.reason}`);
  if (!ping.ok && isRedisConfigured()) process.exitCode = 1;

  if (ping.ok) {
    const client = createRedisConnection('diagnostic');
    try {
      const [, policy] = await client.config('GET', 'maxmemory-policy');
      line('Redis eviction policy', policy === 'noeviction' ? policy : `${policy} — must be noeviction`);
      if (policy !== 'noeviction') process.exitCode = 1;
    } catch {
      line('Redis eviction policy', 'not readable (CONFIG disabled)');
    } finally {
      client.disconnect();
    }
  }

  try {
    const qh = await getQueueHealth();
    line('Question generation queue', `${qh.status} ${JSON.stringify(qh.counts || {})}`);
  } catch (error) {
    line('Question generation queue', `ERROR — ${error.message}`);
  }

  try {
    const worker = await getWorkerHeartbeat();
    line('Question generation worker', `${worker.status}${worker.lastSeenAt ? ` (last seen ${worker.lastSeenAt})` : ''}`);
  } catch (error) {
    line('Question generation worker', `ERROR — ${error.message}`);
  }

  try {
    const ash = await getAnswerScriptQueueHealth();
    line('Answer-script queues', ash.status);
  } catch (error) {
    line('Answer-script queues', `ERROR — ${error.message}`);
  }

  await closeJobDispatcher().catch(() => {});
  await closeAnswerScriptQueues().catch(() => {});
  process.exit(process.exitCode || 0);
};

main().catch((error) => {
  console.error('redis:check failed:', error?.message || error);
  process.exit(1);
});

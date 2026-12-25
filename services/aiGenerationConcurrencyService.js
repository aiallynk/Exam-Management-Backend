import IORedis from 'ioredis';
import sourceGroundedConfig from '../config/sourceGroundedConfig.js';

// A tiny Redis-backed permit protects a small host from a burst of shards
// across multiple API/worker processes. The fallback is deliberately local
// for development only; production already requires Redis for durable jobs.
const GENERATION_KEY = 'xamigo:ai-generation:permits:v1';
const GENERATION_JOB_KEY = 'xamigo:ai-generation-jobs:permits:v1';
const INGESTION_KEY = 'xamigo:content-ingestion:permits:v1';
const LEASE_MS = 90_000;
let redis = null;
const localState = new Map();

const getRedis = () => {
  if (redis) return redis;
  const url = String(process.env.REDIS_URL || '').trim();
  if (!url) return null;
  redis = new IORedis(url, { maxRetriesPerRequest: 1, enableReadyCheck: false, lazyConnect: true });
  redis.on('error', () => {});
  return redis;
};

const localAcquire = async ({ key, limit }) => new Promise((resolve) => {
  const tryAcquire = () => {
    const active = localState.get(key) || 0;
    if (active < limit) {
      localState.set(key, active + 1);
      resolve(() => localState.set(key, Math.max(0, (localState.get(key) || 1) - 1)));
      return;
    }
    setTimeout(tryAcquire, 20);
  };
  tryAcquire();
});

const redisAcquire = async ({ key, limit }) => {
  const client = getRedis();
  if (!client) return null;
  if (client.status === 'wait') await client.connect();
  // Counter + expiry avoids a dead permit after a crashed worker.  A holder
  // always releases in finally, and a later request can proceed after the
  // bounded lease if a process disappears mid-provider call.
  const acquired = await client.eval(
    "local current = tonumber(redis.call('get', KEYS[1]) or '0'); if current >= tonumber(ARGV[1]) then return 0 end; redis.call('incr', KEYS[1]); redis.call('pexpire', KEYS[1], ARGV[2]); return 1",
    1,
    key,
    limit,
    LEASE_MS,
  );
  if (Number(acquired) !== 1) return false;
  return async () => {
    await client.eval(
      "local current = tonumber(redis.call('get', KEYS[1]) or '0'); if current <= 1 then return redis.call('del', KEYS[1]); end; return redis.call('decr', KEYS[1])",
      1,
      key,
    ).catch(() => {});
  };
};

export const withBoundedWorkloadConcurrency = async ({ workload = 'GENERATION', fn }) => {
  const isGeneration = workload === 'GENERATION';
  const isGenerationJob = workload === 'GENERATION_JOB';
  const key = isGeneration ? GENERATION_KEY : isGenerationJob ? GENERATION_JOB_KEY : INGESTION_KEY;
  const limit = isGeneration
    ? sourceGroundedConfig.GLOBAL_AI_GENERATION_CONCURRENCY
    : isGenerationJob
      ? sourceGroundedConfig.GENERATION_JOB_CONCURRENCY
      : sourceGroundedConfig.CONTENT_INGESTION_CONCURRENCY;
  let release = null;
  // Poll rather than issuing unlimited pending provider requests. This is a
  // fairness/capacity mechanism only; tenant authorization remains upstream.
  while (!release) {
    try {
      const redisResult = await redisAcquire({ key, limit });
      if (typeof redisResult === 'function') release = redisResult;
      else if (redisResult === null) release = await localAcquire({ key, limit });
    } catch {
      release = await localAcquire({ key, limit });
    }
    if (!release) await new Promise((resolve) => setTimeout(resolve, 40));
  }
  try {
    return await fn();
  } finally {
    await release();
  }
};

export const aiGenerationConcurrencyInternals = Object.freeze({ localState });

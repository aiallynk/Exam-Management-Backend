import crypto from 'node:crypto';
import config from '../../config/env.js';
import AIProviderSyncRun from '../../models/AIProviderSyncRun.js';
import AIProviderUsageBucket from '../../models/AIProviderUsageBucket.js';
import AITokenUsage from '../../models/AITokenUsage.js';

const SOURCES = [
  ['completions', '/organization/usage/completions'],
  ['embeddings', '/organization/usage/embeddings'],
  ['images', '/organization/usage/images'],
  ['costs', '/organization/costs'],
];

const adminKey = () => String(config.openaiAdminKey || process.env.OPENAI_ADMIN_KEY || '').trim();

const bucketKey = (source, bucket) => crypto.createHash('sha256').update(JSON.stringify({
  source,
  start: bucket.start_time || bucket.start_time_iso || bucket.timestamp,
  model: bucket.model || bucket?.results?.[0]?.model || '',
  project: bucket.project_id || '',
  key: bucket.api_key_id || '',
  object: bucket.object || '',
})).digest('hex');

const numeric = (...values) => {
  for (const value of values) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
};

export const parseProviderBuckets = (source, payload) => {
  const rows = payload?.data || payload?.buckets || payload?.results || [];
  return rows.flatMap((bucket) => {
    const results = Array.isArray(bucket.results) && bucket.results.length ? bucket.results : [bucket];
    return results.map((result) => ({
      source,
      bucketStart: new Date((bucket.start_time || result.start_time || 0) * (Number(bucket.start_time) > 10_000_000_000 ? 1 : 1000) || bucket.start_time_iso || Date.now()),
      model: String(result.model || bucket.model || ''),
      projectId: String(result.project_id || bucket.project_id || ''),
      apiKeyId: String(result.api_key_id || bucket.api_key_id || ''),
      inputTokens: numeric(result.input_tokens, result.prompt_tokens, bucket.input_tokens),
      outputTokens: numeric(result.output_tokens, result.completion_tokens, bucket.output_tokens),
      cachedInputTokens: numeric(result.input_cached_tokens, result.cached_tokens),
      requests: numeric(result.num_model_requests, result.requests, 1),
      costUsdScaled: Math.round(numeric(result.amount?.value, result.cost, bucket.cost) * 100_000_000),
      idempotencyKey: bucketKey(source, { ...bucket, ...result }),
      raw: { object: result.object || bucket.object || source },
    }));
  });
};

const fetchPage = async (path, params, key) => {
  const url = new URL(`https://api.openai.com/v1${path}`);
  Object.entries(params).forEach(([name, value]) => {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value));
  });
  const response = await fetch(url, { headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body?.error?.message || `OpenAI usage sync failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return body;
};

export const syncOpenAIProviderUsage = async ({ lookbackDays = 7, trigger = 'manual', userId = null } = {}) => {
  const key = adminKey();
  if (!key || key === String(config.openaiApiKey || '').trim()) {
    return {
      status: 'not_configured',
      optional: true,
      message: 'Provider organization reconciliation is optional. Xamigo costs shown here are calculated from locally recorded provider usage and configured rate cards.',
    };
  }
  const run = await AIProviderSyncRun.create({ provider: 'openai', status: 'running', trigger, lookbackDays, triggeredBy: userId });
  const start = Math.floor(Date.now() / 1000) - lookbackDays * 86400;
  let upserted = 0;
  try {
    for (const [source, path] of SOURCES) {
      let page = null;
      do {
        const payload = await fetchPage(path, { start_time: start, bucket_width: '1d', limit: 31, page }, key);
        const buckets = parseProviderBuckets(source, payload);
        for (const bucket of buckets) {
          await AIProviderUsageBucket.updateOne({ idempotencyKey: bucket.idempotencyKey }, { $set: { provider: 'openai', ...bucket } }, { upsert: true });
          upserted += 1;
        }
        page = payload?.next_page || payload?.nextPage || null;
      } while (page);
    }
    const since = new Date(start * 1000);
    const [local] = await AITokenUsage.aggregate([
      { $match: { provider: 'openai', created_at: { $gte: since }, request_status: 'SUCCESS' } },
      { $group: { _id: null, input: { $sum: { $ifNull: ['$input_tokens', '$prompt_tokens'] } }, output: { $sum: { $ifNull: ['$output_tokens', '$completion_tokens'] } } } },
    ]);
    const [provider] = await AIProviderUsageBucket.aggregate([
      { $match: { provider: 'openai', source: 'completions', bucketStart: { $gte: since } } },
      { $group: { _id: null, input: { $sum: '$inputTokens' }, output: { $sum: '$outputTokens' } } },
    ]);
    const localInput = local?.input || 0;
    const providerInput = provider?.input || 0;
    const variance = providerInput > 0 ? Math.abs(localInput - providerInput) / providerInput : 0;
    const status = providerInput === 0 ? 'provider_usage_matched' : variance > 0.15 ? 'variance_detected' : 'provider_usage_matched';
    if (providerInput > 0) {
      await AITokenUsage.updateMany(
        { provider: 'openai', created_at: { $gte: since }, reconciliation_status: { $in: ['pending', 'locally_calculated', null] } },
        { $set: { reconciliation_status: status, provider_sync_at: new Date() } }
      );
    }
    await run.updateOne({ $set: { status: 'succeeded', bucketsUpserted: upserted, completedAt: new Date() } });
    return { status: 'succeeded', bucketsUpserted: upserted, reconciliationStatus: status, localInput, providerInput };
  } catch (error) {
    await run.updateOne({ $set: { status: 'failed', bucketsUpserted: upserted, completedAt: new Date(), errorMessage: String(error.message || error).slice(0, 500) } });
    return { status: 'failed', message: 'Provider sync degraded.', error: String(error.message || error).slice(0, 300) };
  }
};

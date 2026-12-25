import mongoose from 'mongoose';
import AITokenUsage from '../models/AITokenUsage.js';

// Aggregate the provider telemetry that actually belongs to one generation
// run — every provider call tagged with its generationRunId (shard,
// supplement, slot retry, grounding check, candidate embeddings) — so the
// parent AIGenerationRun reflects real provider work even when acceptedCount
// is 0. `acceptedCount: 0` with `providerTokens: 7948` is valid: the creator
// allowance is a different metric and stays at 0.

const toObjectId = (value) => {
  if (!value) return null;
  if (value instanceof mongoose.Types.ObjectId) return value;
  const raw = typeof value === 'object' && value?._id ? value._id : value;
  const str = String(raw || '').trim();
  return mongoose.Types.ObjectId.isValid(str) ? new mongoose.Types.ObjectId(str) : null;
};

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const nullableCount = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

// One diagnostic count chain for the durable result. Some older provider
// adapters cannot expose every lower-level stage; those entries deliberately
// remain null instead of being guessed. `persistedCount` means the final
// result payload persisted on AIGenerationRun, not a later Question-save
// operation in the exam-creation flow.
export const buildGenerationCountTelemetry = ({
  requestedCount = 0,
  resultPayload = {},
  performance = {},
  generationMode = 'STANDARD',
} = {}) => {
  const apiReturnedCount = Array.isArray(resultPayload?.questions)
    ? resultPayload.questions.length
    : 0;
  const sourceGrounded = String(generationMode).toUpperCase() === 'SOURCE_GROUNDED';
  return {
    requestedCount: nullableCount(requestedCount) ?? 0,
    modelReturnedCount: nullableCount(performance.modelReturnedCount ?? performance.generatedCandidateCount),
    parsedCount: nullableCount(performance.parsedCount),
    schemaValidCount: nullableCount(performance.schemaValidCount),
    candidatesBeforeDedup: nullableCount(performance.candidatesBeforeDedup),
    duplicateRejectedCount: nullableCount(performance.duplicateRejectedCount),
    candidatesAfterDedup: nullableCount(performance.candidatesAfterDedup),
    // Compatibility field for historic run rows. New consumers should use the
    // explicit before/rejected/after fields above.
    deduplicatedCount: nullableCount(performance.deduplicatedCount),
    groundingValidCount: sourceGrounded
      ? nullableCount(performance.groundingValidCount ?? performance.acceptedCount)
      : null,
    persistedCount: apiReturnedCount,
    apiReturnedCount,
    // This is client-observed and is intentionally populated only in the
    // browser console trace; a server must not pretend it knows what rendered.
    frontendReceivedCount: null,
    frontendDisplayedCount: null,
  };
};

// Stage durations that are expected to be serial enough to account against a
// run's wall clock. Retry aggregates and legacy aliases are intentionally not
// summed because they overlap provider/grounding work. The remainder is made
// explicit instead of silently disappearing from performance diagnostics.
export const buildGenerationTimingBreakdown = (performance = {}) => {
  const totalMs = nullableCount(performance.totalMs);
  const stages = [
    'sourceAuthorizationMs',
    'sourceDiscoveryMs',
    'queryEmbeddingMs',
    'retrievalMs',
    'evidencePlanningMs',
    'providerGenerationMs',
    'groundingDeterministicMs',
    'groundingProviderMs',
    'noveltyMs',
    'embeddingMs',
    'persistenceMs',
  ];
  const accountedMs = stages.reduce((sum, key) => sum + (nullableCount(performance[key]) || 0), 0);
  return {
    accountedStageMs: accountedMs,
    unaccountedMs: totalMs === null ? null : Math.max(0, totalMs - accountedMs),
  };
};

/**
 * @param {any} runId
 * @returns {Promise<{
 *   providerCalls:number, successfulCalls:number, failedCalls:number,
 *   inputTokens:number, outputTokens:number, totalTokens:number, costUsd:number|null,
 *   pricedOperationCount:number, unpricedOperationCount:number,
 *   bySubOperation: Record<string,{calls:number,totalTokens:number,failed:number}>
 * }>}
 */
export const aggregateRunProviderTelemetry = async (runId) => {
  const resolved = toObjectId(runId);
  const empty = {
    providerCalls: 0, successfulCalls: 0, failedCalls: 0,
    inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null,
    pricedOperationCount: 0, unpricedOperationCount: 0,
    bySubOperation: {},
  };
  if (!resolved) return empty;

  const rows = await AITokenUsage.find({ generation_run_id: resolved })
    .select('prompt_tokens completion_tokens total_tokens cost_usd request_status operation feature')
    .lean();

  const out = { ...empty, bySubOperation: {} };
  for (const row of rows) {
    const ok = row.request_status === 'SUCCESS';
    out.providerCalls += 1;
    if (ok) out.successfulCalls += 1; else out.failedCalls += 1;
    out.inputTokens += num(row.prompt_tokens);
    out.outputTokens += num(row.completion_tokens);
    out.totalTokens += num(row.total_tokens) || (num(row.prompt_tokens) + num(row.completion_tokens));
    const rawCost = row.cost_usd;
    const hasKnownCost = rawCost !== null && rawCost !== undefined && rawCost !== '' && Number.isFinite(Number(rawCost));
    if (hasKnownCost) {
      out.pricedOperationCount += 1;
      out.costUsd = (out.costUsd || 0) + Math.max(0, Number(rawCost));
    } else {
      out.unpricedOperationCount += 1;
    }
    const key = String(row.operation || row.feature || 'UNKNOWN');
    const bucket = out.bySubOperation[key] || {
      calls: 0, totalTokens: 0, failed: 0, pricedOperationCount: 0, unpricedOperationCount: 0, knownCostUsd: null,
    };
    bucket.calls += 1;
    bucket.totalTokens += num(row.total_tokens) || (num(row.prompt_tokens) + num(row.completion_tokens));
    if (!ok) bucket.failed += 1;
    if (hasKnownCost) {
      bucket.pricedOperationCount += 1;
      bucket.knownCostUsd = (bucket.knownCostUsd || 0) + Math.max(0, Number(rawCost));
    } else {
      bucket.unpricedOperationCount += 1;
    }
    out.bySubOperation[key] = bucket;
  }
  if (out.costUsd !== null) out.costUsd = Number(out.costUsd.toFixed(6));
  Object.values(out.bySubOperation).forEach((bucket) => {
    if (bucket.knownCostUsd !== null) bucket.knownCostUsd = Number(bucket.knownCostUsd.toFixed(6));
  });
  return out;
};

/**
 * Mutates `run` in place with aggregated provider telemetry. Caller saves.
 * @param {import('mongoose').Document & Record<string, any>} run
 */
export const applyRunProviderTelemetry = async (run) => {
  if (!run?._id) return run;
  const telemetry = await aggregateRunProviderTelemetry(run._id);
  run.providerTelemetry = telemetry;
  run.performance = {
    ...(run.performance || {}),
    providerGenerationCalls: telemetry.providerCalls,
    inputTokens: telemetry.inputTokens,
    outputTokens: telemetry.outputTokens,
    totalTokens: telemetry.totalTokens,
    providerCostUsd: telemetry.costUsd,
    pricedOperationCount: telemetry.pricedOperationCount,
    unpricedOperationCount: telemetry.unpricedOperationCount,
    ...buildGenerationTimingBreakdown(run.performance || {}),
  };
  return run;
};

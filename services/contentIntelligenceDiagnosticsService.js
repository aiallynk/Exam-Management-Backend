import AIGenerationRun from '../models/AIGenerationRun.js';
import ContextSource from '../models/ContextSource.js';

const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
const percentile = (values, fraction) => {
  const sorted = values.map(numeric).filter((value) => value !== null).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))];
};

export const summarizeOperationalRecords = (records = [], { timingAccessor, failed, failureReason } = {}) => {
  const total = records.length;
  const failedRecords = records.filter((record) => failed?.(record));
  const timings = {};
  const timingKeys = [
    'queueWaitMs', 'extractionMs', 'ocrMs', 'chunkingMs', 'embeddingMs',
    'retrievalMs', 'generationMs', 'groundingMs', 'noveltyMs', 'persistenceMs', 'totalMs',
  ];
  timingKeys.forEach((key) => {
    const values = records.map((record) => timingAccessor?.(record)?.[key]);
    const p50 = percentile(values, 0.5);
    const p95 = percentile(values, 0.95);
    if (p50 !== null || p95 !== null) timings[key] = { p50Ms: p50, p95Ms: p95, samples: values.map(numeric).filter((v) => v !== null).length };
  });
  const reasons = new Map();
  failedRecords.forEach((record) => {
    const reason = String(failureReason?.(record) || 'UNKNOWN').slice(0, 160);
    reasons.set(reason, (reasons.get(reason) || 0) + 1);
  });
  return {
    total,
    failed: failedRecords.length,
    failureRate: total ? Number((failedRecords.length / total).toFixed(4)) : null,
    timings,
    topFailureReasons: [...reasons.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([reason, count]) => ({ reason, count })),
  };
};

const ratioOrNull = (numerator, denominator, decimals = 4) =>
  denominator > 0 ? Number((numerator / denominator).toFixed(decimals)) : null;

const sortedCounts = (counts, limit = 8) => [...counts.entries()]
  .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
  .slice(0, limit)
  .map(([reason, count]) => ({ reason, count }));

// A compact quality view over the newest durable grounded runs. It is derived
// only from persisted counters and slot diagnostics — never source text,
// prompts, answers, or a fabricated "quality score". Older runs that predate
// a metric simply reduce the relevant sample count rather than looking like a
// pass or a zero-cost run.
export const summarizeGenerationQuality = (records = []) => {
  let requestedQuestions = 0;
  let deliveredQuestions = 0;
  let generatedCandidates = 0;
  let candidateSamples = 0;
  let totalTokens = 0;
  let tokenSamples = 0;
  let providerCalls = 0;
  let providerCallSamples = 0;
  let groundingChecked = 0;
  let groundingSupported = 0;
  let noveltyChecked = 0;
  let noveltyRejected = 0;
  let completedRuns = 0;
  let partialRuns = 0;
  const failureCategories = new Map();
  const rejectionReasons = new Map();

  for (const run of records) {
    const performance = run.performance || {};
    const requested = numeric(run.requestedCount ?? performance.requestedQuestionCount);
    const delivered = numeric(run.acceptedCount);
    if (requested !== null) requestedQuestions += Math.max(0, requested);
    if (delivered !== null) deliveredQuestions += Math.max(0, delivered);
    if (String(run.status).toUpperCase() === 'COMPLETED') completedRuns += 1;
    if (['PARTIAL', 'PARTIAL_SUCCESS'].includes(String(run.status).toUpperCase())) partialRuns += 1;

    const candidates = numeric(run.generatedCandidateCount ?? performance.generatedCandidateCount);
    if (candidates !== null) {
      generatedCandidates += Math.max(0, candidates);
      candidateSamples += 1;
    }
    const runTokens = numeric(performance.totalTokens);
    if (runTokens !== null) {
      totalTokens += Math.max(0, runTokens);
      tokenSamples += 1;
    }
    const runProviderCalls = numeric(performance.providerGenerationCalls);
    const groundingCalls = numeric(performance.providerGroundingCalls);
    if (runProviderCalls !== null || groundingCalls !== null) {
      providerCalls += Math.max(0, runProviderCalls || 0) + Math.max(0, groundingCalls || 0);
      providerCallSamples += 1;
    }
    Object.entries(performance.failureCategoryCounts || {}).forEach(([category, count]) => {
      const value = numeric(count);
      if (value !== null && value > 0) failureCategories.set(category, (failureCategories.get(category) || 0) + value);
    });
    Object.entries(run.rejectionReasons || {}).forEach(([reason, count]) => {
      const value = numeric(count);
      if (value !== null && value > 0) rejectionReasons.set(reason, (rejectionReasons.get(reason) || 0) + value);
    });
    const slots = Array.isArray(performance.slotDiagnostics) ? performance.slotDiagnostics : [];
    slots.forEach((slot) => {
      const grounding = String(slot?.groundingResult || '').toUpperCase();
      if (grounding) {
        groundingChecked += 1;
        if (['SUPPORTED', 'PARTIALLY_SUPPORTED'].includes(grounding)) groundingSupported += 1;
      }
      const novelty = String(slot?.noveltyResult || '').toUpperCase();
      if (novelty) {
        noveltyChecked += 1;
        if (novelty.includes('DUPLICATE') || novelty.includes('MEMORY_')) noveltyRejected += 1;
      }
    });
  }

  return {
    sampleRuns: records.length,
    completedRuns,
    partialRuns,
    requestedQuestions,
    deliveredQuestions,
    fulfillmentRate: ratioOrNull(deliveredQuestions, requestedQuestions),
    candidateEfficiency: candidateSamples ? ratioOrNull(deliveredQuestions, generatedCandidates) : null,
    tokenPerDeliveredQuestion: tokenSamples ? ratioOrNull(totalTokens, deliveredQuestions, 2) : null,
    providerCallsPerDeliveredQuestion: providerCallSamples ? ratioOrNull(providerCalls, deliveredQuestions, 2) : null,
    grounding: {
      checkedSlots: groundingChecked,
      supportedSlots: groundingSupported,
      passRate: ratioOrNull(groundingSupported, groundingChecked),
    },
    novelty: {
      checkedSlots: noveltyChecked,
      rejectedSlots: noveltyRejected,
      rejectionRate: ratioOrNull(noveltyRejected, noveltyChecked),
    },
    failureCategories: sortedCounts(failureCategories),
    topRejectionReasons: sortedCounts(rejectionReasons),
  };
};

export const getContentIntelligenceDiagnostics = async ({ tenantId, days = 30 }) => {
  const boundedDays = Math.min(90, Math.max(1, Number.parseInt(days, 10) || 30));
  const since = new Date(Date.now() - boundedDays * 24 * 60 * 60 * 1000);
  const [runs, sources] = await Promise.all([
    AIGenerationRun.find({ tenantId, generationMode: 'SOURCE_GROUNDED', createdAt: { $gte: since } })
      .sort({ createdAt: -1 })
      .limit(100)
      .select('status requestedCount acceptedCount generatedCandidateCount performance errorMessage rejectionReasons createdAt')
      .lean(),
    ContextSource.find({ tenantId, isLibraryItem: true, createdAt: { $gte: since } })
      .select('status processingStage processingPerformance errorCode failureReason createdAt')
      .lean(),
  ]);

  const generation = summarizeOperationalRecords(runs, {
    timingAccessor: (run) => {
      const p = run.performance || {};
      return {
        ...p,
        queueWaitMs: p.queueWaitMs ?? p.queueDelayMs,
        retrievalMs: p.retrievalMs ?? p.vectorSearchMs,
        generationMs: p.generationMs ?? p.llmMs,
        groundingMs: p.groundingMs ?? p.validationMs,
        noveltyMs: p.noveltyMs ?? p.deduplicationMs,
      };
    },
    failed: (run) => ['FAILED', 'CANCELLED'].includes(String(run.status).toUpperCase()),
    failureReason: (run) => run.errorMessage || Object.keys(run.rejectionReasons || {})[0],
  });
  const ingestion = summarizeOperationalRecords(sources, {
    timingAccessor: (source) => source.processingPerformance || {},
    failed: (source) => ['FAILED', 'STALE', 'UNSUPPORTED_FOR_AI'].includes(String(source.status).toUpperCase()),
    failureReason: (source) => source.errorCode || source.failureReason || source.processingStage,
  });

  return {
    since,
    days: boundedDays,
    ingestion,
    groundedGeneration: generation,
    generationQuality: summarizeGenerationQuality(runs),
  };
};

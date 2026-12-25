#!/usr/bin/env node
// Real-provider benchmark harness for the 1-50 generation path. It does not
// create exams/questions and prints only timing/count/token diagnostics; the
// selected READY source IDs, access token, prompts and source content are
// never echoed. Explicit environment variables are required to prevent an
// accidental paid or tenant-scoped run.

const baseUrl = String(process.env.BENCHMARK_BASE_URL || '').replace(/\/$/, '');
const token = String(process.env.BENCHMARK_AUTH_TOKEN || '').trim();
const mode = String(process.env.BENCHMARK_MODE || 'SOURCE_GROUNDED').trim().toUpperCase();
const sourceIds = String(process.env.BENCHMARK_SOURCE_IDS || '')
  .split(',').map((value) => value.trim()).filter(Boolean);
const pollMs = Math.max(500, Number(process.env.BENCHMARK_POLL_MS) || 1250);
const maxWaitMs = Math.max(30_000, Number(process.env.BENCHMARK_MAX_WAIT_MS) || 10 * 60_000);

if (!baseUrl || !token) {
  throw new Error('Set BENCHMARK_BASE_URL and BENCHMARK_AUTH_TOKEN before running this real-provider benchmark.');
}
if (mode === 'SOURCE_GROUNDED' && !sourceIds.length) {
  throw new Error('Set BENCHMARK_SOURCE_IDS to tenant-authorized READY/AI_READY fixture source IDs for source-grounded benchmarks.');
}

const mixedDistribution = (count) => {
  const seeds = ['MULTIPLE_CHOICE', 'SHORT_ANSWER', 'PARAGRAPH', 'ESSAY', 'ESSAY_STORY', 'ESSAY_LETTER'];
  const base = Math.floor(count / seeds.length);
  const remainder = count % seeds.length;
  return seeds.map((type, index) => ({ type, count: base + (index < remainder ? 1 : 0) })).filter((entry) => entry.count);
};

const matrix = [
  { id: 'A_1', count: 1, distribution: [{ type: 'MULTIPLE_CHOICE', count: 1 }] },
  { id: 'B_6_mixed', count: 6, distribution: mixedDistribution(6) },
  { id: 'C_10_objective', count: 10, distribution: [{ type: 'MULTIPLE_CHOICE', count: 6 }, { type: 'TRUE_FALSE', count: 2 }, { type: 'FILL_IN_THE_BLANK', count: 2 }] },
  { id: 'D_25_mixed', count: 25, distribution: mixedDistribution(25) },
  { id: 'E_50_mixed', count: 50, distribution: mixedDistribution(50) },
  { id: 'F_source_writing', count: 6, distribution: [{ type: 'PARAGRAPH', count: 2 }, { type: 'ESSAY', count: 2 }, { type: 'ESSAY_STORY', count: 2 }] },
];

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const request = async (path, options = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status} ${body?.error || 'request failed'}`);
  return body;
};

const runFixture = async (fixture) => {
  const payload = {
    topic: 'Benchmark fixture topic',
    count: fixture.count,
    difficulty: 'medium',
    questionTypes: fixture.distribution.map((entry) => entry.type),
    questionTypeDistribution: fixture.distribution,
    ...(mode === 'SOURCE_GROUNDED' ? {
      generationMode: 'SOURCE_GROUNDED',
      contextMode: 'STRICT_SOURCE',
      contextSourceIds: sourceIds,
      instructions: 'Use only selected evidence. This is an authorized performance fixture.',
    } : {}),
  };
  const enqueueStarted = Date.now();
  const created = await request('/api/ai/question-generation-jobs', { method: 'POST', body: JSON.stringify(payload) });
  const enqueueMs = Date.now() - enqueueStarted;
  const deadline = Date.now() + maxWaitMs;
  let firstVerifiedBatchMs = null;
  let job;
  while (Date.now() < deadline) {
    job = (await request(`/api/ai/question-generation-jobs/${created.runId}`)).job;
    if (firstVerifiedBatchMs === null && Number(job?.verifiedCount) > 0) firstVerifiedBatchMs = Date.now() - enqueueStarted;
    if (['COMPLETED', 'PARTIAL', 'PARTIAL_SUCCESS', 'FAILED', 'CANCELLED'].includes(job?.status)) break;
    // eslint-disable-next-line no-await-in-loop
    await pause(pollMs);
  }
  if (!job || !['COMPLETED', 'PARTIAL', 'PARTIAL_SUCCESS', 'FAILED', 'CANCELLED'].includes(job.status)) throw new Error(`${fixture.id} did not reach a terminal state before BENCHMARK_MAX_WAIT_MS.`);
  const performance = job.performance || {};
  return {
    fixture: fixture.id,
    mode,
    requestedCount: fixture.count,
    enqueueMs,
    terminalStatus: job.status,
    acceptedCount: job.acceptedCount,
    verifiedCount: job.verifiedCount,
    observedTimeToFirstVerifiedBatchMs: firstVerifiedBatchMs,
    // Exact requested reporting contract. Values are null/zero only when the
    // configured provider does not emit the corresponding telemetry.
    queueWaitMs: performance.queueWaitMs ?? null,
    sourceAuthorizationMs: performance.sourceAuthorizationMs ?? null,
    sourceDiscoveryMs: performance.sourceDiscoveryMs ?? null,
    queryEmbeddingMs: performance.queryEmbeddingMs ?? null,
    retrievalMs: performance.retrievalMs ?? null,
    evidencePlanningMs: performance.evidencePlanningMs ?? null,
    generationProviderMs: performance.generationProviderMs ?? null,
    groundingDeterministicMs: performance.groundingDeterministicMs ?? null,
    groundingProviderMs: performance.groundingProviderMs ?? null,
    noveltyMs: performance.noveltyMs ?? null,
    retryMs: performance.retryMs ?? null,
    totalMs: performance.totalMs ?? null,
    providerGenerationCalls: performance.providerGenerationCalls ?? null,
    providerGroundingCalls: performance.providerGroundingCalls ?? null,
    embeddingCalls: performance.embeddingCalls ?? null,
    retrievalCalls: performance.retrievalCalls ?? null,
    generatedCandidateCount: performance.generatedCandidateCount ?? null,
    acceptedCandidateCount: performance.acceptedCount ?? null,
    rejectedCount: performance.rejectedCount ?? null,
    retryCount: performance.retryCount ?? null,
    inputTokens: performance.inputTokens ?? null,
    cachedInputTokens: performance.cachedInputTokens ?? null,
    outputTokens: performance.outputTokens ?? null,
    reasoningTokens: performance.reasoningTokens ?? null,
    candidateEfficiency: performance.candidateEfficiency ?? null,
    cacheHitRate: performance.cacheHitRate ?? null,
  };
};

const reports = [];
for (const fixture of matrix) {
  // The user chooses whether to run STANDARD or SOURCE_GROUNDED. The writing
  // semantic-fidelity fixture is meaningful only for source-grounded mode.
  if (fixture.id === 'F_source_writing' && mode !== 'SOURCE_GROUNDED') continue;
  // eslint-disable-next-line no-await-in-loop
  reports.push(await runFixture(fixture));
}
console.log(JSON.stringify({ generatedAt: new Date().toISOString(), reports }, null, 2));

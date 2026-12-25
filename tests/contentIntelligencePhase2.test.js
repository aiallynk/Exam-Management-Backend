import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSufficiencyDiagnostics } from '../services/sourceSufficiencyPreflightService.js';
import {
  summarizeGenerationQuality,
  summarizeOperationalRecords,
} from '../services/contentIntelligenceDiagnosticsService.js';
import { normalizeSuggestion } from '../services/contentMetadataEnrichmentService.js';
import {
  hasMaterialSourceQuestionEdit,
  applySourceRevalidationResult,
} from '../services/questionProvenanceRevalidationService.js';

test('source preflight warns strict mode without claiming an exact generated count', () => {
  const result = buildSufficiencyDiagnostics({
    selectedSourceCount: 2,
    relevantSourceIds: [],
    relevantChunkCount: 0,
    requestedCount: 15,
    requestedTypes: [{ type: 'MULTIPLE_CHOICE', count: 10 }, { type: 'ESSAY', count: 5 }],
    timings: { embeddingMs: 12, retrievalMs: 7, totalMs: 21 },
  });
  assert.equal(result.coverageBand, 'INSUFFICIENT');
  assert.equal(result.strictSourceWarning.code, 'STRICT_EVIDENCE_INSUFFICIENT');
  assert.equal(result.requestedQuestionTypes[0].likelySupportable, false);
  assert.equal(Object.hasOwn(result, 'guaranteedQuestionCount'), false);
  assert.equal(result.performance.retrievalMs, 7);
});

test('source preflight reports a bounded strong-evidence band only as likely support', () => {
  const result = buildSufficiencyDiagnostics({
    selectedSourceCount: 2,
    relevantSourceIds: ['source-a', 'source-b', 'source-a'],
    relevantChunkCount: 8,
    requestedCount: 5,
    requestedTypes: [{ type: 'MULTIPLE_CHOICE', count: 5 }],
    retrievedChunks: Array.from({ length: 8 }, (_, index) => ({
      text: `Plants use sunlight, water and carbon dioxide during photosynthesis in section ${index + 1}.`,
    })),
  });
  assert.equal(result.coverageBand, 'STRONG');
  assert.equal(result.sourcesRelevant, 2);
  assert.equal(result.requestedQuestionTypes[0].likelySupportable, true);
  assert.match(result.requestedQuestionTypes[0].reason, /final grounding/i);
});

test('operational diagnostics calculate p50/p95, failure rate, and top reasons separately', () => {
  const result = summarizeOperationalRecords([
    { status: 'COMPLETED', performance: { totalMs: 10, retrievalMs: 2 } },
    { status: 'FAILED', errorCode: 'OCR_FAILED', performance: { totalMs: 30, retrievalMs: 8 } },
    { status: 'FAILED', errorCode: 'OCR_FAILED', performance: { totalMs: 50, retrievalMs: 10 } },
  ], {
    timingAccessor: (record) => record.performance,
    failed: (record) => record.status === 'FAILED',
    failureReason: (record) => record.errorCode,
  });
  assert.equal(result.failureRate, 0.6667);
  assert.deepEqual(result.timings.totalMs, { p50Ms: 30, p95Ms: 50, samples: 3 });
  assert.deepEqual(result.topFailureReasons, [{ reason: 'OCR_FAILED', count: 2 }]);
});

test('generation quality dashboard uses persisted counters and safe slot diagnostics', () => {
  const summary = summarizeGenerationQuality([
    {
      status: 'COMPLETED', requestedCount: 5, acceptedCount: 5, generatedCandidateCount: 6,
      rejectionReasons: { DUPLICATE_BATCH: 1 },
      performance: {
        totalTokens: 500, providerGenerationCalls: 2, providerGroundingCalls: 1,
        failureCategoryCounts: { NOVELTY_FAILURE: 1 },
        slotDiagnostics: [
          { groundingResult: 'SUPPORTED', noveltyResult: 'NOVEL' },
          { groundingResult: 'SUPPORTED', noveltyResult: 'DUPLICATE_BATCH' },
        ],
      },
    },
    {
      status: 'PARTIAL', requestedCount: 3, acceptedCount: 1, generatedCandidateCount: 3,
      rejectionReasons: { NOT_GROUNDED: 2 },
      performance: {
        totalTokens: 300, providerGenerationCalls: 1, providerGroundingCalls: 1,
        failureCategoryCounts: { GROUNDING_FAILURE: 2 },
        slotDiagnostics: [{ groundingResult: 'UNSUPPORTED' }],
      },
    },
  ]);
  assert.equal(summary.sampleRuns, 2);
  assert.equal(summary.fulfillmentRate, 0.75);
  assert.equal(summary.candidateEfficiency, 0.6667);
  assert.equal(summary.tokenPerDeliveredQuestion, 133.33);
  assert.equal(summary.grounding.passRate, 0.6667);
  assert.equal(summary.novelty.rejectionRate, 0.5);
  assert.deepEqual(summary.failureCategories, [
    { reason: 'GROUNDING_FAILURE', count: 2 },
    { reason: 'NOVELTY_FAILURE', count: 1 },
  ]);
});

test('metadata enrichment remains a sanitized suggestion rather than scope authority', () => {
  const suggestion = normalizeSuggestion({
    subject: 'Biology', chapter: 'Plants', language: 'English',
    potentialAcademicScopeSuggestion: 'Grade 7 science',
    keywords: ['plants', 'plants', 'photosynthesis'], tenantId: 'must-not-appear',
  });
  assert.equal(suggestion.subject, 'Biology');
  assert.deepEqual(suggestion.keywords, ['plants', 'photosynthesis']);
  assert.equal(Object.hasOwn(suggestion, 'tenantId'), false);
});

test('manual content edit invalidates source provenance and revalidation can restore it', () => {
  const before = { questionText: 'What is photosynthesis?', correctAnswer: 'A process', questionType: 'SHORT_ANSWER' };
  const after = { ...before, correctAnswer: 'Conversion of light energy to chemical energy' };
  assert.equal(hasMaterialSourceQuestionEdit(before, after), true);
  assert.equal(hasMaterialSourceQuestionEdit(before, { ...before, difficulty: 'hard' }), false);
  const next = applySourceRevalidationResult({
    provenance: { groundingMode: 'DIRECT', revalidationState: 'SOURCE_REFERENCE_NEEDS_REVALIDATION' },
    result: { grounded: true, verdict: 'SUPPORTED', score: 0.95 },
    evidenceChunks: [{ text: 'Plants convert light energy to chemical energy.' }],
  });
  assert.equal(next.revalidationState, 'CURRENT');
  assert.equal(next.groundingVerdict, 'SUPPORTED');
});

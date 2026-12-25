import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDeliveredSourceCoverage } from '../services/sourceCoverageService.js';

const grounded = (mode = 'DIRECT', verdict = 'SUPPORTED') => ({
  provenance: {
    generationMode: 'SOURCE_GROUNDED',
    groundingVerdict: verdict,
    groundingMode: mode,
    sourceReferences: [{ resourceTitleSnapshot: 'Physics Grade 9', chapterSnapshot: 'Motion' }],
  },
});

const supplemented = () => ({ provenance: { generationMode: 'STANDARD', sourceReferences: [] } });

test('non-strict top-up questions are counted as AI-supplemented, never source-verified', () => {
  const coverage = buildDeliveredSourceCoverage({
    questions: [grounded('DIRECT'), grounded('CONTEXT_DERIVED'), supplemented(), supplemented()],
    selectedSourceCount: 2,
  });
  assert.equal(coverage.requestedCount, 4);
  assert.equal(coverage.sourceVerifiedCount, 1);
  assert.equal(coverage.contextDerivedCount, 1);
  assert.equal(coverage.supplementedQuestionCount, 2);
  assert.equal(coverage.unsupportedCount, 0);
  // A supplemented question must never inflate the verified count.
  assert.equal(coverage.sourceVerifiedCount + coverage.contextDerivedCount, 2);
});

test('a partially supported grounded question is reported as not-fully-grounded, not verified', () => {
  const coverage = buildDeliveredSourceCoverage({
    questions: [grounded('DIRECT', 'SUPPORTED'), grounded('DIRECT', 'PARTIALLY_SUPPORTED')],
    selectedSourceCount: 1,
  });
  assert.equal(coverage.sourceVerifiedCount, 1);
  assert.equal(coverage.unsupportedCount, 1);
  assert.equal(coverage.notFullyGroundedCount, 1);
});

test('coverage counts chapters and per-resource question tallies from frozen references only', () => {
  const coverage = buildDeliveredSourceCoverage({
    questions: [grounded('DIRECT'), grounded('DIRECT')],
    evidencePlanSummary: { sourcesSelected: 3, sourcesRelevant: 1 },
    selectedSourceCount: 3,
  });
  assert.equal(coverage.chaptersUsed, 1);
  assert.deepEqual(coverage.questionsByResource, { 'Physics Grade 9': 2 });
  // evidencePlanSummary values win when present.
  assert.equal(coverage.sourcesSelected, 3);
  assert.equal(coverage.sourcesRelevant, 1);
});

test('an all-supplemented result reports zero source verification honestly', () => {
  const coverage = buildDeliveredSourceCoverage({ questions: [supplemented(), supplemented()], selectedSourceCount: 0 });
  assert.equal(coverage.sourceVerifiedCount, 0);
  assert.equal(coverage.contextDerivedCount, 0);
  assert.equal(coverage.supplementedQuestionCount, 2);
  assert.equal(coverage.groundedQuestionCount, 0);
});

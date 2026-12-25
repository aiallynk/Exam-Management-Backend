import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import config from '../config/env.js';
import { planQuestionSlots, buildGenerationShards } from '../services/generationSlotPlannerService.js';
import { generationShardResponseSchema, buildStableGenerationPolicy } from '../services/groundedGenerationService.js';
import { evidencePlanInternals, readySourceFastPathMetrics } from '../services/evidencePlanService.js';

const mixedDistribution = [
  { type: 'MULTIPLE_CHOICE', count: 15 },
  { type: 'SHORT_ANSWER', count: 10 },
  { type: 'PARAGRAPH', count: 5 },
  { type: 'ESSAY', count: 5 },
  { type: 'ESSAY_STORY', count: 5 },
  { type: 'ESSAY_LETTER', count: 5 },
  { type: 'CODING', count: 5 },
];

describe('1-50 question slot and shard planning', () => {
  for (const requestedCount of [1, 6, 8, 10, 20, 25]) {
    test(`${requestedCount} requested slots stay exact`, () => {
      const plan = planQuestionSlots({
        targetCount: requestedCount,
        questionTypes: ['MULTIPLE_CHOICE', 'SHORT_ANSWER'],
        difficulty: 'medium',
      });
      assert.equal(plan.slots.length, requestedCount);
      assert.deepEqual(plan.slots.map((slot) => slot.ordinal), Array.from({ length: requestedCount }, (_, index) => index + 1));
      assert.equal(new Set(plan.slots.map((slot) => slot.slotId)).size, requestedCount);
    });
  }

  test('50 mixed slots use a small deterministic type-family shard set, never one provider call per question', () => {
    const plan = planQuestionSlots({
      targetCount: 50,
      questionTypes: mixedDistribution.map((entry) => entry.type),
      questionTypeDistribution: mixedDistribution,
      difficulty: 'medium',
    });
    const shards = buildGenerationShards({ slots: plan.slots });
    assert.equal(plan.slots.length, 50);
    assert.ok(shards.length >= 4 && shards.length <= 6, `expected 4-6 mixed shards, got ${shards.length}`);
    assert.ok(shards.every((shard) => shard.slots.length <= 14));
    assert.equal(shards.reduce((total, shard) => total + shard.slots.length, 0), 50);
    assert.deepEqual(
      shards.flatMap((shard) => shard.slots.map((slot) => slot.slotId)),
      ['slot-001', 'slot-002', 'slot-003', 'slot-004', 'slot-005', 'slot-006', 'slot-007', 'slot-008', 'slot-009', 'slot-010', 'slot-011', 'slot-012', 'slot-013', 'slot-014', 'slot-015', 'slot-016', 'slot-017', 'slot-018', 'slot-019', 'slot-020', 'slot-021', 'slot-022', 'slot-023', 'slot-024', 'slot-025', 'slot-026', 'slot-027', 'slot-028', 'slot-029', 'slot-030', 'slot-031', 'slot-032', 'slot-033', 'slot-034', 'slot-035', 'slot-036', 'slot-037', 'slot-038', 'slot-039', 'slot-040', 'slot-041', 'slot-042', 'slot-043', 'slot-044', 'slot-045', 'slot-046', 'slot-047', 'slot-048', 'slot-049', 'slot-050'],
      'family grouping may change provider order, but does not lose or duplicate a slot',
    );
  });

  test('evidence bundles are assigned once per exact slot and reused by retry', () => {
    const plan = planQuestionSlots({ targetCount: 6, questionTypes: ['PARAGRAPH', 'ESSAY'] });
    const familyChunkIds = new Map([
      ['PASSAGE_ANCHORED', ['chunk-a', 'chunk-b']],
      ['CONTEXT_CREATIVE', ['chunk-c', 'chunk-d']],
    ]);
    const { bundles } = evidencePlanInternals.buildBundles({ slots: plan.slots, familyChunkIds });
    assert.equal(bundles.length, 6);
    assert.ok(plan.slots.every((slot) => slot.evidenceBundleId));
    assert.equal(new Set(bundles.map((bundle) => bundle.slotId)).size, 6);
    assert.ok(bundles.every((bundle) => bundle.chunkIds.length > 0));
  });
});

test('source-generation structured output keeps server-owned provenance and framework fields out of model authority', () => {
  const fields = generationShardResponseSchema.schema.properties.questions.items.properties;
  assert.equal(fields.sourceId, undefined);
  assert.equal(fields.pageNumber, undefined);
  assert.equal(fields.groundingVerdict, undefined);
  assert.equal(fields.cognitiveDemand, undefined);
  assert.match(buildStableGenerationPolicy(), /Do not reproduce passages/i);
});

test('READY source generation explicitly records no download, OCR, parsing, chunking or document embedding work', () => {
  assert.deepEqual(readySourceFastPathMetrics(), {
    sourceFetchMs: 0,
    fileDownloadMs: 0,
    extractionMs: 0,
    ocrMs: 0,
    chunkingMs: 0,
    documentEmbeddingMs: 0,
  });
});

test('question-generation model uses gpt-5.6-luna and reasoning is a separate setting', () => {
  assert.equal(config.openaiQuestionModel, 'gpt-5.6-luna');
  assert.ok(['low', 'medium', 'high', 'none', 'xhigh', 'max'].includes(config.openaiQuestionReasoningEffort));
});

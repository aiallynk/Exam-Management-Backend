import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planQuestionSlots } from '../services/generationSlotPlannerService.js';
import {
  SLOT_FAILURE_CATEGORIES,
  categoryForRejectionReason,
  generatePlannedSourceGroundedQuestions,
  resolveScaledGenerationBudget,
} from '../services/scalableSourceGroundedGenerationService.js';

const sourceAnchors = ['rainwater channels', 'storage tank', 'leaking taps', 'garden reuse', 'student measures', 'village wells', 'school shelter', 'river flood'];

const makeCandidate = (slot, chunk) => ({
  slotId: slot.slotId,
  sourceSlot: slot,
  questionType: slot.questionType,
  questionText: [
    `Why were ${sourceAnchors[slot.ordinal - 1]} important in the source account?`,
    `What result followed from ${sourceAnchors[slot.ordinal - 1]} according to the source?`,
    `How did ${sourceAnchors[slot.ordinal - 1]} change the situation described in the source?`,
    `Which source action involved ${sourceAnchors[slot.ordinal - 1]}?`,
    `Explain the source evidence about ${sourceAnchors[slot.ordinal - 1]}.`,
    `What does the source reveal through ${sourceAnchors[slot.ordinal - 1]}?`,
    `Identify the source consequence connected with ${sourceAnchors[slot.ordinal - 1]}.`,
    `How is ${sourceAnchors[slot.ordinal - 1]} used in the source narrative?`,
  ][slot.ordinal - 1],
  correctAnswer: `The source detail about ${sourceAnchors[slot.ordinal - 1]}.`,
  provenance: { chunkIds: [String(chunk._id)] },
  retrievedChunksForValidation: [chunk],
});

test('an 8-slot fixture preserves 6 verified results and retries only the missing 2 to finish 8/8', async () => {
  const slotPlan = planQuestionSlots({
    targetCount: 8,
    questionTypes: ['MULTIPLE_CHOICE'],
    difficulty: 'medium',
  });
  slotPlan.slots.forEach((slot, index) => { slot.evidenceBundleId = `bundle-${index + 1}`; });
  const chunksById = new Map(slotPlan.slots.map((slot, index) => [
    `chunk-${index + 1}`,
    { _id: `chunk-${index + 1}`, sourceId: 'source-1', text: `The source records the concrete detail about ${sourceAnchors[index]} in this evidence.` },
  ]));
  const evidencePlan = {
    bundles: slotPlan.slots.map((slot, index) => ({
      evidenceBundleId: slot.evidenceBundleId,
      slotId: slot.slotId,
      questionType: slot.questionType,
      chunkIds: [`chunk-${index + 1}`],
    })),
  };
  const shardCalls = [];
  const verifiedCounts = [];

  const result = await generatePlannedSourceGroundedQuestions({
    tenantId: 'tenant-1',
    userId: 'creator-1',
    generationRunId: 'run-1',
    topic: 'Source detail',
    instructions: '',
    difficulty: 'medium',
    slotPlan,
    evidencePlan,
    chunksById,
    onVerifiedBatch: async ({ verifiedCount }) => { verifiedCounts.push(verifiedCount); },
    dependencies: {
      generateGroundedCandidatesForShard: async ({ shard }) => {
        const ids = shard.slots.map((slot) => slot.slotId);
        shardCalls.push(ids);
        const firstPass = shardCalls.length === 1;
        const acceptedSlots = firstPass ? shard.slots.slice(0, 6) : shard.slots;
        const failedSlots = firstPass ? shard.slots.slice(6) : [];
        return {
          candidates: acceptedSlots.map((slot) => makeCandidate(slot, chunksById.get(`chunk-${slot.ordinal}`))),
          failedSlotIds: failedSlots.map((slot) => slot.slotId),
          failedSlotReasons: Object.fromEntries(failedSlots.map((slot) => [slot.slotId, 'QUESTION_SHAPE_INVALID'])),
          generatedCandidateCount: shard.slots.length,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, model: 'fixture' },
        };
      },
      deterministicGrounding: async () => ({
        verdict: 'SUPPORTED',
        score: 1,
        intendedMode: 'DIRECT',
        groundingMode: 'DIRECT',
        needsProvider: false,
      }),
      embedQuestionTexts: async () => [],
      evaluateQuestionRepeatPolicy: async () => ({ decision: 'ALLOW', outcomes: [] }),
      reserveNovelty: async ({ question }) => ({
        novel: true,
        exactSignature: `exact-${question.slotId}`,
        nearSignature: `near-${question.slotId}`,
        blueprintSignature: `blueprint-${question.slotId}`,
      }),
    },
  });

  assert.equal(result.acceptedCount, 8);
  assert.deepEqual(shardCalls, [
    ['slot-001', 'slot-002', 'slot-003', 'slot-004', 'slot-005', 'slot-006', 'slot-007', 'slot-008'],
    ['slot-007', 'slot-008'],
  ]);
  assert.deepEqual(verifiedCounts, [6, 8]);
  assert.equal(result.metrics.providerGenerationCalls, 2);
  assert.equal(result.metrics.retryCount, 2);
  assert.equal(result.metrics.slotDiagnostics.filter((slot) => slot.finalResult === 'ACCEPTED').length, 8);
  assert.equal(result.metrics.slotDiagnostics.find((slot) => slot.slotId === 'slot-001').generationAttempts, 1);
  assert.equal(result.metrics.slotDiagnostics.find((slot) => slot.slotId === 'slot-007').generationAttempts, 2);
});

test('repeated novelty rejection refreshes only the unresolved slot evidence before its bounded retry', async () => {
  const slotPlan = planQuestionSlots({
    targetCount: 1,
    questionTypes: ['MULTIPLE_CHOICE'],
    difficulty: 'medium',
  });
  const [slot] = slotPlan.slots;
  slot.evidenceBundleId = 'bundle-1';
  const chunksById = new Map([['chunk-1', {
    _id: 'chunk-1', sourceId: 'source-1', text: 'The source records a concrete detail about rainwater channels.',
  }]]);
  const evidencePlan = {
    bundles: [{ evidenceBundleId: 'bundle-1', slotId: slot.slotId, questionType: slot.questionType, chunkIds: ['chunk-1'] }],
  };
  let generationAttempt = 0;
  let refreshCalls = 0;
  const result = await generatePlannedSourceGroundedQuestions({
    tenantId: 'tenant-1', userId: 'creator-1', generationRunId: 'run-1', topic: 'Source detail', difficulty: 'medium',
    slotPlan, evidencePlan, chunksById, sourceIds: ['source-1'],
    dependencies: {
      generateGroundedCandidatesForShard: async ({ shard }) => {
        generationAttempt += 1;
        return { candidates: shard.slots.map((plannedSlot) => makeCandidate(plannedSlot, chunksById.get('chunk-1'))), generatedCandidateCount: 1 };
      },
      deterministicGrounding: async () => ({ verdict: 'SUPPORTED', score: 1, groundingMode: 'DIRECT', needsProvider: false }),
      embedQuestionTexts: async () => [],
      evaluateQuestionRepeatPolicy: async () => ({ decision: 'ALLOW', outcomes: [] }),
      reserveNovelty: async ({ question }) => generationAttempt < 3
        ? { novel: false }
        : { novel: true, exactSignature: `exact-${question.slotId}`, nearSignature: `near-${question.slotId}`, blueprintSignature: `blueprint-${question.slotId}` },
      refreshEvidenceBundlesForSlots: async ({ slots }) => {
        refreshCalls += 1;
        assert.deepEqual(slots.map((entry) => entry.slotId), [slot.slotId]);
        return { plan: { bundles: [{ evidenceBundleId: 'refreshed-1', slotId: slot.slotId, questionType: slot.questionType, chunkIds: ['chunk-1'] }] }, chunksById };
      },
    },
  });

  assert.equal(result.acceptedCount, 1);
  assert.equal(generationAttempt, 3);
  assert.equal(refreshCalls, 1);
  assert.equal(result.metrics.retrievalRefreshCount, 1);
});

test('an ordinary eight-slot ambiguous fixture is batch-verified without exhausting capacity for later slots', async () => {
  const slotPlan = planQuestionSlots({ targetCount: 8, questionTypes: ['MULTIPLE_CHOICE'], difficulty: 'medium' });
  slotPlan.slots.forEach((slot, index) => { slot.evidenceBundleId = `bundle-${index + 1}`; });
  const chunksById = new Map(slotPlan.slots.map((slot, index) => [
    `chunk-${index + 1}`,
    { _id: `chunk-${index + 1}`, sourceId: 'source-1', text: `The source records the concrete detail about ${sourceAnchors[index]} in this evidence.` },
  ]));
  const evidencePlan = { bundles: slotPlan.slots.map((slot, index) => ({
    evidenceBundleId: slot.evidenceBundleId, slotId: slot.slotId, questionType: slot.questionType, chunkIds: [`chunk-${index + 1}`],
  })) };
  const verifiedBatchSizes = [];
  const result = await generatePlannedSourceGroundedQuestions({
    tenantId: 'tenant-1', userId: 'creator-1', generationRunId: 'run-1', topic: 'Source detail', difficulty: 'medium',
    slotPlan, evidencePlan, chunksById,
    dependencies: {
      generateGroundedCandidatesForShard: async ({ shard }) => ({
        candidates: shard.slots.map((slot) => makeCandidate(slot, chunksById.get(`chunk-${slot.ordinal}`))), generatedCandidateCount: shard.slots.length,
      }),
      deterministicGrounding: async () => ({ verdict: 'AMBIGUOUS', score: 0.5, groundingMode: 'DIRECT', needsProvider: true }),
      verifyAmbiguousGroundingBatch: async ({ candidates }) => {
        verifiedBatchSizes.push(candidates.length);
        return { decisions: new Map(candidates.map((candidate) => [candidate.slotId, true])), providerCalls: 1, telemetry: {} };
      },
      embedQuestionTexts: async () => [],
      evaluateQuestionRepeatPolicy: async () => ({ decision: 'ALLOW', outcomes: [] }),
      reserveNovelty: async ({ question }) => ({ novel: true, exactSignature: `exact-${question.slotId}`, nearSignature: `near-${question.slotId}`, blueprintSignature: `blueprint-${question.slotId}` }),
    },
  });

  assert.equal(result.acceptedCount, 8);
  assert.deepEqual(verifiedBatchSizes, [8]);
  assert.equal(result.metrics.rejectionReasons?.GROUNDING_CALL_LIMIT_REACHED, undefined);
});

test('workload-aware guardrails remain bounded and scale through a 50-slot plan', () => {
  const small = resolveScaledGenerationBudget({ requestedCount: 8, initialShardCount: 1 });
  const large = resolveScaledGenerationBudget({ requestedCount: 50, initialShardCount: 6 });
  assert.ok(large.candidateLimit > small.candidateLimit);
  assert.ok(large.groundingProviderCallLimit > small.groundingProviderCallLimit);
  assert.ok(large.generationProviderCallLimit > small.generationProviderCallLimit);
  assert.ok(large.candidateLimit <= 100);
  assert.ok(large.groundingProviderCallLimit <= 12);
  assert.ok(large.generationProviderCallLimit <= 24);
});

test('slot failures use the authoritative quality/reliability taxonomy', () => {
  assert.equal(categoryForRejectionReason('NO_EVIDENCE_BUNDLE'), SLOT_FAILURE_CATEGORIES.NO_SOURCE_EVIDENCE);
  assert.equal(categoryForRejectionReason('QUESTION_SHAPE_INVALID'), SLOT_FAILURE_CATEGORIES.GENERATION_QUALITY_FAILURE);
  assert.equal(categoryForRejectionReason('NOT_GROUNDED'), SLOT_FAILURE_CATEGORIES.GROUNDING_FAILURE);
  assert.equal(categoryForRejectionReason('MEMORY_REGENERATE'), SLOT_FAILURE_CATEGORIES.NOVELTY_FAILURE);
  assert.equal(categoryForRejectionReason('GROUNDING_CALL_LIMIT_REACHED'), SLOT_FAILURE_CATEGORIES.BUDGET_LIMIT_REACHED);
  assert.equal(categoryForRejectionReason('VERIFICATION_BUDGET_EXHAUSTED'), SLOT_FAILURE_CATEGORIES.BUDGET_LIMIT_REACHED);
});

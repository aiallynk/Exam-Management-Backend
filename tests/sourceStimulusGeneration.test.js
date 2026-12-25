import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildGenerationShards, planQuestionSlots } from '../services/generationSlotPlannerService.js';
import { evidencePlanInternals } from '../services/evidencePlanService.js';
import { cleanSourceStimulusText } from '../services/sourceStimulusPresentationService.js';
import { assessPedagogicalDifficulty } from '../services/pedagogicalDifficultyService.js';

test('a shared passage keeps normal mixed response types in one deterministic group and shard', () => {
  const plan = planQuestionSlots({
    targetCount: 4,
    questionTypes: ['MULTIPLE_CHOICE', 'FILL_IN_THE_BLANK', 'SHORT_ANSWER'],
    questionTypeDistribution: [
      { type: 'MULTIPLE_CHOICE', count: 2 },
      { type: 'FILL_IN_THE_BLANK', count: 1 },
      { type: 'SHORT_ANSWER', count: 1 },
    ],
    difficulty: 'hard',
    sourceStimulus: { enabled: true, stimulusType: 'PASSAGE', questionsPerStimulus: 4 },
  });

  assert.deepEqual(plan.slots.map((slot) => slot.questionType), [
    'MULTIPLE_CHOICE', 'FILL_IN_THE_BLANK', 'SHORT_ANSWER', 'MULTIPLE_CHOICE',
  ]);
  assert.deepEqual(new Set(plan.slots.map((slot) => slot.stimulusGroupId)).size, 1);
  assert.deepEqual(new Set(plan.slots.map((slot) => slot.stimulusType)), new Set(['PASSAGE']));

  const { bundles, bundleById } = evidencePlanInternals.buildBundles({
    slots: plan.slots,
    familyChunkIds: new Map([['PASSAGE_ANCHORED', ['chunk-passage', 'chunk-support']]]),
  });
  assert.equal(bundles.length, 1);
  assert.deepEqual(bundles[0].slotIds, plan.slots.map((slot) => slot.slotId));
  assert.equal(bundles[0].stimulusChunkId, 'chunk-passage');

  const shards = buildGenerationShards({
    slots: plan.slots,
    evidenceBundlesById: bundleById,
    chunksById: new Map([
      ['chunk-passage', { text: 'A coherent source passage with enough detail for all of the response children.' }],
      ['chunk-support', { text: 'Supporting source detail.' }],
    ]),
  });
  assert.equal(shards.length, 1);
  assert.deepEqual(shards[0].slots.map((slot) => slot.slotId), plan.slots.map((slot) => slot.slotId));
});

test('source stimulus cleaning removes presentation noise without rewriting source prose', () => {
  const cleaned = cleanSourceStimulusText([
    'chapter-three.pdf',
    'Page 12 of 40',
    'The river rose after three days of continuous rain.',
    'The river rose after three days of continuous rain.',
    'Residents moved supplies to the school hall.',
    'Downloaded on 08/14/2026',
  ].join('\n'));
  assert.equal(cleaned, 'The river rose after three days of continuous rain.\nResidents moved supplies to the school hall.');
});

test('hard difficulty rejects trivial recall but accepts an explicit source-supported analytical operation', () => {
  assert.deepEqual(
    assessPedagogicalDifficulty({
      questionType: 'MULTIPLE_CHOICE',
      difficulty: 'hard',
      questionText: 'What is the name of the river described in the passage?',
    }).reason,
    'DIFFICULTY_MISMATCH',
  );
  assert.equal(
    assessPedagogicalDifficulty({
      questionType: 'SHORT_ANSWER',
      difficulty: 'hard',
      questionText: 'Explain how the residents’ decision to move supplies changed the flood response, using two details from the passage.',
    }).valid,
    true,
  );
});

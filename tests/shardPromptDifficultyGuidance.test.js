import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildStableGenerationPolicy, buildShardUserPrompt } from '../services/groundedGenerationService.js';

// The generation-shard path (services/scalableSourceGroundedGenerationService.js
// -> generateGroundedCandidatesForShard) is what every real durable run uses.
// It previously sent only a raw `difficulty: "medium"` label with no
// elaboration, while the older non-shard path had real DIFFICULTY_GUIDANCE
// text — the model defaulted to the shallowest possible extraction (a live
// run produced "Which suffix is added to 'beauty'?" for a medium-difficulty
// slot). This guards that every difficulty level now carries real guidance.

describe('shard prompt carries real difficulty guidance (not just a bare label)', () => {
  test('buildStableGenerationPolicy references difficultyGuidance', () => {
    const policy = buildStableGenerationPolicy();
    assert.match(policy, /difficultyGuidance/);
  });

  test('every requested slot difficulty gets non-trivial elaboration text', () => {
    const slots = ['easy', 'medium', 'hard', 'ultra_hard'].map((difficulty, i) => ({
      slotId: `slot-00${i + 1}`,
      questionType: 'SHORT_ANSWER',
      difficulty,
    }));
    const prompt = buildShardUserPrompt({
      topic: 'test',
      instructions: '',
      examTitle: '',
      slots,
      evidenceEntries: [{ key: 'evidence_1', chunk: { text: 'Sample source text.' } }],
      allowedKeysBySlot: { 'slot-001': ['evidence_1'], 'slot-002': ['evidence_1'], 'slot-003': ['evidence_1'], 'slot-004': ['evidence_1'] },
    });
    const parsedSlotsLine = prompt.split('\n').find((line) => line.startsWith('['));
    const parsed = JSON.parse(parsedSlotsLine);
    assert.equal(parsed.length, 4);
    for (const slot of parsed) {
      assert.ok(slot.difficultyGuidance && slot.difficultyGuidance.length > 15, `${slot.difficulty} must carry real guidance, got: ${slot.difficultyGuidance}`);
    }
    // Guidance must actually differ by level, not be one generic string.
    const unique = new Set(parsed.map((s) => s.difficultyGuidance));
    assert.equal(unique.size, 4);
    const medium = parsed.find((s) => s.difficulty === 'medium');
    assert.match(medium.difficultyGuidance, /connect/i);
  });

  test('an unknown/missing difficulty falls back to the medium guidance, not an empty string', () => {
    const prompt = buildShardUserPrompt({
      topic: 't', instructions: '', examTitle: '',
      slots: [{ slotId: 's1', questionType: 'SHORT_ANSWER', difficulty: undefined }],
      evidenceEntries: [{ key: 'evidence_1', chunk: { text: 'x' } }],
      allowedKeysBySlot: { s1: ['evidence_1'] },
    });
    const parsed = JSON.parse(prompt.split('\n').find((line) => line.startsWith('[')));
    assert.match(parsed[0].difficultyGuidance, /connect/i);
  });
});

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evidencePlanInternals } from '../services/evidencePlanService.js';

const { stable, hash } = evidencePlanInternals;

// The EvidencePlan cache key is `hash(stable({ tenantId, sourceIds, ... }))`.
// Preflight (API process) and generation (worker process) must produce the
// SAME key for the same logical request so the worker reuses the API's plan
// via Redis instead of repeating discovery/retrieval.

describe('EvidencePlan cache key stability', () => {
  test('stable() is deep key-order independent', () => {
    const a = { b: 1, a: { y: 2, x: 3 }, c: [3, 1, 2] };
    const b = { a: { x: 3, y: 2 }, c: [3, 1, 2], b: 1 };
    assert.equal(JSON.stringify(stable(a)), JSON.stringify(stable(b)));
  });

  test('same logical request → identical fingerprint regardless of source-id order or object shape', () => {
    const mk = (sourceIds, framework) => hash(stable({
      tenantId: 't1',
      sourceIds: [...sourceIds].sort(),
      sourceVersionFingerprint: 'v-abc',
      topic: 'photosynthesis',
      creatorInstructionHash: hash('cover chapter 3'),
      questionDistribution: [{ questionType: 'MULTIPLE_CHOICE', evidenceFamily: 'DIRECT_FACT' }],
      academicContext: {},
      frameworkContext: framework,
    }));
    const key1 = mk(['s3', 's1', 's2'], { board: 'CBSE', grade: 8 });
    const key2 = mk(['s1', 's2', 's3'], { grade: 8, board: 'CBSE' });
    assert.equal(key1, key2);
  });

  test('a different source version → different fingerprint', () => {
    const base = {
      tenantId: 't1', sourceIds: ['s1'], topic: 'x',
      creatorInstructionHash: hash(''), questionDistribution: [], academicContext: {}, frameworkContext: {},
    };
    const k1 = hash(stable({ ...base, sourceVersionFingerprint: 'v1' }));
    const k2 = hash(stable({ ...base, sourceVersionFingerprint: 'v2' }));
    assert.notEqual(k1, k2);
  });
});

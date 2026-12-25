import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGenerationRequestHash,
  questionGenerationQueuePriority,
} from '../services/questionGenerationJobPolicyService.js';

test('idempotency is stable for the same selected sources in a different order', () => {
  const first = buildGenerationRequestHash({
    tenantId: 'tenant-a', userId: 'creator-a',
    body: { contextSourceIds: ['source-b', 'source-a', 'source-a'], count: 5, questionSortPattern: ['EASY', 'HARD'] },
  });
  const second = buildGenerationRequestHash({
    tenantId: 'tenant-a', userId: 'creator-a',
    body: { contextSourceIds: ['source-a', 'source-b'], count: 5, questionSortPattern: ['EASY', 'HARD'] },
  });
  assert.equal(first, second);
});

test('independent creator requests do not share an idempotency key', () => {
  const body = { contextSourceIds: ['source-a'], count: 5 };
  assert.notEqual(
    buildGenerationRequestHash({ tenantId: 'tenant-a', userId: 'creator-a', body }),
    buildGenerationRequestHash({ tenantId: 'tenant-a', userId: 'creator-b', body })
  );
});

test('queue depth changes worker priority but never produces a rejection value', () => {
  assert.equal(questionGenerationQueuePriority(0), 1);
  assert.equal(questionGenerationQueuePriority(3), 4);
  assert.equal(questionGenerationQueuePriority(999), 100);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import aiRouter from '../routes/ai.js';
import AIGenerationRun from '../models/AIGenerationRun.js';

// Regression for raw-ID probing of durable generation runs. The real GET
// handler must include tenantId in its first database lookup, before it can
// materialize a result payload. This uses the shipped Express handler with a
// Mongoose-chain stub; no database/provider/queue is involved.
const getRunHandler = () => {
  const layer = aiRouter.stack.find((entry) =>
    entry.route
    && entry.route.path === '/question-generation-jobs/:runId'
    && entry.route.methods.get
  );
  if (!layer) throw new Error('Question-generation status route not found');
  return layer.route.stack[layer.route.stack.length - 1].handle;
};

const queryResult = (value) => new Proxy(() => {}, {
  get(_target, property) {
    if (property === 'then') return (resolve) => resolve(value);
    return () => queryResult(value);
  },
  apply() { return queryResult(value); },
});

test('generation status raw-ID lookup is tenant-filtered before payload access', async () => {
  const originalFindOne = AIGenerationRun.findOne;
  const calls = [];
  AIGenerationRun.findOne = (filter) => {
    calls.push(filter);
    // A foreign ID is indistinguishable from an absent run for this tenant.
    return queryResult(null);
  };
  try {
    const handler = getRunHandler();
    const response = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return payload; },
    };
    await handler({
      params: { runId: 'foreign-run-id' },
      user: { _id: 'creator-a', tenantId: 'tenant-a', role: 'EXAM_CREATOR', roles: ['EXAM_CREATOR'] },
    }, response, (error) => { throw error; });
    assert.equal(response.statusCode, 404);
    assert.deepEqual(calls, [{ _id: 'foreign-run-id', tenantId: 'tenant-a' }]);
  } finally {
    AIGenerationRun.findOne = originalFindOne;
  }
});


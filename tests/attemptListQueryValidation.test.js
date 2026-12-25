import assert from 'node:assert/strict';
import { test } from 'node:test';
import attemptsRouter from '../routes/attempts.js';

const route = attemptsRouter.stack.find((layer) => layer.route?.path === '/' && layer.route.methods.get)?.route;
assert.ok(route, 'GET / attempts route exists');

const validateIds = route.stack[3]?.handle;

const response = () => {
  const res = { statusCode: 200, body: null };
  res.status = (statusCode) => { res.statusCode = statusCode; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

test('attempt list rejects a Mongo operator in an ID filter before querying', () => {
  for (const field of ['examId', 'sessionId', 'userId']) {
    const res = response();
    let continued = false;
    validateIds({ query: { [field]: { $ne: null } }, body: {} }, res, () => { continued = true; });
    assert.equal(continued, false, `${field} must not reach the handler`);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body.details, [{ field, message: 'Invalid ID format' }]);
  }
});

test('attempt list accepts ordinary IDs and absent optional filters', () => {
  for (const query of [{}, { examId: '507f1f77bcf86cd799439011', sessionId: '507f1f77bcf86cd799439012', userId: '507f1f77bcf86cd799439013' }]) {
    const res = response();
    let continued = false;
    validateIds({ query }, res, () => { continued = true; });
    assert.equal(continued, true);
    assert.equal(res.statusCode, 200);
  }
});

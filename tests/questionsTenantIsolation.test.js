import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import questionsRouter from '../routes/questions.js';
import { requireOwnershipOrAdmin } from '../middleware/roles.js';
import Exam from '../models/Exam.js';
import Question from '../models/Question.js';
import User from '../models/User.js';
import ExamParticipant from '../models/ExamParticipant.js';

/**
 * Regression test for the most severe Phase 2 IDOR finding
 * (XAMIGO_9_9_PRODUCTION_ROADMAP.md): `POST
 * /:examId/questions/:questionId/ensure-image` had NO role/tenant check at
 * all — only `requireAuth, requireTenant, enforceTenantBoundaries`, none of
 * which compare the request to the loaded exam/question. Any authenticated
 * user of any tenant/role who knew or guessed an (examId, questionId) pair
 * could read back the full Question document (including the answer key) and,
 * with `forceGenerate:true`, mutate the victim's question and trigger AI
 * image generation billed against their own tenant's plan. The fix adds
 * `requireOwnershipOrAdmin` (the same tenant+ownership middleware already
 * used by every sibling question-management route in this file) to the
 * route's middleware chain. This test exercises that middleware layer
 * directly, pulled off the live router, with the Mongoose calls it makes
 * stubbed out — no live database is available in this environment.
 */

const getMiddlewareLayer = (method, path, handle) => {
  const layer = questionsRouter.stack.find(
    (l) => l.route && l.route.path === path && l.route.methods[method]
  );
  if (!layer) throw new Error(`${method.toUpperCase()} ${path} route not found on questions router`);
  const routeLayer = layer.route.stack.find((l) => l.handle === handle);
  if (!routeLayer) throw new Error(`Expected middleware not found on ${method.toUpperCase()} ${path}`);
  return routeLayer.handle;
};

const queryResult = (value) => new Proxy(() => {}, {
  get(_target, prop) {
    if (prop === 'then') return (resolve) => resolve(value);
    return () => queryResult(value);
  },
  apply() {
    return queryResult(value);
  },
});

const withMockedModels = async (mocks, fn) => {
  const originals = mocks.map(([model, method]) => [model, method, model[method]]);
  try {
    mocks.forEach(([model, method, impl]) => { model[method] = impl; });
    await fn();
  } finally {
    originals.forEach(([model, method, original]) => { model[method] = original; });
  }
};

describe('POST /:examId/questions/:questionId/ensure-image now requires requireOwnershipOrAdmin', () => {
  test('the route registers requireOwnershipOrAdmin ahead of its handler', () => {
    // Throws if the middleware isn't wired in — the assertion is the call itself.
    assert.doesNotThrow(() => getMiddlewareLayer('post', '/:examId/questions/:questionId/ensure-image', requireOwnershipOrAdmin));
  });

  test('a cross-tenant caller is denied before the Question is ever read', async () => {
    const middleware = getMiddlewareLayer('post', '/:examId/questions/:questionId/ensure-image', requireOwnershipOrAdmin);
    let questionFindByIdCalled = false;

    await withMockedModels(
      [
        [Exam, 'findById', () => Promise.resolve({ _id: 'exam-b', tenantId: 'tenant-b', createdBy: 'creator-b' })],
        [Question, 'findById', () => { questionFindByIdCalled = true; return queryResult(null); }],
      ],
      async () => {
        const req = {
          params: { examId: 'exam-b', questionId: 'question-b' },
          body: {},
          user: { _id: 'creator-a', role: 'EXAM_CREATOR', roles: ['EXAM_CREATOR'], tenantId: 'tenant-a' },
        };
        let statusCode = null;
        let body = null;
        const res = {
          status(code) { statusCode = code; return this; },
          json(payload) { body = payload; return this; },
        };
        let nextCalled = false;
        await middleware(req, res, () => { nextCalled = true; });

        assert.equal(nextCalled, false);
        assert.equal(statusCode, 403);
        assert.match(body.error, /different tenant/i);
        assert.equal(questionFindByIdCalled, false);
      }
    );
  });

  test('the exam owner in the same tenant passes through to the handler', async () => {
    const middleware = getMiddlewareLayer('post', '/:examId/questions/:questionId/ensure-image', requireOwnershipOrAdmin);

    await withMockedModels(
      [
        [Exam, 'findById', () => Promise.resolve({ _id: 'exam-a', tenantId: 'tenant-a', createdBy: 'creator-a' })],
        [User, 'findById', () => queryResult({ role: 'EXAM_CREATOR', tenantId: 'tenant-a' })],
        [ExamParticipant, 'find', () => queryResult([])],
      ],
      async () => {
        const req = {
          params: { examId: 'exam-a', questionId: 'question-a' },
          body: {},
          user: { _id: 'creator-a', role: 'EXAM_CREATOR', roles: ['EXAM_CREATOR'], tenantId: 'tenant-a' },
        };
        let statusCode = null;
        const res = { status(code) { statusCode = code; return this; }, json() { return this; } };
        let nextCalled = false;
        await middleware(req, res, () => { nextCalled = true; });

        assert.equal(nextCalled, true);
        assert.equal(statusCode, null);
      }
    );
  });
});

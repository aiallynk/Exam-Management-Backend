import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import attemptsRouter, { canBypassReleaseWindow, ADMIN_VIEWER_ROLES } from '../routes/attempts.js';
import ExamAttempt from '../models/ExamAttempt.js';
import Answer from '../models/Answer.js';
import User from '../models/User.js';
import ExamParticipant from '../models/ExamParticipant.js';

/**
 * Cross-tenant regression tests for the 8 `routes/attempts.js` findings from
 * the Phase 2 IDOR characterization pass (XAMIGO_9_9_PRODUCTION_ROADMAP.md).
 * Each of these routes loaded an `ExamAttempt` with an unscoped `findById`
 * and authorized the caller by bare global role (`requireRole('EXAM_CREATOR',
 * 'TENANT_ADMIN','SUPER_ADMIN')` or `ADMIN_VIEWER_ROLES.has(role)`/
 * `canBypassReleaseWindow`), with no comparison against the attempt's own
 * `tenantId` — the exact P0-01 shape already fixed in routes/sessions.js.
 * The fix adds the same "Tenant safety guard" idiom to each. These tests
 * drive the real, shipped route handlers (pulled directly off the Express
 * router) with the Mongoose calls they make stubbed out — no live database
 * is available in this environment.
 */

const getHandler = (method, path) => {
  const layer = attemptsRouter.stack.find(
    (l) => l.route && l.route.path === path && l.route.methods[method]
  );
  if (!layer) throw new Error(`${method.toUpperCase()} ${path} route not found on attempts router`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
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

const makeRes = () => {
  const res = { statusCode: 200, body: undefined };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  return res;
};

const withMockedModels = async (mocks, fn) => {
  const originals = mocks.map(([model, method]) => [model, method, model[method]]);
  try {
    mocks.forEach(([model, method, impl]) => { model[method] = impl; });
    await fn();
  } finally {
    originals.forEach(([model, method, original]) => { model[method] = original; });
  }
};

describe('canBypassReleaseWindow — tenant-scoped release-window bypass', () => {
  test('a same-tenant admin/creator bypasses', () => {
    assert.equal(
      canBypassReleaseWindow({
        actor: { role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 't-a' },
        resourceTenantId: 't-a',
      }),
      true
    );
  });

  test('a cross-tenant admin/creator does NOT bypass by role alone', () => {
    assert.equal(
      canBypassReleaseWindow({
        actor: { role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 't-a' },
        resourceTenantId: 't-b',
      }),
      false
    );
    assert.equal(
      canBypassReleaseWindow({
        actor: { role: 'EXAM_CREATOR', roles: ['EXAM_CREATOR'], tenantId: 't-a' },
        resourceTenantId: 't-b',
      }),
      false
    );
  });

  test('a cross-tenant reviewer still bypasses via an explicit, tenant-scoped exam permission grant', () => {
    assert.equal(
      canBypassReleaseWindow({
        actor: { role: 'TEACHER', roles: ['TEACHER'], tenantId: 't-a' },
        resourceTenantId: 't-b',
        canReviewAnswers: true,
      }),
      true
    );
  });

  test('SUPER_ADMIN bypasses regardless of tenant (tenant-less by design)', () => {
    assert.equal(
      canBypassReleaseWindow({
        actor: { role: 'SUPER_ADMIN', roles: ['SUPER_ADMIN'], tenantId: null },
        resourceTenantId: 't-b',
      }),
      true
    );
  });

  test('a non-admin, non-reviewer role never bypasses', () => {
    assert.equal(
      canBypassReleaseWindow({
        actor: { role: 'CANDIDATE', roles: ['CANDIDATE'], tenantId: 't-a' },
        resourceTenantId: 't-a',
      }),
      false
    );
  });

  test('ADMIN_VIEWER_ROLES is unchanged (SUPER_ADMIN, TENANT_ADMIN, EXAM_CREATOR)', () => {
    assert.deepEqual([...ADMIN_VIEWER_ROLES].sort(), ['EXAM_CREATOR', 'SUPER_ADMIN', 'TENANT_ADMIN']);
  });
});

describe('GET /:attemptId/results and /:attemptId/certificate — tenant guard wiring', () => {
  // Both routes call hasExamPermission(...,'REVIEW_ANSWERS') unconditionally
  // (regardless of tenant) before consulting canBypassReleaseWindow, so a
  // cross-tenant-denial test still needs User/ExamParticipant stubbed —
  // hasExamPermission itself is already tenant-agnostic-safe (no
  // ExamParticipant doc exists cross-tenant in real data); what's under test
  // here is that canBypassReleaseWindow's ADMIN_VIEWER_ROLES branch no longer
  // grants the cross-tenant admin a bypass on top of that.
  const reviewerLookupMocks = [
    [User, 'findById', () => queryResult({ role: 'TENANT_ADMIN', tenantId: 'tenant-a' })],
    [ExamParticipant, 'find', () => queryResult([])],
  ];

  test('results: cross-tenant TENANT_ADMIN is denied', async () => {
    const handler = getHandler('get', '/:attemptId/results');

    await withMockedModels(
      [
        ...reviewerLookupMocks,
        [ExamAttempt, 'findById', () => queryResult({
          _id: 'attempt-b',
          tenantId: 'tenant-b',
          userId: { _id: 'candidate-b', name: 'B', email: 'b@example.com' },
          examId: { _id: 'exam-b', showResultsImmediately: true },
          isDisqualified: false,
        })],
      ],
      async () => {
        const req = {
          params: { attemptId: 'attempt-b' },
          user: { _id: 'admin-a', role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 'tenant-a' },
        };
        const res = makeRes();
        let nextError = null;
        await handler(req, res, (err) => { nextError = err; });

        assert.equal(nextError, null);
        assert.equal(res.statusCode, 403);
        assert.match(res.body.error, /your own results/i);
      }
    );
  });

  test('certificate: cross-tenant TENANT_ADMIN is denied', async () => {
    const handler = getHandler('get', '/:attemptId/certificate');

    await withMockedModels(
      [
        ...reviewerLookupMocks,
        [ExamAttempt, 'findById', () => queryResult({
          _id: 'attempt-b',
          tenantId: 'tenant-b',
          userId: { _id: 'candidate-b', name: 'B' },
          examId: { _id: 'exam-b', allowCertification: true },
        })],
      ],
      async () => {
        const req = {
          params: { attemptId: 'attempt-b' },
          user: { _id: 'admin-a', role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 'tenant-a' },
        };
        const res = makeRes();
        let nextError = null;
        await handler(req, res, (err) => { nextError = err; });

        assert.equal(nextError, null);
        assert.equal(res.statusCode, 403);
        assert.match(res.body.error, /your own certificates/i);
      }
    );
  });
});

describe('Admin attempt-mutation routes — cross-tenant denial, zero mutation', () => {
  const writeRouteCases = [
    { path: '/:attemptId/allow-reattempt', body: { reason: 'retake' } },
    { path: '/:attemptId/flag', body: { status: 'SUSPICIOUS' } },
    { path: '/:attemptId/notes', body: { note: 'checking' } },
    { path: '/:attemptId/recalculate', body: { confirmed: 'true' } },
    { path: '/:attemptId/resume', body: { reason: 'disconnect' } },
  ];

  for (const { path, body } of writeRouteCases) {
    test(`POST ${path}: cross-tenant admin is denied and the attempt is never saved`, async () => {
      const handler = getHandler('post', path);
      const saveCalls = [];
      const attemptDoc = {
        _id: 'attempt-b',
        tenantId: 'tenant-b',
        isCompleted: true,
        reAttemptAllowed: false,
        adminFlags: null,
        adminNotes: [],
      };
      attemptDoc.save = async () => { saveCalls.push({ ...attemptDoc }); };

      await withMockedModels(
        [[ExamAttempt, 'findById', () => queryResult(attemptDoc)]],
        async () => {
          const req = {
            params: { attemptId: 'attempt-b' },
            body,
            user: { _id: 'admin-a', role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 'tenant-a' },
          };
          const res = makeRes();
          let nextError = null;
          await handler(req, res, (err) => { nextError = err; });

          assert.equal(nextError, null);
          assert.equal(res.statusCode, 403);
          assert.match(res.body.error, /different tenant/i);
          assert.deepEqual(saveCalls, []);
        }
      );
    });
  }
});

describe('GET /candidate/:userId/attempt/:attemptId', () => {
  test('cross-tenant admin is denied before any answer data is read', async () => {
    const handler = getHandler('get', '/candidate/:userId/attempt/:attemptId');
    let answerFindCalled = false;

    await withMockedModels(
      [
        [ExamAttempt, 'findById', () => queryResult({
          _id: 'attempt-b',
          tenantId: 'tenant-b',
          userId: { _id: 'candidate-b', name: 'B', email: 'b@example.com' },
        })],
        [Answer, 'find', () => { answerFindCalled = true; return queryResult([]); }],
      ],
      async () => {
        const req = {
          params: { attemptId: 'attempt-b', userId: 'candidate-b' },
          user: { _id: 'admin-a', role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 'tenant-a' },
        };
        const res = makeRes();
        let nextError = null;
        await handler(req, res, (err) => { nextError = err; });

        assert.equal(nextError, null);
        assert.equal(res.statusCode, 403);
        assert.match(res.body.error, /different tenant/i);
        assert.equal(answerFindCalled, false);
      }
    );
  });

  test('same-tenant admin still gets the full answer breakdown (guard does not over-block)', async () => {
    const handler = getHandler('get', '/candidate/:userId/attempt/:attemptId');

    await withMockedModels(
      [
        [ExamAttempt, 'findById', () => queryResult({
          _id: 'attempt-a',
          tenantId: 'tenant-a',
          userId: { _id: 'candidate-a', name: 'A', email: 'a@example.com' },
        })],
        [Answer, 'find', () => queryResult([])],
      ],
      async () => {
        const req = {
          params: { attemptId: 'attempt-a', userId: 'candidate-a' },
          user: { _id: 'admin-a', role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 'tenant-a' },
        };
        const res = makeRes();
        let nextError = null;
        await handler(req, res, (err) => { nextError = err; });

        assert.equal(nextError, null);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.attempt._id, 'attempt-a');
        assert.deepEqual(res.body.sectionBreakdown, {});
      }
    );
  });
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import sessionsRouter from '../routes/sessions.js';
import ExamSession from '../models/ExamSession.js';
import ExamParticipant from '../models/ExamParticipant.js';
import SessionAssignment from '../models/SessionAssignment.js';
import User from '../models/User.js';
import ExamAttempt from '../models/ExamAttempt.js';

/**
 * P0-01 regression test (XAMIGO_PRODUCTION_READINESS_AUDIT.md section 15).
 *
 * `GET /:sessionId/candidates` used to load the session with an unscoped
 * `ExamSession.findById` and then admit any global TENANT_ADMIN/EXAM_CREATOR
 * regardless of which tenant the session belonged to, exposing a foreign
 * tenant's candidate names/emails/attempt/score data. The fix adds the same
 * "Tenant safety guard" that the sibling PUT/DELETE `/:sessionId` routes in
 * this file already use. These tests exercise the real, shipped route
 * handler (pulled directly off the Express router) with the Mongoose model
 * calls it makes stubbed out, so no live database is required.
 */

const getCandidatesHandler = () => {
  const layer = sessionsRouter.stack.find(
    (l) => l.route && l.route.path === '/:sessionId/candidates' && l.route.methods.get
  );
  if (!layer) throw new Error('GET /:sessionId/candidates route not found on sessions router');
  return layer.route.stack[layer.route.stack.length - 1].handle;
};

// Minimal thenable Mongoose-query stand-in: any property access (.select,
// .populate, .lean, ...) returns a chainable function, and awaiting the
// result resolves to `value` — lets the real handler run its real query
// chains against a fake result instead of a live database.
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

describe('GET /:sessionId/candidates tenant isolation (P0-01 regression)', () => {
  test('a Tenant Admin cannot list candidates for a foreign tenant session', async () => {
    const handler = getCandidatesHandler();
    const calls = [];

    await withMockedModels(
      [
        [ExamSession, 'findById', (id) => {
          calls.push(['ExamSession.findById', id]);
          return queryResult({
            _id: 'session-b',
            tenantId: 'tenant-b',
            examId: { _id: 'exam-b', subTenantId: null },
            createdBy: 'creator-b',
            assignAllCandidates: true,
          });
        }],
        [ExamParticipant, 'find', () => { calls.push(['ExamParticipant.find']); return queryResult([]); }],
        [User, 'findById', () => { calls.push(['User.findById']); return queryResult(null); }],
        [User, 'find', () => { calls.push(['User.find']); return queryResult([]); }],
        [SessionAssignment, 'find', () => { calls.push(['SessionAssignment.find']); return queryResult([]); }],
        [ExamAttempt, 'find', () => { calls.push(['ExamAttempt.find']); return queryResult([]); }],
      ],
      async () => {
        const req = {
          params: { sessionId: 'session-b' },
          user: { _id: 'admin-a', role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 'tenant-a' },
        };
        const res = makeRes();
        let nextError = null;

        await handler(req, res, (err) => { nextError = err; });

        assert.equal(nextError, null);
        assert.equal(res.statusCode, 403);
        assert.match(res.body.error, /different tenant/i);

        // No candidate/attempt data lookup may run once the tenant mismatch
        // is detected — proves no foreign-tenant data is ever touched, not
        // just that the response is denied.
        const dataCalls = calls.filter((call) => call[0] !== 'ExamSession.findById');
        assert.deepEqual(dataCalls, []);
      }
    );
  });

  test('a Tenant Admin can still list candidates for their own tenant session', async () => {
    const handler = getCandidatesHandler();
    const calls = [];

    await withMockedModels(
      [
        [ExamSession, 'findById', () => {
          calls.push('ExamSession.findById');
          return queryResult({
            _id: 'session-a',
            tenantId: 'tenant-a',
            examId: { _id: 'exam-a', subTenantId: null },
            createdBy: 'creator-a',
            assignAllCandidates: true,
          });
        }],
        [ExamParticipant, 'find', () => { calls.push('ExamParticipant.find'); return queryResult([]); }],
        [User, 'findById', () => { calls.push('User.findById'); return queryResult({ role: 'TENANT_ADMIN', tenantId: 'tenant-a' }); }],
        [User, 'find', () => { calls.push('User.find'); return queryResult([]); }],
        [SessionAssignment, 'find', () => { calls.push('SessionAssignment.find'); return queryResult([]); }],
        [ExamAttempt, 'find', () => { calls.push('ExamAttempt.find'); return queryResult([]); }],
      ],
      async () => {
        const req = {
          params: { sessionId: 'session-a' },
          user: { _id: 'admin-a', role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 'tenant-a' },
        };
        const res = makeRes();
        let nextError = null;

        await handler(req, res, (err) => { nextError = err; });

        assert.equal(nextError, null);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body.candidates, []);
        assert.deepEqual(res.body.stats, {
          total: 0, started: 0, submitted: 0, inProgress: 0, disqualified: 0, notStarted: 0,
        });

        // The tenant guard must not have short-circuited same-tenant access:
        // execution has to reach the permission check.
        assert.ok(calls.includes('User.findById'));
      }
    );
  });
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import adminRouter from '../routes/admin.js';
import User from '../models/User.js';
import SystemConfig from '../models/SystemConfig.js';

/**
 * CRITICAL cross-tenant regression (found live, via the Phase 1+2 closure
 * pass's two-tenant Playwright/managed-Mongo matrix run, then traced
 * statically): `GET /admin/candidates` scoped its query to the caller's own
 * tenant only when `req.user.role === 'EXAM_CREATOR' || ... === 'TENANT_ADMIN'
 * || ... === 'ACADEMIC_ADMIN'` — the bare, legacy, primary-role field. A
 * user's primary `role` never changes once set (services/userRoleService.js
 * addRole/removeRole only ever grow `roles[]`), so an existing account
 * created as CANDIDATE and later ALSO granted TENANT_ADMIN via `roles[]`
 * (supported today through `PUT /tenant-admin/users/:userId`) kept
 * `role:'CANDIDATE'` forever. The outer `requireRole(...)` gate already used
 * `hasAnyRole` and let them in on the strength of the granted role, but this
 * inner tenant-scoping check then silently fell through to an *unscoped*
 * `{role:'CANDIDATE'}` query — returning every candidate on the entire
 * platform, across every tenant, to that one account. The fix reads the same
 * roles[] set (via `hasAnyRole`) for the scoping decision, not the bare
 * field. This test drives the real, shipped route handler (pulled directly
 * off the Express router) with the Mongoose calls it makes stubbed out and
 * inspects the actual query filter passed to `User.find`/`countDocuments` —
 * proving the fix at the query level, not just the response.
 */

const getHandler = () => {
  const layer = adminRouter.stack.find(
    (l) => l.route && l.route.path === '/candidates' && l.route.methods.get
  );
  if (!layer) throw new Error('GET /candidates route not found on admin router');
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

describe('GET /admin/candidates tenant scoping for a multi-role actor', () => {
  test('a CANDIDATE-primary user who also holds TENANT_ADMIN via roles[] still gets a tenant-scoped query, not a platform-wide one', async () => {
    const handler = getHandler();
    let capturedFilter = null;

    await withMockedModels(
      [
        [User, 'find', (filter) => {
          capturedFilter = filter;
          return queryResult([]);
        }],
        [User, 'countDocuments', () => queryResult(0)],
        [SystemConfig, 'findOne', () => queryResult(null)],
      ],
      async () => {
        const req = {
          query: {},
          user: {
            _id: 'actor-1',
            role: 'CANDIDATE', // legacy primary role never changed after promotion
            roles: ['CANDIDATE', 'TENANT_ADMIN'],
            tenantId: 'tenant-a',
          },
        };
        const res = makeRes();
        let nextError = null;
        await handler(req, res, (err) => { nextError = err; });

        assert.equal(nextError, null);
        assert.equal(res.statusCode, 200);
        assert.ok(capturedFilter, 'User.find must have been called');
        assert.equal(
          capturedFilter.tenantId,
          'tenant-a',
          'the query must be scoped to the actor\'s own tenant, not left unscoped platform-wide'
        );
        assert.equal(capturedFilter.role, 'CANDIDATE');
      }
    );
  });

  test('a legacy single-role TENANT_ADMIN user is unaffected (regression guard)', async () => {
    const handler = getHandler();
    let capturedFilter = null;

    await withMockedModels(
      [
        [User, 'find', (filter) => {
          capturedFilter = filter;
          return queryResult([]);
        }],
        [User, 'countDocuments', () => queryResult(0)],
        [SystemConfig, 'findOne', () => queryResult(null)],
      ],
      async () => {
        const req = {
          query: {},
          user: { _id: 'actor-2', role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'], tenantId: 'tenant-a' },
        };
        const res = makeRes();
        await handler(req, res, () => {});

        assert.equal(capturedFilter.tenantId, 'tenant-a');
      }
    );
  });
});

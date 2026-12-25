import assert from 'node:assert/strict';
import { test } from 'node:test';
import superAdminRouter from '../routes/superAdmin.js';
import tenantAdminRouter from '../routes/tenantAdmin.js';

const listFilters = [
  { router: superAdminRouter, name: 'Super Admin', fields: ['tenantId', 'role', 'status', 'search'] },
  { router: tenantAdminRouter, name: 'Tenant Admin', fields: ['role', 'status', 'search', 'subTenantId'] },
];

const getValidator = (router) => {
  const route = router.stack.find((layer) => layer.route?.path === '/users' && layer.route.methods.get)?.route;
  assert.ok(route, 'GET /users route exists');
  return route.stack[0].handle;
};

const makeResponse = () => {
  const res = { statusCode: 200, body: null };
  res.status = (statusCode) => { res.statusCode = statusCode; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

for (const { router, name, fields } of listFilters) {
  test(`${name} user list rejects operator-shaped filters`, () => {
    const validate = getValidator(router);
    for (const field of fields) {
      const res = makeResponse();
      let continued = false;
      validate({ query: { [field]: { $ne: null } } }, res, () => { continued = true; });
      assert.equal(continued, false, `${field} must not reach the database query`);
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.field, field);
    }
  });

  test(`${name} user list accepts ordinary string filters`, () => {
    const validate = getValidator(router);
    const res = makeResponse();
    let continued = false;
    validate({ query: Object.fromEntries(fields.map((field) => [field, 'active'])) }, res, () => { continued = true; });
    assert.equal(continued, true);
    assert.equal(res.statusCode, 200);
  });
}

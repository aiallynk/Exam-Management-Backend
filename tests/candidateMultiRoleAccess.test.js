import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { canCandidateAccessExam } from '../middleware/examPermissions.js';
import User from '../models/User.js';
import Exam from '../models/Exam.js';
import ExamParticipant from '../models/ExamParticipant.js';

/**
 * Phase 2 multi-role regression (XAMIGO_9_9_PRODUCTION_ROADMAP.md):
 * `canCandidateAccessExam` used to check the legacy single `user.role`
 * field. A user's primary `role` never changes once set (see
 * services/userRoleService.js addRole/removeRole) — only `roles[]` grows —
 * so a user created as EXAM_CREATOR and later also granted CANDIDATE (e.g.
 * to preview/test their own exams as a candidate) kept role:'EXAM_CREATOR'
 * forever and was permanently denied candidate exam access despite
 * genuinely holding the role. The fix reads `roles[]` (via `hasRole`,
 * falling back to the legacy `role` field), matching the product's
 * documented multi-role identity model.
 */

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
    return await fn();
  } finally {
    originals.forEach(([model, method, original]) => { model[method] = original; });
  }
};

const basePublicExamMocks = ({ userRole, userRoles, userTenantId, examTenantId }) => [
  [User, 'findById', () => queryResult({ role: userRole, roles: userRoles, tenantId: userTenantId })],
  [Exam, 'findById', () => queryResult({ tenantId: examTenantId, isActive: true })],
  // isExamPublicForCandidates -> ExamParticipant.countDocuments === 0
  [ExamParticipant, 'countDocuments', () => queryResult(0)],
  // isCandidateAssignedToExam -> irrelevant for a public exam, but stubbed so
  // the Promise.all doesn't touch a live database either way.
  [ExamParticipant, 'findOne', () => queryResult(null)],
];

describe('canCandidateAccessExam — multi-role CANDIDATE recognition', () => {
  test('a user whose primary role is EXAM_CREATOR but who also holds CANDIDATE in roles[] is granted access', async () => {
    const result = await withMockedModels(
      basePublicExamMocks({
        userRole: 'EXAM_CREATOR',
        userRoles: ['EXAM_CREATOR', 'CANDIDATE'],
        userTenantId: 'tenant-a',
        examTenantId: 'tenant-a',
      }),
      () => canCandidateAccessExam('user-1', 'exam-1')
    );
    assert.equal(result, true);
  });

  test('a legacy single-role CANDIDATE user (no roles[] field) still gets access', async () => {
    const result = await withMockedModels(
      basePublicExamMocks({
        userRole: 'CANDIDATE',
        userRoles: undefined,
        userTenantId: 'tenant-a',
        examTenantId: 'tenant-a',
      }),
      () => canCandidateAccessExam('user-1', 'exam-1')
    );
    assert.equal(result, true);
  });

  test('a user who does not hold CANDIDATE in any form is still denied', async () => {
    const result = await withMockedModels(
      basePublicExamMocks({
        userRole: 'EXAM_CREATOR',
        userRoles: ['EXAM_CREATOR', 'EVALUATOR'],
        userTenantId: 'tenant-a',
        examTenantId: 'tenant-a',
      }),
      () => canCandidateAccessExam('user-1', 'exam-1')
    );
    assert.equal(result, false);
  });

  test('cross-tenant CANDIDATE access is still denied regardless of the multi-role fix', async () => {
    const result = await withMockedModels(
      basePublicExamMocks({
        userRole: 'CANDIDATE',
        userRoles: ['CANDIDATE'],
        userTenantId: 'tenant-a',
        examTenantId: 'tenant-b',
      }),
      () => canCandidateAccessExam('user-1', 'exam-1')
    );
    assert.equal(result, false);
  });
});

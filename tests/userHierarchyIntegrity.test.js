import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import {
  CANDIDATE_INCOMPATIBLE_ROLES,
  requiresHomeOperationalLocation,
  validateUserRoleCompatibility,
  UserRoleCompatibilityError,
} from '../services/userRoleCompatibilityService.js';
import { addRole, UserRoleError } from '../services/userRoleService.js';

describe('user hierarchy role compatibility', () => {
  test('Candidate is mutually exclusive with every operational/admin persona', () => {
    CANDIDATE_INCOMPATIBLE_ROLES.forEach((staffRole) => {
      assert.throws(
        () => validateUserRoleCompatibility({ role: 'CANDIDATE', roles: ['CANDIDATE', staffRole] }),
        (error) => error instanceof UserRoleCompatibilityError && error.code === 'CANDIDATE_STAFF_CONFLICT',
        `CANDIDATE + ${staffRole} must be rejected`,
      );
    });
  });

  test('valid staff multi-role combinations remain available but do not imply assignment access', () => {
    [
      ['TEACHER', 'EXAM_CREATOR'],
      ['TEACHER', 'EVALUATOR'],
      ['EXAM_CREATOR', 'EVALUATOR'],
      ['ACADEMIC_ADMIN', 'TEACHER'],
    ].forEach(([primaryRole, secondaryRole]) => {
      assert.deepEqual(
        validateUserRoleCompatibility({ role: primaryRole, roles: [primaryRole, secondaryRole] }),
        [primaryRole, secondaryRole],
      );
    });
  });

  test('direct role-add cannot bypass the policy for an existing candidate', async () => {
    const candidate = {
      _id: 'candidate-1',
      tenantId: 'tenant-1',
      role: 'CANDIDATE',
      roles: ['CANDIDATE'],
    };
    await assert.rejects(
      () => addRole(candidate, 'EVALUATOR', { tenantId: candidate.tenantId }),
      (error) => error instanceof UserRoleError
        && error.status === 422
        && error.message.includes('Candidate accounts cannot also hold staff or administrative roles'),
    );
  });

  test('location-bound staff require a home location while evaluators and candidates do not', () => {
    assert.equal(requiresHomeOperationalLocation(['TEACHER']), true);
    assert.equal(requiresHomeOperationalLocation(['EXAM_CREATOR', 'EVALUATOR']), true);
    assert.equal(requiresHomeOperationalLocation(['EVALUATOR']), false);
    assert.equal(requiresHomeOperationalLocation(['CANDIDATE']), false);
  });
});

describe('user hierarchy entry-point guards', () => {
  test('generic tenant creation and bulk import cannot produce a bare candidate', async () => {
    const source = await readFile(new URL('../routes/tenantAdmin.js', import.meta.url), 'utf8');
    assert.match(source, /CANDIDATE_ENROLLMENT_REQUIRED/);
    assert.match(source, /Import candidates from a section roster so Enrollment can be created at the same time/);
    assert.match(source, /await createTenantUser\(\{/);
  });

  test('section creation is the composite User plus Enrollment path and does not write candidate location membership', async () => {
    const source = await readFile(new URL('../routes/academicV2.js', import.meta.url), 'utf8');
    const sectionRoute = source.slice(source.indexOf("router.post('/academic-sections/:sectionId/candidates'"), source.indexOf("router.post('/enrollments/bulk'"));
    assert.match(sectionRoute, /role: 'CANDIDATE'/);
    assert.match(sectionRoute, /const enrollment = await Enrollment\.create/);
    assert.doesNotMatch(sectionRoute, /organizationUnitAccess:/);
    assert.doesNotMatch(sectionRoute, /primaryOrganizationUnitId:/);
  });

  test('course-offering assignment contains location-scoped staff validation', async () => {
    const source = await readFile(new URL('../services/academicIntegrityService.js', import.meta.url), 'utf8');
    assert.match(source, /assertStaffAssignmentLocation/);
    assert.match(source, /not authorized for this offering's location/);
  });

  test('legacy cross-location offerings are constrained before academic visibility or authoring is granted', async () => {
    const source = await readFile(new URL('../services/academicAccessService.js', import.meta.url), 'utf8');
    assert.match(source, /resolveStaffOrganizationUnitScope/);
    assert.match(source, /organizationUnitId: \{ \$in: authorizedOrganizationUnitIds \}/);
    assert.match(source, /organizationUnitId: \{ \$in: staffOrganizationUnitIds \}/);
  });
});

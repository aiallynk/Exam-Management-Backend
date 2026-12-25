import { ALL_ROLES } from '../utils/userRoles.js';

// One backend-owned policy for every role mutation.  It is deliberately
// dependency-free so both the User schema (last line of defence) and the
// user-domain service can use exactly the same rule without a Mongoose cycle.
export const CANDIDATE_INCOMPATIBLE_ROLES = Object.freeze([
  'TENANT_ADMIN',
  'ACADEMIC_ADMIN',
  'TEACHER',
  'EXAM_CREATOR',
  'EVALUATOR',
]);

export const HOME_LOCATION_REQUIRED_ROLES = Object.freeze([
  'ACADEMIC_ADMIN',
  'TEACHER',
  'EXAM_CREATOR',
]);

export class UserRoleCompatibilityError extends Error {
  constructor(message, code = 'ROLE_COMBINATION_NOT_ALLOWED') {
    super(message);
    this.name = 'UserRoleCompatibilityError';
    this.status = 422;
    this.statusCode = 422;
    this.code = code;
  }
}

export const normalizeRequestedRoles = ({ role, roles } = {}) => {
  const rawRoles = Array.isArray(roles) && roles.length ? roles : [role];
  return Array.from(new Set(rawRoles
    .map((value) => String(value || '').trim().toUpperCase())
    .filter(Boolean)));
};

export const requiresHomeOperationalLocation = (roles = []) =>
  roles.some((role) => HOME_LOCATION_REQUIRED_ROLES.includes(role));

export const isCandidateOnlyRoleSet = (roles = []) =>
  roles.length === 1 && roles[0] === 'CANDIDATE';

/**
 * Validates compatibility only.  Assignment and resource access remain
 * independently enforced by CourseOffering, Enrollment and
 * ExaminerAssignment checks; a role never grants those records by itself.
 */
export function validateUserRoleCompatibility({ role, roles } = {}) {
  const normalized = normalizeRequestedRoles({ role, roles });
  const primaryRole = String(role || '').trim().toUpperCase();

  if (!primaryRole || !normalized.includes(primaryRole)) {
    throw new UserRoleCompatibilityError(
      'The primary role must also be included in roles.',
      'PRIMARY_ROLE_MISSING',
    );
  }

  if (normalized.some((candidate) => !ALL_ROLES.includes(candidate))) {
    throw new UserRoleCompatibilityError(
      'One or more requested roles are unsupported.',
      'ROLE_UNSUPPORTED',
    );
  }

  if (normalized.includes('CANDIDATE') && normalized.some((candidate) => CANDIDATE_INCOMPATIBLE_ROLES.includes(candidate))) {
    throw new UserRoleCompatibilityError(
      'Candidate accounts cannot also hold staff or administrative roles. Create a separate staff account or change the existing account role.',
      'CANDIDATE_STAFF_CONFLICT',
    );
  }

  if (normalized.includes('SUPER_ADMIN') && normalized.length > 1) {
    throw new UserRoleCompatibilityError(
      'SUPER_ADMIN cannot be combined with tenant operational roles.',
      'SUPER_ADMIN_TENANT_CONFLICT',
    );
  }

  return normalized;
}

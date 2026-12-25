/**
 * Read-only user/hierarchy integrity diagnostic.
 *
 * Usage:
 *   node scripts/auditUserHierarchy.js --dry-run
 *   node scripts/auditUserHierarchy.js --dry-run --tenant=<tenant ObjectId>
 *
 * This script deliberately has no --apply mode. It makes no database writes,
 * creates no indexes, and reports ambiguous legacy records for an operator to
 * repair through the normal, audited admin workflows after review.
 */
import mongoose from 'mongoose';
import config from '../config/env.js';
import User from '../models/User.js';
import ExaminerAssignment from '../models/ExaminerAssignment.js';
import {
  Enrollment,
  OrganizationUnit,
  CourseOffering,
} from '../models/academic/index.js';
import { validateUserRoleCompatibility } from '../services/userRoleCompatibilityService.js';

const dryRun = process.argv.includes('--dry-run');
const tenantArgument = process.argv.find((argument) => argument.startsWith('--tenant='));
const tenantId = tenantArgument ? tenantArgument.slice('--tenant='.length).trim() : '';
const id = (value) => value == null ? '' : String(value);
const uniqueIds = (values = []) => [...new Set(values.filter(Boolean).map(id))];
const userRoles = (user) => uniqueIds(Array.isArray(user.roles) && user.roles.length ? user.roles : [user.role]);
const homeAndDelegatedLocations = (user) => uniqueIds([
  user.primaryOrganizationUnitId,
  ...(Array.isArray(user.organizationUnitAccess) ? user.organizationUnitAccess.map((entry) => entry?.organizationUnitId || entry) : []),
]);

if (!dryRun) {
  console.error('Refusing to run without --dry-run. This diagnostic is intentionally read-only.');
  process.exitCode = 2;
} else if (tenantId && !mongoose.isValidObjectId(tenantId)) {
  console.error('--tenant must be a MongoDB ObjectId.');
  process.exitCode = 2;
} else {
  const run = async () => {
    // Avoid index build/create side effects even when pointed at production.
    await mongoose.connect(config.mongodbUri, {
      dbName: config.mongodbDbName,
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 10000,
    });

    const tenantFilter = tenantId ? { tenantId } : {};
    const [users, units] = await Promise.all([
      User.find(tenantFilter)
        .select('_id tenantId email name role roles status primaryOrganizationUnitId organizationUnitAccess')
        .lean(),
      OrganizationUnit.find(tenantFilter).select('_id tenantId parentOrganizationUnitId').lean(),
    ]);

    const childrenByTenantAndParent = new Map();
    units.forEach((unit) => {
      const key = `${id(unit.tenantId)}:${id(unit.parentOrganizationUnitId)}`;
      childrenByTenantAndParent.set(key, [...(childrenByTenantAndParent.get(key) || []), id(unit._id)]);
    });
    const expandLocations = (tenant, roots) => {
      const allowed = new Set(uniqueIds(roots));
      const queue = [...allowed];
      while (queue.length) {
        const parentId = queue.shift();
        const children = childrenByTenantAndParent.get(`${id(tenant)}:${parentId}`) || [];
        children.forEach((childId) => {
          if (!allowed.has(childId)) {
            allowed.add(childId);
            queue.push(childId);
          }
        });
      }
      return allowed;
    };

    const report = {
      generatedAt: new Date().toISOString(),
      mode: 'READ_ONLY_DRY_RUN',
      tenantId: tenantId || 'ALL_TENANTS',
      usersInspected: users.length,
      summary: {},
      findings: {},
      guidance: [
        'Review each finding before changing data. This report never mutates users, assignments, or enrollments.',
        'Repair home locations and assignments through tenant-admin workflows; do not infer a location from a stale assignment.',
        'For a candidate/staff conflict, choose the real persona and use a separate account when both histories must be retained.',
      ],
    };
    const addFinding = (type, user, detail = {}) => {
      const row = {
        userId: id(user._id),
        tenantId: id(user.tenantId),
        email: user.email,
        name: user.name,
        roles: userRoles(user),
        ...detail,
      };
      report.findings[type] = report.findings[type] || [];
      report.findings[type].push(row);
    };

    for (const user of users) {
      const roles = userRoles(user);
      const locationRoots = homeAndDelegatedLocations(user);
      let compatibilityError = null;
      try {
        validateUserRoleCompatibility({ role: user.role, roles });
      } catch (error) {
        compatibilityError = error.message;
      }
      if (compatibilityError) addFinding('INVALID_ROLE_COMBINATION', user, { error: compatibilityError });

      const candidate = roles.includes('CANDIDATE');
      const teacher = roles.includes('TEACHER');
      const creator = roles.includes('EXAM_CREATOR');
      const evaluator = roles.includes('EVALUATOR');
      const needsHomeLocation = roles.some((role) => ['ACADEMIC_ADMIN', 'TEACHER', 'EXAM_CREATOR'].includes(role));
      if (needsHomeLocation && !user.primaryOrganizationUnitId) {
        addFinding('STAFF_WITHOUT_HOME_LOCATION', user);
      }
      if (candidate && locationRoots.length) {
        addFinding('CANDIDATE_WITH_USER_LOCATION_MEMBERSHIP', user, { locationIds: locationRoots });
      }
      if (user.organizationUnitAccess?.length) {
        addFinding('DELEGATED_LOCATION_ACCESS_REVIEW', user, {
          delegatedLocationIds: uniqueIds(user.organizationUnitAccess.map((entry) => entry?.organizationUnitId || entry)),
        });
      }

      const [activeEnrollments, activeEvaluatorAssignments, assignedOfferings, staleOfferings] = await Promise.all([
        candidate ? Enrollment.find({ tenantId: user.tenantId, userId: user._id, status: 'ACTIVE' })
          .select('_id academicSessionId programId cohortId academicSectionId').lean() : [],
        evaluator ? ExaminerAssignment.find({
          tenantId: user.tenantId,
          examinerId: user._id,
          status: 'ACTIVE',
          $or: [{ accessExpiresAt: null }, { accessExpiresAt: { $gt: new Date() } }],
        }).select('_id examId scopeType accessExpiresAt').lean() : [],
        (teacher || creator) ? CourseOffering.find({
          tenantId: user.tenantId,
          status: 'ACTIVE',
          $or: [
            ...(teacher ? [{ facultyUserId: user._id }] : []),
            ...(creator ? [{ assessmentCreatorUserIds: user._id }] : []),
          ],
        }).select('_id organizationUnitId courseId academicSessionId academicSectionId').lean() : [],
        (teacher || creator) ? CourseOffering.find({
          tenantId: user.tenantId,
          status: { $ne: 'ACTIVE' },
          $or: [
            ...(teacher ? [{ facultyUserId: user._id }] : []),
            ...(creator ? [{ assessmentCreatorUserIds: user._id }] : []),
          ],
        }).select('_id status organizationUnitId').lean() : [],
      ]);

      if (candidate && !activeEnrollments.length) addFinding('CANDIDATE_WITHOUT_ACTIVE_ENROLLMENT', user);
      if (candidate && activeEnrollments.length > 1) {
        addFinding('CANDIDATE_MULTIPLE_ACTIVE_ENROLLMENTS_REVIEW', user, {
          enrollmentIds: activeEnrollments.map((enrollment) => id(enrollment._id)),
        });
      }
      if (evaluator && !activeEvaluatorAssignments.length) addFinding('EVALUATOR_WITHOUT_ACTIVE_EXAMINER_ASSIGNMENT', user);
      if ((teacher || creator) && staleOfferings.length) {
        addFinding('STAFF_WITH_STALE_COURSE_OFFERING_ASSIGNMENT', user, {
          offeringIds: staleOfferings.map((offering) => id(offering._id)),
        });
      }
      if ((teacher || creator) && assignedOfferings.length) {
        const allowedLocations = expandLocations(user.tenantId, locationRoots);
        const outsideLocation = assignedOfferings.filter((offering) => !allowedLocations.has(id(offering.organizationUnitId)));
        if (outsideLocation.length) {
          addFinding('STAFF_COURSE_OFFERING_OUTSIDE_HOME_OR_DELEGATION', user, {
            homeLocationId: id(user.primaryOrganizationUnitId) || null,
            offendingOfferingIds: outsideLocation.map((offering) => id(offering._id)),
          });
        }
      }
    }

    Object.entries(report.findings).forEach(([type, rows]) => { report.summary[type] = rows.length; });
    console.log(JSON.stringify(report, null, 2));
  };

  run()
    .catch((error) => {
      console.error('User hierarchy audit failed:', error.message);
      process.exitCode = 1;
    })
    .finally(async () => {
      await mongoose.disconnect();
    });
}

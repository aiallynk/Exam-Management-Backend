import { test, expect } from '@playwright/test';
import { credentialsFor, loginAs, callApiAs, expectDenied } from './fixtures.js';

/**
 * Phase 1 + Phase 2 closure: genuine cross-TENANT IDOR matrix, run against a
 * real disposable MongoDB (mongodb-memory-server), a real spawned backend,
 * and a real browser (PHASE5_E2E_MANAGED=true) — not mocked route handlers.
 * This is the evidence tier above the unit-level tenant-isolation tests
 * already in Exam-Management-Backend/tests/*TenantIsolation.test.js.
 *
 * Seed layout (Exam-Management-Backend/scripts/e2e/seedPhase5Demo.js):
 *   Tenant A ("ABC Education Group") — the rich school tenant: TENANT_ADMIN,
 *   ACADEMIC_ADMIN, TEACHER, EXAM_CREATOR, EVALUATOR, 5 CANDIDATEs, a full
 *   exam/session/attempt/answer/evaluator-assignment/answer-script dataset.
 *   Tenant B ("Phase 5 Isolation Tenant") — a separate tenant with its own
 *   TENANT_ADMIN, EXAM_CREATOR and CANDIDATE, plus its own minimal
 *   exam/session/attempt, specifically for this matrix.
 *
 * Every test in this file proves the same property in one direction or the
 * other: an authenticated actor in one tenant, given a real resource ID that
 * belongs to the OTHER tenant, is denied — not just a status code, but (for
 * read routes) with no sensitive foreign payload in the body, and (for the
 * one write route exercised here) with no foreign mutation actually applied.
 */

const requireEnv = (name) => {
  const value = process.env[name];
  return value || null;
};

test.describe('Session candidates (P0-01) — full actor matrix', () => {
  // Original direction: Tenant A actors against Tenant B's session.
  for (const role of ['TENANT_ADMIN', 'EXAM_CREATOR', 'EVALUATOR', 'CANDIDATE']) {
    test(`Tenant A ${role} cannot list candidates for a Tenant B session`, async ({ page }) => {
      const credentials = credentialsFor(role);
      const tenantBSessionId = requireEnv('E2E_TENANT_B_SESSION_ID');
      test.skip(!credentials || !tenantBSessionId, `Set E2E_${role}_EMAIL/PASSWORD and E2E_TENANT_B_SESSION_ID.`);

      await loginAs(page, credentials);
      const response = await callApiAs(page, 'GET', `/exam-sessions/${tenantBSessionId}/candidates`);
      expect(expectDenied(response), `expected 403/404, got ${response.status()}`).toBe(true);

      const body = await response.text();
      expect(body).not.toMatch(/tenant\.b\.candidate@xamigo\.test/i);
    });
  }

  // The audit's original finding direction: Tenant B admin against Tenant A's
  // (richer, real-candidate-data) session — the exact P0-01 shape.
  test('Tenant B TENANT_ADMIN cannot list candidates for a Tenant A session', async ({ page }) => {
    const credentials = credentialsFor('TENANT_B_ADMIN');
    const tenantASessionId = requireEnv('E2E_OF_SESSION_ID');
    test.skip(!credentials || !tenantASessionId, 'Set E2E_TENANT_B_ADMIN_EMAIL/PASSWORD and E2E_OF_SESSION_ID.');

    await loginAs(page, credentials);
    const response = await callApiAs(page, 'GET', `/exam-sessions/${tenantASessionId}/candidates`);
    expect(response.status()).toBe(403);

    const body = await response.text();
    // None of Tenant A's real seeded candidate emails/names may leak.
    expect(body).not.toMatch(/phase5\.candidate\.\d@xamigo\.test/i);
    expect(body).not.toMatch(/Candidate \d/);
  });

  test('SUPER_ADMIN retains the intended platform-wide cross-tenant exception', async ({ page }) => {
    const credentials = credentialsFor('SUPER_ADMIN');
    const tenantBSessionId = requireEnv('E2E_TENANT_B_SESSION_ID');
    test.skip(!credentials || !tenantBSessionId, 'Set E2E_SUPER_ADMIN_EMAIL/PASSWORD and E2E_TENANT_B_SESSION_ID.');

    await loginAs(page, credentials);
    const response = await callApiAs(page, 'GET', `/exam-sessions/${tenantBSessionId}/candidates`);
    expect(response.status(), 'Super Admin must retain platform-wide session visibility by design').toBe(200);
    const body = await response.json();
    expect(body).toHaveProperty('candidates');
  });
});

test.describe('Cross-tenant IDOR matrix — Tenant B actors vs. Tenant A resources', () => {
  const resourceCases = [
    {
      name: 'Exam detail',
      idEnv: 'E2E_OF_EXAM_ID',
      method: 'GET',
      path: (id) => `/exams/${id}`,
      leakPattern: /Phase 5 Science OF Assessment/,
    },
    {
      name: 'Exam update (write)',
      idEnv: 'E2E_OF_EXAM_ID',
      method: 'PUT',
      path: (id) => `/exams/${id}`,
      data: { description: 'cross-tenant IDOR probe' },
    },
    {
      name: 'Question detail (answer key)',
      idEnv: 'E2E_OF_QUESTION_ID',
      method: 'GET',
      path: (id) => `/exams/${requireEnv('E2E_OF_EXAM_ID')}/questions/${id}`,
      leakPattern: /Photosynthesis/,
    },
    {
      name: 'Question paper list (parent-scoped, no direct single-paper route exists)',
      idEnv: 'E2E_OF_EXAM_ID',
      method: 'GET',
      path: (id) => `/exams/${id}/question-papers`,
    },
    {
      name: 'Attempt results (Phase 2 fix)',
      idEnv: 'E2E_OF_ATTEMPT_ID',
      method: 'GET',
      path: (id) => `/exam-attempts/${id}/results`,
      leakPattern: /Plants make oxygen and food/,
    },
    {
      name: 'Attempt certificate (Phase 2 fix)',
      idEnv: 'E2E_OF_ATTEMPT_ID',
      method: 'GET',
      path: (id) => `/exam-attempts/${id}/certificate`,
    },
    {
      name: 'Candidate attempt view (Phase 2 fix)',
      idEnv: 'E2E_OF_ATTEMPT_ID',
      method: 'GET',
      path: (id) => `/exam-attempts/candidate/${requireEnv('E2E_CANDIDATE_ID')}/attempt/${id}`,
      leakPattern: /Plants make oxygen and food/,
    },
    {
      name: 'Answer script (offline evaluation derivative)',
      idEnv: 'E2E_FINALIZED_DERIVATIVE_SCRIPT_ID',
      method: 'GET',
      path: (id) => `/answer-scripts/${id}`,
    },
    {
      name: "Examiner assignment's attempts",
      idEnv: 'E2E_EVALUATOR_ASSIGNMENT_ID',
      method: 'GET',
      path: (id) => `/examiner-assignments/${id}/attempts`,
    },
  ];

  for (const actorRole of ['TENANT_B_ADMIN', 'TENANT_B_CANDIDATE']) {
    for (const resourceCase of resourceCases) {
      test(`${actorRole} cannot reach Tenant A's ${resourceCase.name}`, async ({ page }) => {
        const credentials = credentialsFor(actorRole);
        const resourceId = requireEnv(resourceCase.idEnv);
        test.skip(!credentials || !resourceId, `Set E2E_${actorRole}_EMAIL/PASSWORD and ${resourceCase.idEnv}.`);

        await loginAs(page, credentials);
        const response = await callApiAs(page, resourceCase.method, resourceCase.path(resourceId), resourceCase.data);
        expect(expectDenied(response), `expected 403/404, got ${response.status()} for ${resourceCase.method} ${resourceCase.path(resourceId)}`).toBe(true);

        if (resourceCase.leakPattern) {
          const body = await response.text();
          expect(body).not.toMatch(resourceCase.leakPattern);
        }
      });
    }
  }

  test('Tenant B TENANT_ADMIN allow-reattempt on a Tenant A attempt is denied AND applies no mutation', async ({ page }) => {
    const deniedCredentials = credentialsFor('TENANT_B_ADMIN');
    const creatorCredentials = credentialsFor('EXAM_CREATOR');
    const attemptId = requireEnv('E2E_OF_ATTEMPT_ID');
    test.skip(!deniedCredentials || !creatorCredentials || !attemptId, 'Set E2E_TENANT_B_ADMIN_*, E2E_EXAM_CREATOR_*, and E2E_OF_ATTEMPT_ID.');

    await loginAs(page, deniedCredentials);
    const denied = await callApiAs(page, 'POST', `/exam-attempts/${attemptId}/allow-reattempt`, { reason: 'cross-tenant IDOR probe' });
    expect(denied.status()).toBe(403);

    // Verify state with a fresh browser page. Reusing the denied actor's page
    // let unrelated tenant-admin dashboard requests set the frontend's
    // in-memory connection-cooldown before the second login. This is a test
    // lifecycle boundary, not an application retry or timeout change.
    const creatorPage = await page.context().newPage();
    try {
      await loginAs(creatorPage, creatorCredentials);
      const verify = await callApiAs(creatorPage, 'GET', `/exam-attempts/${attemptId}/results`);
      expect(verify.status()).toBe(200);
      const verifyBody = await verify.json();
      expect(verifyBody.attempt.reAttemptAllowed, 'Tenant B admin must not have been able to mutate a Tenant A attempt').toBeFalsy();
    } finally {
      await creatorPage.close();
    }
  });
});

test.describe('REVIEW_ANSWERS cross-tenant bypass (canBypassReleaseWindow)', () => {
  test('a Tenant B admin (who would bypass in their own tenant) does not bypass for a Tenant A attempt', async ({ page }) => {
    // TENANT_B_ADMIN holds the same TENANT_ADMIN role that legitimately
    // bypasses the release window for same-tenant attempts (ADMIN_VIEWER_ROLES)
    // — this specifically proves that role membership alone no longer grants
    // the bypass across a tenant boundary, only within it.
    const credentials = credentialsFor('TENANT_B_ADMIN');
    const attemptId = requireEnv('E2E_OF_ATTEMPT_ID');
    test.skip(!credentials || !attemptId, 'Set E2E_TENANT_B_ADMIN_EMAIL/PASSWORD and E2E_OF_ATTEMPT_ID.');

    await loginAs(page, credentials);
    const response = await callApiAs(page, 'GET', `/exam-attempts/${attemptId}/results`);
    expect(response.status()).toBe(403);
  });

  test('a legitimately-scoped Tenant A reviewer still bypasses for their own tenant (regression guard)', async ({ page }) => {
    const credentials = credentialsFor('EXAM_CREATOR');
    const attemptId = requireEnv('E2E_OF_ATTEMPT_ID');
    test.skip(!credentials || !attemptId, 'Set E2E_EXAM_CREATOR_EMAIL/PASSWORD and E2E_OF_ATTEMPT_ID.');

    await loginAs(page, credentials);
    const response = await callApiAs(page, 'GET', `/exam-attempts/${attemptId}/results`);
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body).toHaveProperty('answers');
  });
});

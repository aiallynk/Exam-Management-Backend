// Shared login helper + credential lookup for every spec in this suite.
// Every spec that needs a role skips itself (test.skip) rather than failing
// when that role's env vars are absent, so this suite is safe to check in
// and safe to run partially (e.g. only the roles a given tenant has staffed).

const ROLE_ENV_PREFIX = {
  SUPER_ADMIN: 'E2E_SUPER_ADMIN',
  TENANT_ADMIN: 'E2E_TENANT_ADMIN',
  ACADEMIC_ADMIN: 'E2E_ACADEMIC_ADMIN',
  TEACHER: 'E2E_TEACHER',
  EXAM_CREATOR: 'E2E_EXAM_CREATOR',
  CANDIDATE: 'E2E_CANDIDATE',
  EVALUATOR: 'E2E_EVALUATOR',
  MULTI_ROLE: 'E2E_MULTI_ROLE',
  TENANT_B_ADMIN: 'E2E_TENANT_B_ADMIN',
  TENANT_B_CANDIDATE: 'E2E_TENANT_B_CANDIDATE',
};

export const credentialsFor = (role) => {
  const prefix = ROLE_ENV_PREFIX[role];
  const email = process.env[`${prefix}_EMAIL`];
  const password = process.env[`${prefix}_PASSWORD`];
  return email && password ? { email, password } : null;
};

// Logs in via the real login form (no API shortcut) so this also exercises
// the auth screen itself. Waits for navigation away from /auth/login as the
// signal that the app's role-based redirect fired.
export const loginAs = async (page, { email, password }) => {
  await page.goto('/auth/login');
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole('button', { name: /login/i }).click();
  await page.waitForURL((url) => !url.pathname.includes('/auth/login'), { timeout: 15_000 });
};

// Fails the test on any browser console error captured during its run —
// used by every spec below per Part K's "no console errors" requirement.
export const collectConsoleErrors = (page) => {
  const errors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
};

// Pulls the bearer token the app itself stored after loginAs() and issues a
// real HTTP call against the real running backend with it — an authenticated
// API-level probe, not a browser-UI click-through.
export const tokenForPage = (page) => page.evaluate(() =>
  window.sessionStorage.getItem('accessToken') || window.localStorage.getItem('accessToken'));

export const callApiAs = async (page, method, path, data) => {
  const token = await tokenForPage(page);
  return page.request.fetch(`/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Requested-With': 'XMLHttpRequest',
      ...(data ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(data ? { data } : {}),
  });
};

// The existing security-convention denial shape used across this backend
// (some routes 403, some 404 — see routes/sessions.js's Tenant safety guard
// vs. a plain not-found) — this suite intentionally does not standardize it.
export const expectDenied = (response) => [403, 404].includes(response.status());

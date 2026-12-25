# Xamigo V2 — Authenticated browser smoke tests

Playwright specs covering the mandatory browser-level checks from the V2
Master Phase 2 brief: role-based direct-URL authorization, the WizKids
removal regression, the Frameworks & Guidelines / Rubrics UI, and a
Step 1 (Context & Assessment Strategy) smoke check in the exam creator.

## Why these don't run automatically

`npm test` in `Exam-Management-Backend` and `Exam-Management-Frontend`
intentionally stays pure-unit (no DB, no browser) — that's what makes those
suites fast and safe to run unattended. This suite is the opposite: it needs
a **real running backend + frontend + database** and **real login
credentials** for each role it exercises. Nothing here should run without a
deliberate decision about which database it's pointed at.

**Check `Exam-Management-Backend/.env` before running anything.** In this
checkout, `MONGODB_URI` points at a live Atlas cluster used by the actual
application — not a disposable test database. `assessment-governance.spec.js`
creates real Framework/RubricTemplate documents as its test tenant admin;
running it against that cluster writes real records to a shared database.
Point `MONGODB_URI` at a disposable/staging database (or a fresh Atlas
project) and seed a throwaway test tenant before running this suite for real.

## Setup

```bash
cd e2e
npm install
npx playwright install chromium   # first time only
cp .env.example .env              # fill in test-tenant credentials
```

Start the backend and frontend against a test/staging database, then:

```bash
npm test              # headless
npm run test:headed   # see the browser
npm run report        # open the HTML report from the last run
```

Any role whose `E2E_<ROLE>_EMAIL`/`_PASSWORD` env vars are unset is skipped,
not failed — run whichever subset of roles you have test accounts for.

## Coverage

| Spec | Covers |
| --- | --- |
| `auth-role-routing.spec.js` | All seven personas land on their own workspace; forbidden cross-workspace direct URLs are rejected; unauthenticated direct access redirects to login |
| `persona-api-authorization.spec.js` | Direct API denials, including cross-teacher roster, cross-creator exam, unassigned evaluator attempt, and out-of-scope Academic Admin mutation when optional fixture IDs are supplied |
| `wizkids-absence.spec.js` | No visible text, link, or console output mentions the retired product across tenant-admin routes |
| `assessment-governance.spec.js` | Framework create → scoped draft version with a blueprint section → publish (immutable); rubric create → edit draft → publish (mandatory tests #4, #5) |
| `create-exam-context-strategy.spec.js` | CreateExamEnhanced Step 1 renders, purpose selection works, policy resolution never shows a raw "undefined" |

## Known gaps (see docs/XAMIGO_V2_MASTER_PHASE_2_STATUS.md)

Not yet written, because they need a seeded exam/session/attempt (multi-step
setup that should be verified against a real running app before being
checked in as a spec, not guessed blind):

- FOR Learning candidate feedback + retry (mandatory tests #6, #7)
- OF answer-leak prevention at the network/API level (mandatory test #8)
- Evaluator rubric criterion override (mandatory test #10)
- Result release regression (mandatory test #17)

The Playwright matrix runs every spec at 390 px, 768 px, 1024 px, and 1440 px. This
validates breakpoint behavior only when the corresponding test credentials
and a disposable/staging backend are available; a skipped credential-backed
test is not evidence that its UI passed.

The existing specs establish the login/navigation pattern (`fixtures.js`)
these can reuse once a seeded test exam is available.

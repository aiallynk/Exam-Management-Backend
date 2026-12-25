import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
// This suite used to live only in the non-Git workspace root. It now travels
// with the backend repository so release CI can execute the same managed
// harness. Keep the old root layout usable for local operators as well.
const workspaceRoot = process.env.XAMIGO_E2E_WORKSPACE_ROOT
  ? path.resolve(process.env.XAMIGO_E2E_WORKSPACE_ROOT)
  : path.basename(path.dirname(__dirname)) === 'Exam-Management-Backend'
    ? path.resolve(__dirname, '..', '..')
    : path.resolve(__dirname, '..');
const backendRoot = path.join(workspaceRoot, 'Exam-Management-Backend');
const frontendRoot = path.join(workspaceRoot, 'Exam-Management-Frontend');
const backendPort = Number(process.env.E2E_BACKEND_PORT || 4105);
const frontendUrl = process.env.E2E_BASE_URL || 'http://127.0.0.1:5185';

const waitForUrl = async (url, child, label) => {
  let latestError = '';
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`${label} exited before becoming ready (code ${child.exitCode}).\n${child.phase5Logs?.join('\n') || ''}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
      latestError = `${response.status} ${response.statusText}`;
    } catch (error) {
      latestError = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} was not ready at ${url}: ${latestError}\n${child.phase5Logs?.join('\n') || ''}`);
};

const spawnService = (command, args, options) => {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  child.phase5Logs = [];
  const collect = (chunk) => {
    child.phase5Logs.push(String(chunk).trim());
    if (child.phase5Logs.length > 80) child.phase5Logs.shift();
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  return child;
};

const stopChild = async (child) => {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
};

const applySeedEnvironment = (seed) => {
  const roleMap = {
    SUPER_ADMIN: 'E2E_SUPER_ADMIN', TENANT_ADMIN: 'E2E_TENANT_ADMIN',
    ACADEMIC_ADMIN: 'E2E_ACADEMIC_ADMIN', TEACHER: 'E2E_TEACHER',
    EXAM_CREATOR: 'E2E_EXAM_CREATOR', EVALUATOR: 'E2E_EVALUATOR',
    CANDIDATE: 'E2E_CANDIDATE', MULTI_ROLE: 'E2E_MULTI_ROLE',
    // Genuine cross-tenant actors (Tenant B / "Phase 5 Isolation Tenant"),
    // for real IDOR tests: real login + real HTTP call against a Tenant A
    // resource ID, not a mocked route handler.
    TENANT_B_ADMIN: 'E2E_TENANT_B_ADMIN', TENANT_B_CANDIDATE: 'E2E_TENANT_B_CANDIDATE',
  };
  for (const [role, prefix] of Object.entries(roleMap)) {
    process.env[`${prefix}_EMAIL`] = seed.credentials[role].email;
    process.env[`${prefix}_PASSWORD`] = seed.credentials[role].password;
  }
  const idMap = {
    tenantAId: 'E2E_TENANT_A_ID',
    tenantBId: 'E2E_TENANT_B_ID',
    candidateId: 'E2E_CANDIDATE_ID',
    otherTeacherCourseOfferingId: 'E2E_OTHER_TEACHER_COURSE_OFFERING_ID',
    otherTeacherAnswerScriptId: 'E2E_OTHER_TEACHER_ANSWER_SCRIPT_ID',
    otherCreatorExamId: 'E2E_OTHER_CREATOR_EXAM_ID',
    unassignedAttemptId: 'E2E_UNASSIGNED_ATTEMPT_ID',
    outOfScopeProgramId: 'E2E_OUT_OF_SCOPE_PROGRAM_ID',
    ofExamId: 'E2E_OF_EXAM_ID', ofSessionId: 'E2E_OF_SESSION_ID', ofAttemptId: 'E2E_OF_ATTEMPT_ID',
    finalizedDerivativeScriptId: 'E2E_FINALIZED_DERIVATIVE_SCRIPT_ID',
    ofQuestionPaperId: 'E2E_OF_QUESTION_PAPER_ID', ofQuestionId: 'E2E_OF_QUESTION_ID',
    forExamId: 'E2E_FOR_EXAM_ID', forAttemptId: 'E2E_FOR_ATTEMPT_ID',
    forQuestionPaperId: 'E2E_FOR_QUESTION_PAPER_ID',
    forQuestionId: 'E2E_FOR_QUESTION_ID', evaluatorAssignmentId: 'E2E_EVALUATOR_ASSIGNMENT_ID',
    courseOfferingId: 'E2E_COURSE_OFFERING_ID',
    universityCourseOfferingId: 'E2E_UNIVERSITY_COURSE_OFFERING_ID',
    tenantBExamId: 'E2E_TENANT_B_EXAM_ID',
    tenantBSessionId: 'E2E_TENANT_B_SESSION_ID',
    tenantBAttemptId: 'E2E_TENANT_B_ATTEMPT_ID',
  };
  for (const [key, envName] of Object.entries(idMap)) process.env[envName] = seed.ids[key];
};

export default async function globalSetup() {
  if (process.env.PHASE5_E2E_MANAGED !== 'true') return undefined;

  const replicaSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const databaseName = `xamigo_phase5_e2e_${process.pid}`;
  const testMongoUri = replicaSet.getUri(databaseName);
  const sharedEnvironment = {
    ...process.env,
    NODE_ENV: 'test',
    XAMIGO_E2E_DISPOSABLE: 'true',
    TEST_MONGODB_URI: testMongoUri,
    JWT_SECRET: 'phase5-e2e-jwt-secret-not-for-production',
    JWT_REFRESH_SECRET: 'phase5-e2e-refresh-secret-not-for-production',
    SUPER_ADMIN_PASSWORD: 'Phase5!Safe2026',
    // Explicitly blank every external-provider credential category. The
    // managed suite must not inherit a developer or runner's live values.
    MONGODB_URI: '',
    OPENAI_API_KEY: '',
    GEMINI_API_KEY: '',
    S3_BUCKET: '', S3_REGION: '', S3_ACCESS_KEY_ID: '', S3_SECRET_ACCESS_KEY: '', S3_ENDPOINT: '',
    REDIS_URL: '',
    EMAIL: '', APP_PASSWORD: '', RESEND_API_KEY: '', RESEND_SMTP_USER: '', RESEND_SMTP_HOST: '',
    SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', SMTP_FROM: '',
    MONGODB_CONNECT_RETRIES: '1',
  };

  let backend;
  let frontend;
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ['scripts/e2e/seedPhase5Demo.js'],
      { cwd: backendRoot, env: sharedEnvironment, maxBuffer: 10 * 1024 * 1024 },
    );
    const seedLine = stdout.split(/\r?\n/).find((line) => line.startsWith('PHASE5_SEED_JSON='));
    if (!seedLine) throw new Error(`Seed script did not return its fixture manifest.\n${stdout}`);
    const seed = JSON.parse(seedLine.slice('PHASE5_SEED_JSON='.length));
    applySeedEnvironment(seed);

    backend = spawnService(process.execPath, ['server.js'], {
      cwd: backendRoot,
      env: { ...sharedEnvironment, PORT: String(backendPort), HOST: '127.0.0.1', CORS_ORIGIN: frontendUrl },
    });
    await waitForUrl(`http://127.0.0.1:${backendPort}/health`, backend, 'Phase 5 backend');

    const frontendPort = new URL(frontendUrl).port || '5185';
    frontend = spawnService('npm', ['run', 'dev', '--', '--host', '127.0.0.1', '--port', frontendPort, '--strictPort'], {
      cwd: frontendRoot,
      env: { ...process.env, VITE_API_BASE: '/api', VITE_PROXY_TARGET: `http://127.0.0.1:${backendPort}` },
    });
    await waitForUrl(frontendUrl, frontend, 'Phase 5 frontend');
  } catch (error) {
    await stopChild(frontend);
    await stopChild(backend);
    await replicaSet.stop();
    throw error;
  }

  return async () => {
    await stopChild(frontend);
    await stopChild(backend);
    await replicaSet.stop();
  };
}

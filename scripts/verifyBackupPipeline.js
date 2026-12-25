import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { connect } from '../utils/db.js';
import BackupRecord from '../models/BackupRecord.js';
import BackupSchedule from '../models/BackupSchedule.js';
import BackupStorageConfiguration from '../models/BackupStorageConfiguration.js';
import Tenant from '../models/Tenant.js';
import User from '../models/User.js';
import { refreshBackupConfiguration, getBackupConfiguration } from '../services/backup/backupConfiguration.js';
import { requestBackup } from '../services/backup/backupOrchestratorService.js';
import { evaluateBackupReadiness } from '../services/backup/backupWorkerService.js';
import { closeBackupQueues } from '../services/backup/backupQueueService.js';
import { headBackupObject } from '../services/backup/s3StorageProvider.js';
import { preflightRestoreBackup } from '../services/backup/restoreWorkerService.js';
import { assertSafetyBackupReady } from '../services/backup/backupExportService.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const redact = (value) => {
  let text = String(value || '');
  for (const name of ['S3_SECRET_ACCESS_KEY', 'S3_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID']) {
    const secret = process.env[name];
    if (secret) text = text.replaceAll(secret, '[redacted]');
  }
  return text;
};
const waitFor = async (label, predicate, timeoutMs) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(5000);
  }
  throw new Error(`${label} timed out`);
};
const startWorker = () => {
  const child = spawn('npm', ['run', 'backup:worker'], { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => process.stdout.write(`[worker] ${redact(chunk)}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[worker] ${redact(chunk)}`));
  return child;
};
const stopWorker = async (child) => {
  if (!child || child.killed) return;
  child.kill('SIGTERM');
  await waitFor('worker exit', () => child.exitCode !== null, 15000).catch(() => child.kill('SIGKILL'));
};
const summarize = async (record) => {
  let contentLength = 0;
  let headError = '';
  if (record.s3ObjectKey) {
    try {
      const head = await headBackupObject({ key: record.s3ObjectKey });
      contentLength = Number(head.ContentLength || 0);
    } catch (error) {
      headError = error.name || 'HEAD_FAILED';
    }
  }
  const workspace = path.join(os.tmpdir(), `xamigo-${record.uniqueId}-`);
  const tempLeft = await fs.readdir(os.tmpdir()).then((entries) => entries.some((entry) => entry.startsWith(`xamigo-${record.uniqueId}-`))).catch(() => false);
  return { status: record.status, verificationStatus: record.verificationStatus, key: record.s3ObjectKey, checksum: record.checksum, contentLength, headError, tempLeft, failureCode: record.failureCode || '' };
};

const report = {};
let worker;
try {
  await connect();
  await refreshBackupConfiguration();
  const before = await evaluateBackupReadiness();
  report.workerBeforeStart = before.checks.worker.ready;
  worker = startWorker();
  const ready = await waitFor('worker heartbeat', async () => {
    const result = await evaluateBackupReadiness();
    return result.checks.worker.ready ? result : null;
  }, 40000);
  report.readiness = {
    s3: ready.checks.s3.ready,
    s3Detail: ready.checks.s3.detail,
    redis: ready.checks.redis.ready,
    worker: ready.checks.worker.ready,
    encryption: ready.checks.encryption.ready,
    encryptionMode: ready.checks.encryption.mode,
    scheduler: ready.checks.scheduler.state,
  };
  const actor = await User.findOne({ role: 'SUPER_ADMIN' }).select('_id role tenantId');
  const tenant = await Tenant.findOne({ code: { $exists: true, $ne: '' } }).select('_id code').sort({ createdAt: 1 });
  if (!actor || !tenant?.code) throw new Error('A super admin and a tenant code are required.');
  const full = await requestBackup({ actor, request: { backupType: 'FULL_PLATFORM', scopeType: 'PLATFORM', name: 'Live full backup verification', verificationLevel: 'STANDARD' }, context: { idempotencyKey: `live-full-${Date.now()}` } });
  const tenantBackup = await requestBackup({ actor, request: { backupType: 'TENANT', scopeType: 'TENANT', tenantId: tenant._id, name: 'Live tenant backup verification', verificationLevel: 'STANDARD' }, context: { idempotencyKey: `live-tenant-${Date.now()}` } });
  const finished = async (id) => {
    const record = await BackupRecord.findById(id);
    if (!record || (record.status !== 'COMPLETED' && record.status !== 'FAILED')) {
      if (record) console.log(`progress ${record.status} ${record.metadata?.progress || 0}`);
      return null;
    }
    return record;
  };
  report.full = await summarize(await waitFor('full backup', () => finished(full.backup._id), 25 * 60 * 1000));
  report.tenant = await summarize(await waitFor('tenant backup', () => finished(tenantBackup.backup._id), 25 * 60 * 1000));
  const tenantRecord = await BackupRecord.findById(tenantBackup.backup._id);
  report.preflight = await preflightRestoreBackup({ backup: tenantRecord, targetTenantId: tenant._id });
  let wrongTenant = 'blocked';
  try {
    await preflightRestoreBackup({ backup: tenantRecord, targetTenantId: new mongoose.Types.ObjectId() });
    wrongTenant = 'allowed';
  } catch (error) {
    wrongTenant = error.code || 'blocked';
  }
  report.wrongTenant = wrongTenant;
  const safetyRequest = await requestBackup({ actor, request: { backupType: 'TENANT', scopeType: 'TENANT', tenantId: tenant._id, triggerType: 'PRE_RESTORE', name: 'Pre-restore safety backup verification', verificationLevel: 'STANDARD', includeCollections: ['tenants'] }, context: { idempotencyKey: `live-safety-${Date.now()}` } });
  const safety = await waitFor('safety backup', () => finished(safetyRequest.backup._id), 10 * 60 * 1000);
  report.safety = await summarize(safety);
  assertSafetyBackupReady(safety);
  const schedule = await BackupSchedule.create({ name: 'Development schedule proof', scopeType: 'TENANT', tenantId: tenant._id, backupType: 'TENANT', frequency: 'CUSTOM', cronExpression: '* * * * *', timezone: 'Asia/Kolkata', enabled: true, verificationLevel: 'STANDARD', includeCollections: ['tenants'], retentionPolicy: { mode: 'DAYS', days: 7 }, createdBy: actor._id, updatedBy: actor._id });
  const scheduled = await waitFor('scheduled backup', async () => BackupRecord.findOne({ scheduleId: schedule._id, status: { $in: ['COMPLETED', 'FAILED'] } }), 4 * 60 * 1000);
  report.scheduled = await summarize(scheduled);
  report.scheduledTrigger = scheduled.triggerType;
  await schedule.updateOne({ $set: { name: 'Daily platform backup', scopeType: 'PLATFORM', tenantId: null, backupType: 'FULL_PLATFORM', frequency: 'DAILY', cronExpression: '0 2 * * *', timezone: 'Asia/Kolkata', includeCollections: [], enabled: true } });
  await sleep(65000);
  await stopWorker(worker);
  worker = startWorker();
  await waitFor('worker restart', async () => (await evaluateBackupReadiness()).checks.worker.ready, 40000);
  const persisted = await BackupSchedule.findById(schedule._id).lean();
  report.scheduleAfterRestart = { cronExpression: persisted.cronExpression, timezone: persisted.timezone, enabled: persisted.enabled, frequency: persisted.frequency, backupType: persisted.backupType };
  await BackupStorageConfiguration.findOneAndUpdate({ environment: 'default' }, { $set: { environment: 'default', enabled: true, provider: 's3', bucket: 'xamigo-missing-bucket-probe-000', region: getBackupConfiguration().region, encryptionMode: 'SSE-S3', applicationEncryptionEnabled: false } }, { upsert: true });
  const failedRequest = await requestBackup({ actor, request: { backupType: 'TENANT', scopeType: 'TENANT', tenantId: tenant._id, name: 'Failed upload verification', verificationLevel: 'STANDARD', includeCollections: ['tenants'] }, context: { idempotencyKey: `live-fail-${Date.now()}` } });
  const failed = await waitFor('failed upload', () => finished(failedRequest.backup._id), 10 * 60 * 1000);
  report.failedUpload = { status: failed.status, key: failed.s3ObjectKey || '', failureCode: failed.failureCode || '' };
  await BackupStorageConfiguration.deleteOne({ environment: 'default' });
  await refreshBackupConfiguration();
  report.s3AfterCleanup = (await evaluateBackupReadiness()).checks.s3.ready;
  console.log(`RESULT ${JSON.stringify(report)}`);
  const ok = report.full.status === 'COMPLETED' && report.full.contentLength > 0 && report.tenant.status === 'COMPLETED' && report.tenant.key.includes('/xamigo-tenant-') && report.scheduled.status === 'COMPLETED' && report.scheduled.contentLength > 0 && report.failedUpload.status === 'FAILED' && report.preflight.manifestValid && report.wrongTenant === 'TENANT_RESTORE_BLOCKED' && report.scheduleAfterRestart.cronExpression === '0 2 * * *';
  process.exitCode = ok ? 0 : 1;
} catch (error) {
  console.error(`RESULT_ERROR ${redact(error.stack || error.message)}`);
  process.exitCode = 1;
} finally {
  await stopWorker(worker);
  await closeBackupQueues().catch(() => {});
  await mongoose.disconnect().catch(() => {});
}

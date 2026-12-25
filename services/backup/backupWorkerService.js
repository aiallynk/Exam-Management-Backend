import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import IORedis from 'ioredis';
import { Worker, UnrecoverableError } from 'bullmq';
import BackupRecord from '../../models/BackupRecord.js';
import BackupSchedule from '../../models/BackupSchedule.js';
import { exportBackupPackage } from './backupExportService.js';
import { encryptBackupPayload } from './backupEncryptionService.js';
import { uploadBackupObject, checkStorageHealth, headBackupObject, assertUploadedObject } from './s3StorageProvider.js';
import { verifyBackupObject } from './backupVerificationService.js';
import { runBackupRetention } from './backupRetentionService.js';
import { getBackupConfiguration, refreshBackupConfiguration, encryptionRequiresKms, BACKUP_WORKER_COMMAND } from './backupConfiguration.js';
import { getQueueConnection, QUEUES } from './backupQueueService.js';
import { logAuditEvent } from '../../utils/auditLogger.js';
import Tenant from '../../models/Tenant.js';
import { buildBackupObjectKey, manifestKeyFor, sanitizeTenantSlug } from './backupObjectKey.js';

const workerConnection = () => getQueueConnection();
const BACKUP_WORKER_HEARTBEAT_KEY = 'xamigo:backup-worker:heartbeat';
const updateProgress = async (backup, percent, message) => { await BackupRecord.updateOne({ _id: backup._id }, { $set: { 'metadata.progress': Math.min(100, Math.max(0, percent)), 'metadata.progressMessage': message, 'metadata.progressUpdatedAt': new Date() } }); };
const withLock = async (key, callback) => { const config = getBackupConfiguration(); const redis = new IORedis(config.redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false }); const value = randomUUID(); const acquired = await redis.set(key, value, 'PX', 60 * 60 * 1000, 'NX'); if (!acquired) { await redis.quit(); throw Object.assign(new Error('A backup or restore is already running for this scope.'), { code: 'SCOPE_LOCKED' }); } try { return await callback(); } finally { await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, key, value).catch(() => {}); await redis.quit(); } };

export const executeBackupRecord = async (backupId, job = null) => {
  await refreshBackupConfiguration();
  const backup = await BackupRecord.findById(backupId); if (!backup) throw new Error('Backup record not found.'); if (backup.status === 'COMPLETED') return backup; if (backup.status === 'CANCELLED' || backup.status === 'DELETED') throw new Error(`Backup is ${backup.status.toLowerCase()}.`);
  const lock = backup.scopeType === 'PLATFORM' ? 'backup:platform' : `backup:tenant:${backup.tenantId}`;
  try { return await withLock(lock, async () => {
    let packageInfo; try {
      await backup.updateOne({ $set: { status: 'PREPARING', startedAt: backup.startedAt || new Date(), failureCode: '', failureMessage: '' } }); await updateProgress(backup, 5, 'Preparing export'); if (job) await job.updateProgress(5);
      await backup.updateOne({ $set: { status: 'EXPORTING' } }); packageInfo = await exportBackupPackage({ backup, onProgress: async (percent, message) => { await updateProgress(backup, percent, message); if (job) await job.updateProgress(percent); } });
      await backup.updateOne({ $set: { status: 'ENCRYPTING' } }); await updateProgress(backup, 75, 'Encrypting backup'); const compressed = await fs.readFile(packageInfo.archivePath); const encryptedInfo = await encryptBackupPayload(compressed, backup.uniqueId); const checksum = createHash('sha256').update(encryptedInfo.encrypted).digest('hex');
      const tenant = backup.tenantId ? await Tenant.findById(backup.tenantId).select('code name').lean() : null;
      const tenantSlug = sanitizeTenantSlug(tenant?.code);
      const objectKey = buildBackupObjectKey({ backup, tenantSlug, now: new Date() }); const manifestKey = manifestKeyFor(objectKey); await backup.updateOne({ $set: { status: 'UPLOADING', 'metadata.tenantSlug': tenantSlug || null } }); await updateProgress(backup, 82, 'Uploading encrypted backup'); const upload = await uploadBackupObject({ key: objectKey, body: encryptedInfo.encrypted, storageClass: backup.s3StorageClass, metadata: { backupid: backup.uniqueId, checksum, encryption: encryptedInfo.metadata.encryptionMode || 'SSE-S3' } }); await uploadBackupObject({ key: manifestKey, body: JSON.stringify({ ...packageInfo.manifest, encryptionAlgorithm: encryptedInfo.metadata.encryptionMode, tenantSlug: tenantSlug || null, s3Key: objectKey, checksum }), contentType: 'application/json', storageClass: backup.s3StorageClass, metadata: { backupid: backup.uniqueId } }); const stored = await headBackupObject({ key: objectKey }); assertUploadedObject(stored);
      await backup.updateOne({ $set: { status: 'VERIFYING', s3Provider: 's3', s3Bucket: upload.bucket, s3Region: getBackupConfiguration().region, s3ObjectKey: objectKey, s3VersionId: upload.versionId, s3ETag: upload.eTag, checksum, compressedSizeBytes: encryptedInfo.encrypted.length, uncompressedSizeBytes: packageInfo.uncompressedSizeBytes, collectionsIncluded: packageInfo.manifest.collections, collectionsExcluded: packageInfo.manifest.excludedCollections, recordCounts: packageInfo.recordCounts, totalRecords: Object.values(packageInfo.recordCounts).reduce((total, count) => total + count, 0), ...encryptedInfo.metadata, 'metadata.manifestObjectKey': manifestKey } });
      const refreshed = await BackupRecord.findById(backup._id); const verification = await verifyBackupObject({ backup: refreshed, level: backup.verificationLevel }); await backup.updateOne({ $set: { status: 'COMPLETED', verificationStatus: 'PASSED', completedAt: new Date(), verifiedAt: new Date(), 'metadata.verification': verification, 'metadata.progress': 100, 'metadata.progressMessage': 'Backup complete' } }); if (job) await job.updateProgress(100);
      const completed = await BackupRecord.findById(backup._id); logAuditEvent('BACKUP_COMPLETED', { userId: backup.initiatedBy, userRole: backup.initiatedByRole, tenantId: backup.tenantId, resourceType: 'BackupRecord', resourceId: backup._id, backupId: backup.uniqueId, jobId: backup.jobId, result: 'COMPLETED', recordCounts: packageInfo.recordCounts }); return completed;
    } catch (error) { await BackupRecord.updateOne({ _id: backup._id }, { $set: { status: 'FAILED', verificationStatus: 'FAILED', failureCode: error.code || 'BACKUP_EXECUTION_FAILED', failureMessage: String(error.message || error).slice(0, 1000), failureDetails: { name: error.name } } }); logAuditEvent('BACKUP_FAILED', { userId: backup.initiatedBy, userRole: backup.initiatedByRole, tenantId: backup.tenantId, resourceType: 'BackupRecord', resourceId: backup._id, backupId: backup.uniqueId, jobId: backup.jobId, result: 'FAILED', failureReason: String(error.message || error).slice(0, 1000) }); const permanent = ['S3_BUCKET_NOT_FOUND', 'S3_CREDENTIALS_INVALID', 'S3_ACCESS_DENIED', 'BACKUP_OBJECT_EMPTY', 'BACKUP_OBJECT_MISSING', 'BACKUP_KMS_CONFIGURATION_INVALID']; if (permanent.includes(error.code)) throw new UnrecoverableError(error.message); throw error; } finally { if (packageInfo?.workspace) await fs.rm(packageInfo.workspace, { recursive: true, force: true }); }
  }); } catch (error) { if (error.code === 'SCOPE_LOCKED') await BackupRecord.updateOne({ _id: backup._id, status: { $in: ['QUEUED', 'PREPARING'] } }, { $set: { status: 'FAILED', failureCode: 'SCOPE_LOCKED', failureMessage: error.message } }); throw error; }
};
const runVerification = async (backupId) => { const backup = await BackupRecord.findById(backupId); if (!backup) throw new Error('Backup record not found.'); await backup.updateOne({ $set: { status: 'VERIFYING', verificationStatus: 'PENDING' } }); try { const verification = await verifyBackupObject({ backup, level: backup.verificationLevel }); await backup.updateOne({ $set: { status: 'COMPLETED', verificationStatus: 'PASSED', verifiedAt: new Date(), 'metadata.verification': verification } }); } catch (error) { await backup.updateOne({ $set: { status: 'FAILED', verificationStatus: 'FAILED', failureCode: 'VERIFICATION_FAILED', failureMessage: String(error.message || error).slice(0, 1000) } }); throw error; } };

const redisClient = () => {
  const config = getBackupConfiguration();
  if (!config.redisUrl) return null;
  return new IORedis(config.redisUrl, { maxRetriesPerRequest: 1, enableReadyCheck: false, connectTimeout: 2000, retryStrategy: () => null });
};

export const touchBackupWorkerHeartbeat = async () => {
  const redis = redisClient();
  if (!redis) return;
  try { await redis.set(BACKUP_WORKER_HEARTBEAT_KEY, new Date().toISOString(), 'EX', 60); } finally { await redis.quit().catch(() => {}); }
};

const workerOfflineDetail = `Backup worker heartbeat is missing. In development run \`${BACKUP_WORKER_COMMAND}\` from Exam-Management-Backend.`;

export const evaluateBackupReadiness = async () => {
  const config = getBackupConfiguration();
  const checks = {
    s3: { ready: false, configurationReady: false, connectivityReady: false, detail: 'S3 bucket or region is not configured. Set S3_BUCKET and S3_REGION, or save them in Backup Storage Settings.' },
    redis: { ready: false, detail: 'REDIS_URL is not set.' },
    worker: { ready: false, detail: workerOfflineDetail },
    encryption: { ready: false, required: encryptionRequiresKms(config.encryptionMode), mode: config.encryptionMode, detail: 'Encryption mode has not been resolved.' },
    scheduler: { ready: false, state: 'disabled', detail: 'Scheduler is disabled until backup storage is enabled.' },
  };
  if (config.credentialSource === 'incomplete') {
    checks.s3 = { ready: false, configurationReady: false, connectivityReady: false, detail: 'S3 credentials are incomplete. Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.' };
  } else if (!config.enabled) {
    checks.s3 = { ready: false, configurationReady: false, connectivityReady: false, detail: 'Backup storage is disabled.' };
  } else if (config.bucket && config.region) {
    try {
      const health = await checkStorageHealth();
      checks.s3 = { ready: true, configurationReady: true, connectivityReady: true, detail: 'S3 configuration and connectivity are ready.', bucket: health.bucket, region: health.region, encryptionMode: config.encryptionMode };
    } catch (error) {
      checks.s3 = { ready: false, configurationReady: true, connectivityReady: false, detail: error.message || 'S3 connectivity check failed.', code: error.code || 'S3_CONNECTIVITY_FAILED' };
    }
  }
  if (encryptionRequiresKms(config.encryptionMode)) {
    checks.encryption = { ready: Boolean(config.kmsKeyId), required: true, mode: config.encryptionMode, detail: config.kmsKeyId ? `${config.encryptionMode} key is configured.` : `KMS key is required for ${config.encryptionMode}.` };
  } else {
    checks.encryption = { ready: true, required: false, mode: config.encryptionMode, detail: `${config.encryptionMode} does not require a KMS key.` };
  }
  const redis = redisClient();
  if (redis) {
    try {
      const pong = await redis.ping();
      checks.redis = { ready: pong === 'PONG', detail: pong === 'PONG' ? 'Redis responded.' : 'Redis did not respond.' };
      const beat = await redis.get(BACKUP_WORKER_HEARTBEAT_KEY);
      if (!beat) checks.worker = { ready: false, detail: workerOfflineDetail };
      else {
        const ageMs = Date.now() - new Date(beat).getTime();
        checks.worker = { ready: ageMs < 45000, detail: ageMs < 45000 ? 'Backup worker heartbeat is current.' : 'Backup worker heartbeat is stale.', lastSeenAt: beat };
      }
    } catch {
      checks.redis = { ready: false, detail: 'Redis connection failed.' };
      checks.worker = { ready: false, detail: 'Worker heartbeat could not be read because Redis is unavailable.' };
    } finally { await redis.quit().catch(() => {}); }
  }
  if (!config.enabled) {
    checks.scheduler = { ready: false, state: 'disabled', detail: 'Scheduler is disabled until backup storage is enabled.' };
  } else if (!checks.worker.ready) {
    checks.scheduler = { ready: false, state: 'offline', detail: `Scheduler runs inside the backup worker. ${workerOfflineDetail}` };
  } else {
    const enabledSchedules = await BackupSchedule.countDocuments({ enabled: true }).catch(() => 0);
    checks.scheduler = { ready: true, state: 'ready', detail: enabledSchedules ? `${enabledSchedules} enabled schedule(s) are loaded by the worker.` : 'Worker scheduler is running. No enabled schedule is saved yet.', enabledSchedules };
  }
  const manualBackupReady = checks.s3.ready && checks.redis.ready && checks.worker.ready && checks.encryption.ready;
  return { ready: manualBackupReady, manualBackupReady, checks, workerCommand: BACKUP_WORKER_COMMAND };
};

export const createBackupWorkers = () => { const config = getBackupConfiguration(); const options = (concurrency) => ({ connection: workerConnection().duplicate(), prefix: config.queuePrefix, concurrency, lockDuration: 120000 }); const make = (queue, concurrency) => new Worker(queue, async (job) => executeBackupRecord(job.data.backupId, job), options(concurrency)); const concurrency = Math.max(1, Number.parseInt(process.env.BACKUP_WORKER_CONCURRENCY, 10) || 1); return [make(QUEUES.PLATFORM, 1), make(QUEUES.TENANT, concurrency), make(QUEUES.INCREMENTAL, concurrency), new Worker(QUEUES.VERIFY, (job) => runVerification(job.data.backupId), options(1)), new Worker(QUEUES.RETENTION, () => runBackupRetention(), options(1))]; };

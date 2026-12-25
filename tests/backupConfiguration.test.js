import assert from 'node:assert/strict';
import test from 'node:test';
import IORedis from 'ioredis';
import {
  assertBackupConfiguration,
  encryptionRequiresKms,
  getBackupConfiguration,
  publicBackupConfiguration,
  resolveEncryptionMode,
  useBackupConfigurationForTests,
} from '../services/backup/backupConfiguration.js';
import { assertUploadedObject, describeStorageError, probeStorage } from '../services/backup/s3StorageProvider.js';
import { assertSafetyBackupReady } from '../services/backup/backupExportService.js';
import { claimScheduleSlot, scheduleTimezone } from '../services/backup/backupScheduleService.js';
import { evaluateBackupReadiness } from '../services/backup/backupWorkerService.js';

test('SSE-S3 is the mode when no KMS selection was saved', () => {
  assert.equal(resolveEncryptionMode({}), 'SSE-S3');
  assert.equal(resolveEncryptionMode({ applicationEncryptionEnabled: true, kmsKeyId: '' }), 'SSE-S3');
  assert.equal(encryptionRequiresKms('SSE-S3'), false);
});

test('SSE-KMS and application encryption keep the KMS requirement', () => {
  assert.equal(resolveEncryptionMode({ encryptionMode: 'SSE-KMS' }), 'SSE-KMS');
  assert.equal(resolveEncryptionMode({ encryptionMode: 'APPLICATION' }), 'APPLICATION');
  assert.equal(resolveEncryptionMode({ applicationEncryptionEnabled: true, kmsKeyId: 'key-1' }), 'APPLICATION');
  assert.equal(encryptionRequiresKms('SSE-KMS'), true);
  assert.equal(encryptionRequiresKms('APPLICATION'), true);
  const base = { ...getBackupConfiguration(), enabled: true, bucket: 'bucket', redisUrl: 'redis://127.0.0.1:6379', provider: 's3', credentialSource: 'environment' };
  const restoreKms = useBackupConfigurationForTests({ ...base, encryptionMode: 'SSE-KMS', kmsKeyId: '' });
  assert.throws(() => assertBackupConfiguration(), /KMS key ID is required for SSE-KMS/);
  restoreKms();
  const restoreApplication = useBackupConfigurationForTests({ ...base, encryptionMode: 'APPLICATION', kmsKeyId: '' });
  assert.throws(() => assertBackupConfiguration(), /KMS key ID is required for APPLICATION/);
  restoreApplication();
  const restoreSse = useBackupConfigurationForTests({ ...base, encryptionMode: 'SSE-S3', kmsKeyId: '' });
  assert.equal(assertBackupConfiguration().encryptionMode, 'SSE-S3');
  restoreSse();
});

test('public backup settings omit credentials', () => {
  const published = publicBackupConfiguration();
  assert.equal(Object.hasOwn(published, 'accessKeyId'), false);
  assert.equal(Object.hasOwn(published, 'secretAccessKey'), false);
  const serialized = JSON.stringify(published);
  for (const name of ['S3_SECRET_ACCESS_KEY', 'S3_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID']) {
    const value = process.env[name];
    if (value && serialized.includes(value)) throw new Error(`Public backup configuration exposed ${name}.`);
  }
  assert.equal(published.encryptionMode, 'SSE-S3');
  assert.equal(published.credentialsConfigured, true);
});

test('storage errors name the failing dependency', () => {
  assert.equal(describeStorageError({ name: 'NoSuchBucket' }).code, 'S3_BUCKET_NOT_FOUND');
  assert.equal(describeStorageError({ name: 'NotFound', $metadata: { httpStatusCode: 404 } }).code, 'S3_BUCKET_NOT_FOUND');
  assert.equal(describeStorageError({ name: 'Unknown', $metadata: { httpStatusCode: 403 } }).code, 'S3_CREDENTIALS_INVALID');
  assert.equal(describeStorageError({ name: 'InvalidAccessKeyId' }).code, 'S3_CREDENTIALS_INVALID');
  assert.equal(describeStorageError({ name: 'SignatureDoesNotMatch' }).detail, 'S3 credentials were rejected.');
  assert.equal(describeStorageError({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }).code, 'S3_ACCESS_DENIED');
});

test('an empty or missing upload cannot be treated as stored', () => {
  assert.throws(() => assertUploadedObject(null), /missing/);
  assert.throws(() => assertUploadedObject({ ContentLength: 0 }), /empty/);
  assert.equal(assertUploadedObject({ ContentLength: 12 }).ContentLength, 12);
});

test('pre-restore safety backup must already be completed in storage', () => {
  assert.throws(() => assertSafetyBackupReady({ status: 'FAILED', s3ObjectKey: '' }), /safety backup/i);
  assert.equal(assertSafetyBackupReady({ status: 'COMPLETED', s3ObjectKey: 'backups/pre-restore/xamigo-full.enc' }).status, 'COMPLETED');
});

test('scheduled jobs use the saved timezone and a redis lock', async () => {
  assert.equal(scheduleTimezone({ timezone: 'Asia/Kolkata' }), 'Asia/Kolkata');
  assert.equal(scheduleTimezone({}), 'Asia/Kolkata');
  const redis = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000, retryStrategy: () => null });
  const scheduleId = `test-slot-${Date.now()}`;
  const minute = '2026-09-24T10:30';
  try {
    assert.equal(await claimScheduleSlot(redis, scheduleId, minute), true);
    assert.equal(await claimScheduleSlot(redis, scheduleId, minute), false);
  } finally {
    await redis.del(`backup:schedule:${scheduleId}:${minute}`);
    await redis.quit();
  }
});

test('valid S3 configuration is ready and a wrong bucket or bad credentials fail explicitly', async () => {
  const config = getBackupConfiguration();
  assert.equal(config.enabled, true);
  assert.equal(config.configurationSource, 'environment');
  const health = await probeStorage(config);
  assert.equal(health.healthy, true);
  await assert.rejects(probeStorage({ ...config, bucket: 'xamigo-missing-bucket-probe-000' }), (error) => error.code === 'S3_BUCKET_NOT_FOUND');
  await assert.rejects(probeStorage({ ...config, accessKeyId: 'AKIAINVALID000000000', secretAccessKey: 'not-a-real-secret-value' }), (error) => error.code === 'S3_CREDENTIALS_INVALID' || error.code === 'S3_ACCESS_DENIED');
});

test('worker heartbeat and redis failures are reported separately', async () => {
  const redis = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000, retryStrategy: () => null });
  redis.on('error', () => {});
  await redis.del('xamigo:backup-worker:heartbeat');
  const stopped = await evaluateBackupReadiness();
  assert.equal(stopped.checks.worker.ready, false);
  assert.match(stopped.checks.worker.detail, /npm run backup:worker/);
  assert.equal(stopped.checks.s3.ready, true);
  assert.equal(stopped.checks.encryption.ready, true);
  assert.equal(stopped.checks.redis.ready, true);
  await redis.set('xamigo:backup-worker:heartbeat', new Date().toISOString(), 'EX', 30);
  const started = await evaluateBackupReadiness();
  assert.equal(started.checks.worker.ready, true);
  await redis.del('xamigo:backup-worker:heartbeat');
  await redis.quit();
  const restore = useBackupConfigurationForTests({ ...getBackupConfiguration(), redisUrl: 'redis://127.0.0.1:6399' });
  const noisy = process.stderr.write;
  process.stderr.write = (chunk, ...args) => String(chunk).includes('ECONNREFUSED 127.0.0.1:6399') ? true : noisy.call(process.stderr, chunk, ...args);
  try {
    const offline = await evaluateBackupReadiness();
    assert.equal(offline.checks.redis.ready, false);
    assert.match(offline.checks.redis.detail, /failed|not set|did not respond/i);
    assert.equal(offline.checks.worker.ready, false);
  } finally {
    process.stderr.write = noisy;
    restore();
  }
});

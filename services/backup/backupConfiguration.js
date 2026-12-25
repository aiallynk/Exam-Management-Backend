import '../../config/env.js';
import BackupStorageConfiguration from '../../models/BackupStorageConfiguration.js';

const integer = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const text = (value) => String(value || '').trim();

export const BACKUP_WORKER_COMMAND = 'npm run backup:worker';

export const readBackupEnvironment = () => ({
  bucket: text(process.env.S3_BUCKET),
  region: text(process.env.S3_REGION || process.env.AWS_REGION),
  endpoint: text(process.env.S3_ENDPOINT),
  forcePathStyle: text(process.env.S3_FORCE_PATH_STYLE).toLowerCase() === 'true',
  accessKeyId: text(process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID),
  secretAccessKey: text(process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY),
  kmsKeyId: text(process.env.BACKUP_KMS_KEY_ID || process.env.S3_KMS_KEY_ID || process.env.AWS_KMS_KEY_ID),
  encryptionMode: text(process.env.BACKUP_ENCRYPTION_MODE),
  redisUrl: text(process.env.REDIS_URL),
});

export const environmentCredentialsReady = (env = readBackupEnvironment()) => Boolean(env.bucket && env.region && env.accessKeyId && env.secretAccessKey);

/**
 * SSE-S3 needs no KMS key. SSE-KMS and application envelope encryption do.
 * A stored applicationEncryptionEnabled flag without a key is the old default,
 * not an explicit KMS selection.
 */
export const resolveEncryptionMode = ({ encryptionMode, applicationEncryptionEnabled, kmsKeyId } = {}) => {
  const explicit = text(encryptionMode).toUpperCase().replaceAll('_', '-');
  if (explicit === 'SSE-S3' || explicit === 'SSES3' || explicit === 'AES256') return 'SSE-S3';
  if (explicit === 'SSE-KMS' || explicit === 'SSEKMS') return 'SSE-KMS';
  if (explicit === 'APPLICATION' || explicit === 'AES-256-GCM-KMS') return 'APPLICATION';
  if (applicationEncryptionEnabled === true && text(kmsKeyId)) return 'APPLICATION';
  if (text(kmsKeyId) && applicationEncryptionEnabled === false) return 'SSE-KMS';
  return 'SSE-S3';
};

export const encryptionRequiresKms = (mode) => mode === 'SSE-KMS' || mode === 'APPLICATION';

const baseDefaults = () => ({
  enabled: false,
  provider: 's3',
  bucket: '',
  region: 'ap-south-1',
  endpoint: '',
  forcePathStyle: false,
  defaultStorageClass: 'STANDARD',
  kmsKeyId: '',
  encryptionMode: 'SSE-S3',
  applicationEncryptionEnabled: false,
  signedUrlExpirySeconds: 300,
  objectPrefix: 'xamigo-backups',
  queuePrefix: 'xamigo',
  tenantSelfServiceRestoreEnabled: false,
  currency: 'INR',
  storageRatePerGbMonth: 2.1,
  environment: process.env.NODE_ENV || 'development',
  redisUrl: '',
  accessKeyId: '',
  secretAccessKey: '',
  credentialSource: 'missing',
});

export const normalizeBackupConfiguration = (record) => {
  const env = readBackupEnvironment();
  const defaults = baseDefaults();
  const recordBucket = text(record?.bucket);
  const explicitlyDisabled = Boolean(record && record.enabled === false && recordBucket);
  const enabled = !explicitlyDisabled && (record?.enabled === true || environmentCredentialsReady(env));
  const kmsKeyId = text(record?.kmsKeyId) || env.kmsKeyId;
  const encryptionMode = resolveEncryptionMode({
    encryptionMode: text(record?.encryptionMode) || env.encryptionMode,
    applicationEncryptionEnabled: record ? record.applicationEncryptionEnabled === true : false,
    kmsKeyId,
  });
  const credentialSource = env.accessKeyId && env.secretAccessKey ? 'environment' : 'default-chain';
  return {
    ...defaults,
    enabled,
    provider: text(record?.provider || defaults.provider).toLowerCase(),
    bucket: recordBucket || env.bucket,
    region: text(record?.region) || env.region || defaults.region,
    endpoint: text(record?.endpoint) || env.endpoint,
    forcePathStyle: record?.forcePathStyle === true || (!record?.endpoint && env.forcePathStyle),
    defaultStorageClass: text(record?.defaultStorageClass) || defaults.defaultStorageClass,
    kmsKeyId,
    encryptionMode,
    applicationEncryptionEnabled: encryptionMode === 'APPLICATION',
    signedUrlExpirySeconds: Math.min(integer(record?.signedUrlExpirySeconds, 300), 900),
    objectPrefix: text(record?.objectPrefix || defaults.objectPrefix).replace(/^\/+|\/+$/g, ''),
    queuePrefix: text(record?.queuePrefix) || defaults.queuePrefix,
    tenantSelfServiceRestoreEnabled: Boolean(record?.tenantSelfServiceRestoreEnabled),
    currency: text(record?.pricingConfiguration?.currency) || defaults.currency,
    storageRatePerGbMonth: Number(record?.pricingConfiguration?.standardPerGbMonth) || defaults.storageRatePerGbMonth,
    redisUrl: env.redisUrl,
    accessKeyId: env.accessKeyId,
    secretAccessKey: env.secretAccessKey,
    credentialSource: env.accessKeyId && env.secretAccessKey ? credentialSource : (env.accessKeyId || env.secretAccessKey ? 'incomplete' : 'default-chain'),
    configurationSource: recordBucket ? 'database' : (env.bucket ? 'environment' : 'missing'),
  };
};

export const publicBackupConfiguration = (configuration = getBackupConfiguration()) => ({
  enabled: configuration.enabled,
  provider: configuration.provider,
  bucket: configuration.bucket,
  region: configuration.region,
  endpoint: configuration.endpoint,
  forcePathStyle: configuration.forcePathStyle,
  defaultStorageClass: configuration.defaultStorageClass,
  kmsKeyId: configuration.kmsKeyId,
  encryptionMode: configuration.encryptionMode,
  applicationEncryptionEnabled: configuration.applicationEncryptionEnabled,
  signedUrlExpirySeconds: configuration.signedUrlExpirySeconds,
  objectPrefix: configuration.objectPrefix,
  queuePrefix: configuration.queuePrefix,
  tenantSelfServiceRestoreEnabled: configuration.tenantSelfServiceRestoreEnabled,
  credentialSource: configuration.credentialSource,
  credentialsConfigured: configuration.credentialSource === 'environment' || configuration.credentialSource === 'default-chain',
  configurationSource: configuration.configurationSource,
  pricingConfiguration: { currency: configuration.currency, standardPerGbMonth: configuration.storageRatePerGbMonth },
});

let cachedConfiguration = normalizeBackupConfiguration(null);

export const useBackupConfigurationForTests = (configuration) => {
  const previous = cachedConfiguration;
  cachedConfiguration = configuration;
  return () => { cachedConfiguration = previous; };
};

export const refreshBackupConfiguration = async () => {
  const record = await BackupStorageConfiguration.findOne({ environment: 'default' }).lean();
  cachedConfiguration = normalizeBackupConfiguration(record);
  return cachedConfiguration;
};

export const getBackupConfiguration = () => cachedConfiguration;

export const assertBackupConfiguration = ({ requireEnabled = true } = {}) => {
  const configuration = getBackupConfiguration();
  if (requireEnabled && !configuration.enabled) {
    throw Object.assign(new Error('Backup storage has not been enabled. Set S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY, or enable a bucket in Backup Storage Settings.'), { code: 'BACKUP_DISABLED' });
  }
  if (configuration.provider !== 's3') {
    throw Object.assign(new Error('Only S3-compatible storage is supported.'), { code: 'BACKUP_PROVIDER_INVALID' });
  }
  if (!configuration.bucket) {
    throw Object.assign(new Error('No S3 bucket is configured. Set S3_BUCKET or save a bucket in Backup Storage Settings.'), { code: 'BACKUP_CONFIGURATION_INVALID' });
  }
  if (!configuration.redisUrl) {
    throw Object.assign(new Error('REDIS_URL is not set. The backup worker and scheduler need the same Redis URL as the API.'), { code: 'BACKUP_CONFIGURATION_INVALID' });
  }
  if (configuration.credentialSource === 'incomplete') {
    throw Object.assign(new Error('S3 credentials are incomplete. Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.'), { code: 'BACKUP_CONFIGURATION_INVALID' });
  }
  if (encryptionRequiresKms(configuration.encryptionMode) && !configuration.kmsKeyId) {
    throw Object.assign(new Error(`A KMS key ID is required for ${configuration.encryptionMode} encryption.`), { code: 'BACKUP_KMS_CONFIGURATION_INVALID' });
  }
  return configuration;
};

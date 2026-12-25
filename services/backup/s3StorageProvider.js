import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getBackupConfiguration } from './backupConfiguration.js';

export const describeStorageError = (error) => {
  const name = String(error?.name || error?.Code || '');
  const status = Number(error?.$metadata?.httpStatusCode || 0);
  if (name === 'NoSuchBucket' || name === 'NotFound') return { code: 'S3_BUCKET_NOT_FOUND', detail: 'The configured S3 bucket does not exist.' };
  if (name === 'Unknown' && status === 403) return { code: 'S3_CREDENTIALS_INVALID', detail: 'S3 credentials were rejected.' };
  if (name === 'InvalidAccessKeyId' || name === 'SignatureDoesNotMatch' || name === 'InvalidClientTokenId' || name === 'UnrecognizedClientException') {
    return { code: 'S3_CREDENTIALS_INVALID', detail: 'S3 credentials were rejected.' };
  }
  if (name === 'CredentialsProviderError' || name === 'ExpiredToken') return { code: 'S3_CREDENTIALS_MISSING', detail: 'No usable S3 credentials are available to the backup service.' };
  if (name === 'PermanentRedirect' || name === 'AuthorizationHeaderMalformed') return { code: 'S3_REGION_MISMATCH', detail: 'The configured S3 region does not match the bucket.' };
  if (name === 'AccessDenied' || status === 403) return { code: 'S3_ACCESS_DENIED', detail: 'S3 access was denied for the configured bucket.' };
  return { code: 'S3_CONNECTIVITY_FAILED', detail: 'S3 connectivity check failed.' };
};

const buildClient = (config) => new S3Client({
  region: config.region,
  endpoint: config.endpoint || undefined,
  forcePathStyle: Boolean(config.forcePathStyle),
  credentials: config.accessKeyId && config.secretAccessKey
    ? { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey }
    : undefined,
});

const getClient = () => buildClient(getBackupConfiguration());

const objectEncryption = (config) => {
  if (config.encryptionMode === 'SSE-KMS') {
    return { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: config.kmsKeyId || undefined };
  }
  return { ServerSideEncryption: 'AES256' };
};

export const uploadBackupObject = async ({ key, body, contentType = 'application/octet-stream', storageClass, metadata = {} }) => {
  const config = getBackupConfiguration();
  let result;
  try {
    result = await getClient().send(new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    Body: body,
    ContentType: contentType,
    StorageClass: storageClass || config.defaultStorageClass,
    ...objectEncryption(config),
    Metadata: metadata,
    }));
  } catch (error) {
    const described = describeStorageError(error);
    throw Object.assign(new Error(described.detail), { code: described.code });
  }
  return { bucket: config.bucket, key, eTag: String(result.ETag || '').replaceAll('"', ''), versionId: result.VersionId || '' };
};

export const assertUploadedObject = (head) => {
  if (!head) throw Object.assign(new Error('Uploaded backup object is missing from storage.'), { code: 'BACKUP_OBJECT_MISSING' });
  if (Number(head.ContentLength || 0) <= 0) throw Object.assign(new Error('Uploaded backup object is empty.'), { code: 'BACKUP_OBJECT_EMPTY' });
  return head;
};

export const getBackupObject = ({ key }) => getClient().send(new GetObjectCommand({ Bucket: getBackupConfiguration().bucket, Key: key }));
export const headBackupObject = ({ key }) => getClient().send(new HeadObjectCommand({ Bucket: getBackupConfiguration().bucket, Key: key }));
export const deleteBackupObject = ({ key }) => getClient().send(new DeleteObjectCommand({ Bucket: getBackupConfiguration().bucket, Key: key }));
export const getBackupDownloadUrl = ({ key, filename }) => {
  const config = getBackupConfiguration();
  return getSignedUrl(getClient(), new GetObjectCommand({ Bucket: config.bucket, Key: key, ResponseContentDisposition: `attachment; filename="${String(filename || 'backup.enc').replace(/[^a-zA-Z0-9._-]/g, '_')}"` }), { expiresIn: config.signedUrlExpirySeconds });
};

export const probeStorage = async (config = getBackupConfiguration()) => {
  const client = buildClient(config);
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
    return { healthy: true, provider: 's3', bucket: config.bucket, region: config.region };
  } catch (error) {
    const described = describeStorageError(error);
    throw Object.assign(new Error(described.detail), { code: described.code, name: error?.name || 'Error' });
  }
};

export const checkStorageHealth = () => probeStorage(getBackupConfiguration());

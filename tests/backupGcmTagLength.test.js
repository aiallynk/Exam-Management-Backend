import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { KMSClient } from '@aws-sdk/client-kms';
import { decryptBackupPayload } from '../services/backup/backupEncryptionService.js';

test('backup decryption accepts a valid 16-byte GCM tag and rejects a shortened tag', async (t) => {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const plaintext = Buffer.from('existing backup format');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  t.mock.method(KMSClient.prototype, 'send', async () => ({ Plaintext: key }));

  const metadata = {
    encryptionMode: 'AES_256_GCM_KMS',
    encryptedDataKey: Buffer.from('wrapped-key').toString('base64'),
    encryptionIv: iv.toString('base64'),
    encryptionAuthTag: tag.toString('base64'),
  };

  assert.deepEqual(await decryptBackupPayload(encrypted, metadata, 'backup-1'), plaintext);
  await assert.rejects(
    decryptBackupPayload(encrypted, {
      ...metadata,
      encryptionAuthTag: tag.subarray(0, 12).toString('base64'),
    }, 'backup-1'),
    /authentication tag|Invalid auth tag/i
  );
});

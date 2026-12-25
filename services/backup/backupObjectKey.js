const UNSAFE = /[^a-z0-9_-]/g;

export const sanitizeTenantSlug = (value) => {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.startsWith('.')) return '';
  const cleaned = raw.replace(UNSAFE, '').replace(/^[-_]+|[-_]+$/g, '').slice(0, 64);
  if (!cleaned) return '';
  return cleaned;
};

export const backupTimestamp = (date = new Date()) => {
  const iso = (date instanceof Date ? date : new Date(date)).toISOString();
  return iso.replace(/:/g, '').replace(/\.\d{3}/, '');
};

/**
 * Permanent object keys. Full backups live under backups/.
 * Tenant backups live under backups/{slug}/ and nowhere else.
 * The payload remains the existing encrypted tar.gz (.enc), which restore already decrypts.
 */
export const buildBackupObjectKey = ({ backup, tenantSlug, now = new Date() } = {}) => {
  const stamp = backupTimestamp(now);
  const id = String(backup?.uniqueId || backup?._id || 'backup').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  const trigger = String(backup?.triggerType || '').toUpperCase();
  const pre = trigger === 'PRE_RESTORE' ? 'pre-restore-' : '';
  if (backup?.scopeType === 'PLATFORM' || backup?.backupType === 'FULL_PLATFORM') {
    const folder = trigger === 'PRE_RESTORE' ? 'backups/pre-restore' : 'backups';
    return `${folder}/${pre}xamigo-full-${stamp}-${id}.enc`;
  }
  const slug = sanitizeTenantSlug(tenantSlug) || `tenant-${String(backup?.tenantId || 'unknown').replace(/[^a-f0-9]/gi, '').slice(-8) || 'unknown'}`;
  return `backups/${slug}/${pre}xamigo-tenant-${slug}-${stamp}-${id}.enc`;
};

export const manifestKeyFor = (objectKey) => String(objectKey || '').replace(/\.enc$/, '.manifest.json');

export const assertTenantRestoreTarget = ({ backup, targetTenantId }) => {
  if (!backup) return { ok: false, reason: 'Backup not found.' };
  if (backup.scopeType === 'PLATFORM' || backup.backupType === 'FULL_PLATFORM') return { ok: true };
  if (!backup.tenantId) return { ok: false, reason: 'Tenant backup is missing its tenant.' };
  if (!targetTenantId) return { ok: false, reason: 'A target tenant is required.' };
  if (String(backup.tenantId) !== String(targetTenantId)) {
    return { ok: false, reason: 'A tenant backup can only be restored into the same tenant.' };
  }
  return { ok: true };
};

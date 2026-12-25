import mongoose from 'mongoose';
import AIGenerationRun from '../models/AIGenerationRun.js';
import { GENERATION_FAILURE_CLASS } from './jobs/generationFailureClassification.js';

// ─────────────────────────────────────────────────────────────────────────────
// Authoritative creator question-allowance accounting.
//
// The tenant's monthly "questions used" is committed exactly once per
// AIGenerationRun, from that run's acceptedCount, when the run reaches a
// terminal state. It is NOT derived from provider-call counts: a failed
// shard, a rejected candidate, a retry, an internal grounding/embedding call
// or a topic-fallback provider call must never move the creator's allowance.
//
//   requested 6, accepted 6           -> charge 6
//   requested 6, accepted 4 (PARTIAL) -> charge 4
//   requested 6, accepted 0           -> charge 0
//   provider schema error (TECHNICAL) -> charge 0  (SKIPPED_TECHNICAL)
//   worker offline / never terminal   -> charge 0  (stays PENDING)
//   idempotent reused run / job retry -> no second charge
//
// Provider token/cost history (AITokenUsage) is unaffected — those rows stay
// historically true. Only the creator allowance is corrected here.
// ─────────────────────────────────────────────────────────────────────────────

const toObjectId = (value) => {
  if (!value) return null;
  if (value instanceof mongoose.Types.ObjectId) return value;
  const raw = typeof value === 'object' && value?._id ? value._id : value;
  const str = String(raw || '').trim();
  return mongoose.Types.ObjectId.isValid(str) ? new mongoose.Types.ObjectId(str) : null;
};

const asCount = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

/**
 * Pure decision: what a run's quota commit should be. Exported for tests.
 * @param {{ acceptedCount?: number, classification?: string|null, reused?: boolean }} input
 * @returns {{ status: 'REUSED'|'SKIPPED_TECHNICAL'|'CHARGED'|'SKIPPED_ZERO', chargedCount: number }}
 */
export const resolveQuotaCommit = ({ acceptedCount = 0, classification = null, reused = false } = {}) => {
  if (reused) return { status: 'REUSED', chargedCount: 0 };
  if (classification === GENERATION_FAILURE_CLASS.TECHNICAL) return { status: 'SKIPPED_TECHNICAL', chargedCount: 0 };
  const accepted = asCount(acceptedCount);
  if (accepted > 0) return { status: 'CHARGED', chargedCount: accepted };
  return { status: 'SKIPPED_ZERO', chargedCount: 0 };
};

/**
 * Commit (or explicitly skip) this run's contribution to the tenant question
 * allowance, exactly once. Safe to call from every terminal path and from a
 * BullMQ retry — the atomic filter on quotaAccountingStatus:'PENDING' makes a
 * second call a no-op.
 *
 * @param {{ _id: any, tenantId?: any, acceptedCount?: number }} run
 * @param {{ classification?: string, reused?: boolean }} [opts]
 * @returns {Promise<{ status: string, chargedCount: number, alreadyAccounted: boolean }>}
 */
export const commitRunQuota = async (run, { classification = null, reused = false } = {}) => {
  const runId = toObjectId(run?._id);
  if (!runId) return { status: 'SKIPPED_ZERO', chargedCount: 0, alreadyAccounted: false };

  const { status: nextStatus, chargedCount } = resolveQuotaCommit({
    acceptedCount: run?.acceptedCount,
    classification,
    reused,
  });

  const updated = await AIGenerationRun.findOneAndUpdate(
    { _id: runId, $or: [{ quotaAccountingStatus: 'PENDING' }, { quotaAccountingStatus: { $exists: false } }, { quotaAccountingStatus: null }] },
    { $set: { quotaAccountingStatus: nextStatus, quotaChargedCount: chargedCount, quotaChargedAt: new Date() } },
    { new: true },
  ).lean();

  if (!updated) {
    // Already accounted for by an earlier terminal path / retry.
    const current = await AIGenerationRun.findById(runId).select('quotaAccountingStatus quotaChargedCount').lean();
    return {
      status: current?.quotaAccountingStatus || 'CHARGED',
      chargedCount: current?.quotaChargedCount || 0,
      alreadyAccounted: true,
    };
  }
  return { status: nextStatus, chargedCount, alreadyAccounted: false };
};

/**
 * Authoritative term: sum of quotaChargedCount for CHARGED runs whose
 * quotaChargedAt falls in [start, end).
 */
export const getAuthoritativeChargedQuestionCount = async (tenantId, start, end) => {
  const resolvedTenantId = toObjectId(tenantId);
  if (!resolvedTenantId) return 0;
  if (!(start instanceof Date) || Number.isNaN(start.getTime())) return 0;
  if (!(end instanceof Date) || Number.isNaN(end.getTime())) return 0;

  const rows = await AIGenerationRun.aggregate([
    {
      $match: {
        tenantId: resolvedTenantId,
        quotaAccountingStatus: 'CHARGED',
        quotaChargedAt: { $gte: start, $lt: end },
      },
    },
    { $group: { _id: null, total: { $sum: { $ifNull: ['$quotaChargedCount', 0] } } } },
  ]);
  return asCount(rows?.[0]?.total);
};

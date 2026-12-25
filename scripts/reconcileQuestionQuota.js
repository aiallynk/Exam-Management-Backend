import mongoose from 'mongoose';
import config from '../config/env.js';
import AIGenerationRun from '../models/AIGenerationRun.js';
import AITokenUsage from '../models/AITokenUsage.js';

// ─────────────────────────────────────────────────────────────────────────────
// Reconcile creator question-allowance accounting for ONE tenant / window.
//
//   node scripts/reconcileQuestionQuota.js --tenant <id> --from <ISO> --to <ISO>
//   node scripts/reconcileQuestionQuota.js --tenant <id> --from <ISO> --to <ISO> --apply
//
// DRY-RUN BY DEFAULT. It compares, per AIGenerationRun in the window:
//   requested / acceptedCount / quotaChargedCount (authoritative) /
//   legacy usage-derived question_count
// and prints the tenant totals: currently charged vs should be charged.
//
// --apply back-fills quotaChargedCount + quotaAccountingStatus from
// acceptedCount for runs still PENDING/unset (idempotent, single tenant only).
// It NEVER edits AITokenUsage token/cost rows and NEVER touches another tenant.
// Actual provider consumption stays historically true — this only corrects the
// creator's QUESTION allowance.
// ─────────────────────────────────────────────────────────────────────────────

const arg = (name, fallback = null) => {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
};
const APPLY = process.argv.includes('--apply');
const TENANT = arg('tenant');
const FROM = arg('from');
const TO = arg('to');

const TERMINAL = new Set(['COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED']);

const fail = (message) => { console.error(`\n  ✗ ${message}\n`); process.exit(1); };

const main = async () => {
  if (!TENANT || !mongoose.Types.ObjectId.isValid(TENANT)) fail('--tenant <valid ObjectId> is required');
  const from = new Date(FROM || 0);
  const to = new Date(TO || Date.now());
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) fail('--from / --to must be valid ISO dates with from < to');

  await mongoose.connect(config.mongodbUri, { dbName: config.mongodbDbName });
  const tenantId = new mongoose.Types.ObjectId(TENANT);

  const runs = await AIGenerationRun.find({
    tenantId,
    createdAt: { $gte: from, $lt: to },
  }).select('_id status requestedCount acceptedCount quotaChargedCount quotaAccountingStatus errorCode createdAt completedAt').lean();

  // Legacy usage-derived term (rows NOT linked to a run).
  const legacyRows = await AITokenUsage.aggregate([
    {
      $match: {
        tenant_id: tenantId,
        feature: 'question_generation',
        request_status: 'SUCCESS',
        created_at: { $gte: from, $lt: to },
        $or: [{ generation_run_id: null }, { generation_run_id: { $exists: false } }],
      },
    },
    { $group: { _id: null, total: { $sum: { $ifNull: ['$question_count', 0] } } } },
  ]);
  const legacyDerived = Number(legacyRows?.[0]?.total || 0);

  let currentlyCharged = 0;
  let shouldBeCharged = 0;
  const toApply = [];

  console.log(`\n  Tenant ${TENANT}`);
  console.log(`  Window ${from.toISOString()} → ${to.toISOString()}`);
  console.log(`  Runs in window: ${runs.length}\n`);
  console.log('  runId                     status     requested  accepted  charged(now)  shouldCharge');
  console.log('  ------------------------  ---------  ---------  --------  ------------  ------------');

  for (const run of runs) {
    const terminal = TERMINAL.has(run.status);
    const chargedNow = run.quotaAccountingStatus === 'CHARGED' ? Number(run.quotaChargedCount || 0) : 0;
    // What it SHOULD be: technical failures and non-terminal runs charge 0;
    // otherwise the delivered acceptedCount.
    const isTechnical = /SCHEMA|TECHNICAL|NOT_CONFIGURED|MISCONFIG/i.test(run.errorCode || '');
    const shouldCharge = (!terminal || isTechnical) ? 0 : Math.max(0, Number(run.acceptedCount || 0));
    currentlyCharged += chargedNow;
    shouldBeCharged += shouldCharge;

    const drift = shouldCharge !== chargedNow ? '  <-- drift' : '';
    console.log(
      `  ${String(run._id).padEnd(24)}  ${String(run.status).padEnd(9)}  ${String(run.requestedCount ?? '').padStart(9)}  ${String(run.acceptedCount ?? 0).padStart(8)}  ${String(chargedNow).padStart(12)}  ${String(shouldCharge).padStart(12)}${drift}`,
    );

    if (drift && (!run.quotaAccountingStatus || run.quotaAccountingStatus === 'PENDING' || run.quotaAccountingStatus === 'CHARGED')) {
      toApply.push({ run, shouldCharge, isTechnical, terminal });
    }
  }

  console.log('\n  ── Tenant totals ─────────────────────────────────────────────');
  console.log(`  Legacy usage-derived (un-linked rows) : ${legacyDerived}`);
  console.log(`  Authoritative currently charged       : ${currentlyCharged}`);
  console.log(`  Authoritative SHOULD be charged       : ${shouldBeCharged}`);
  console.log(`  Difference (should - current)         : ${shouldBeCharged - currentlyCharged}`);
  console.log(`  Effective "questions used" now        : ${currentlyCharged + legacyDerived}`);
  console.log(`  Effective "questions used" corrected  : ${shouldBeCharged + legacyDerived}`);
  console.log(`  Runs needing correction              : ${toApply.length}\n`);

  if (!APPLY) {
    console.log('  DRY RUN — pass --apply to write the corrected quotaChargedCount values.\n');
    await mongoose.disconnect();
    return;
  }

  let applied = 0;
  for (const { run, shouldCharge, isTechnical, terminal } of toApply) {
    const status = (!terminal) ? 'PENDING' : isTechnical ? 'SKIPPED_TECHNICAL' : shouldCharge > 0 ? 'CHARGED' : 'SKIPPED_ZERO';
    await AIGenerationRun.updateOne(
      { _id: run._id, tenantId },
      { $set: { quotaChargedCount: shouldCharge, quotaAccountingStatus: status, quotaChargedAt: new Date() } },
    );
    applied += 1;
  }
  console.log(`  ✓ Applied ${applied} correction(s) for tenant ${TENANT}. No AITokenUsage rows were modified.\n`);
  await mongoose.disconnect();
};

main().catch((error) => { console.error(error); process.exit(1); });

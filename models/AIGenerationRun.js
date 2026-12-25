import mongoose from 'mongoose';

// Source-Grounded AI Question Generation — one audit/trace row per
// POST /api/ai/generate-questions call, regardless of generation mode. Both
// standard and source-grounded modes write to this same collection so support/
// debugging/usage-review has one place to look, matching how
// AITokenUsage is a single collection for every AI feature rather than
// one per feature.
const AIGenerationRunSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Tenant',
      required: true,
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    examId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Exam',
      default: null,
      index: true,
    },
    generationMode: {
      type: String,
      enum: ['STANDARD', 'SOURCE_GROUNDED'],
      required: true,
      index: true,
    },
    contextSetId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ContextSet',
      default: null,
    },
    requestedSourceIds: {
      type: [mongoose.Schema.Types.ObjectId],
      default: [],
    },
    requestedCount: {
      type: Number,
      required: true,
      min: 0,
    },
    acceptedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Non-STRICT source-grounded runs (SELECTED_CONTEXT / AUTO_CONTEXT) top up
    // any grounded shortfall on the same topic so the request is always
    // fulfilled (Blueprint §4C). This is how many of the delivered questions
    // came from that top-up rather than from grounded retrieval.
    supplementedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    rejectedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Unambiguous acceptance diagnostics. `generatedCandidateCount` is how many
    // raw candidates the provider actually returned; `failedSlotCount` is
    // planned slots that produced nothing. A TECHNICAL failure before any
    // provider output is `generatedCandidateCount: 0` with the slots recorded
    // as failed — NOT as "rejected candidates".
    generatedCandidateCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    failedSlotCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // e.g. { NOT_GROUNDED: 3, DUPLICATE_EXACT: 1, DUPLICATE_NEAR: 2 }
    rejectionReasons: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    // Source-discovery summary (spec Parts 6, 24, 28) — which selected
    // sources actually carried relevant evidence, per-resource coverage,
    // chapters used. Metadata only; never chunk text or prompts.
    evidencePlanSummary: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
    },
    // ID/fingerprint/bundle topology only (never source text or prompts).
    // A partial-result continuation can reuse this immutable plan for only
    // its missing slots when the source version still matches.
    evidencePlanSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
      select: false,
    },
    continuation: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
      select: false,
    },
    insufficientSourceMaterial: {
      type: Boolean,
      default: false,
    },
    oversampleFactor: {
      type: Number,
      default: 1,
    },
    status: {
      type: String,
      enum: ['QUEUED', 'RETRIEVING_SOURCES', 'PREPARING_CONTEXT', 'GENERATING', 'VERIFYING_GROUNDING', 'CHECKING_NOVELTY', 'VALIDATING', 'SAVING', 'RUNNING', 'COMPLETED', 'FAILED', 'PARTIAL', 'PARTIAL_SUCCESS', 'CANCELLED'],
      default: 'RUNNING',
      index: true,
    },
    // A source-grounded generation can now outlive its HTTP request.  Keep
    // the durable job identity and a tenant-local idempotency fingerprint on
    // the existing audit row rather than introducing a parallel job model.
    jobId: { type: String, trim: true, default: '', index: true },
    requestHash: { type: String, trim: true, default: '', index: true },
    // Present only while work is active. Its sparse unique index makes a
    // double-click race resolve to the same logical job rather than merely
    // relying on a find-then-create check.
    activeRequestHash: { type: String, trim: true, default: undefined },
    progress: { type: Number, default: 0, min: 0, max: 100 },
    // Partial payload contains only questions that have passed structural,
    // grounding and novelty checks. It is durable Mongo state (not Redis), so
    // a refresh can truthfully resume visible progress while later shards run.
    verifiedCount: { type: Number, default: 0, min: 0 },
    partialResultPayload: { type: mongoose.Schema.Types.Mixed, default: undefined, select: false },
    progressStage: { type: String, trim: true, default: '' },
    progressMessage: { type: String, trim: true, default: '' },
    attemptCount: { type: Number, default: 0, min: 0 },
    // Queue priority is a diagnostic only. It is calculated from the
    // submitting tenant's outstanding generation depth to interleave tenant
    // bursts fairly in the shared bounded worker pool; it never limits a
    // tenant to one active job.
    queuePriority: { type: Number, default: undefined, min: 1 },
    // Request/result snapshots are intentionally on the run, not in Redis:
    // a creator can safely resume a completed job after a process restart.
    // They are never emitted in diagnostic logs.
    requestPayload: { type: mongoose.Schema.Types.Mixed, default: undefined, select: false },
    resultPayload: { type: mongoose.Schema.Types.Mixed, default: undefined, select: false },
    performance: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // Aggregated provider telemetry for THIS run — provider call count and
    // input/cached/output/reasoning tokens summed from the AITokenUsage rows
    // tagged with this run id. Populated even when acceptedCount is 0
    // (acceptedCount: 0 with providerTokens: 7948 is valid operational data).
    providerTelemetry: { type: mongoose.Schema.Types.Mixed, default: undefined },
    errorMessage: {
      type: String,
      trim: true,
      default: '',
    },
    // Structured, safe code for the API/frontend, e.g.
    // GENERATION_PROVIDER_SCHEMA_ERROR / GENERATION_TECHNICAL_ERROR /
    // GENERATION_SOURCE_INSUFFICIENT. Never a raw provider string.
    errorCode: {
      type: String,
      trim: true,
      default: '',
    },
    // ── Creator question-allowance accounting ────────────────────────────
    // The tenant's monthly "questions used" is committed exactly once, from
    // this run's authoritative acceptedCount, when the run reaches a terminal
    // state — never at request/slot/provider-call time. A BullMQ retry or a
    // status poll re-running the commit is a no-op (the atomic update only
    // matches quotaAccountingStatus: 'PENDING').
    quotaChargedCount: { type: Number, default: 0, min: 0 },
    quotaChargedAt: { type: Date, default: null },
    quotaAccountingStatus: {
      type: String,
      enum: ['PENDING', 'CHARGED', 'SKIPPED_ZERO', 'SKIPPED_TECHNICAL', 'REUSED'],
      default: 'PENDING',
      index: true,
    },
    startedAt: {
      type: Date,
      default: Date.now,
    },
    completedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

AIGenerationRunSchema.index({ tenantId: 1, createdAt: -1 });
AIGenerationRunSchema.index({ tenantId: 1, generationMode: 1, createdAt: -1 });
// Monthly creator-allowance rollup: sum quotaChargedCount for CHARGED runs in
// a window.
AIGenerationRunSchema.index({ tenantId: 1, quotaAccountingStatus: 1, quotaChargedAt: -1 });
AIGenerationRunSchema.index({ tenantId: 1, requestHash: 1, status: 1, createdAt: -1 });
AIGenerationRunSchema.index({ tenantId: 1, activeRequestHash: 1 }, { unique: true, sparse: true });

export default mongoose.model('AIGenerationRun', AIGenerationRunSchema);

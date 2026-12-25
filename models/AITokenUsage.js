import mongoose from 'mongoose';

const AITokenUsageSchema = new mongoose.Schema(
  {
    tenant_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Tenant',
      default: null,
      index: true,
    },
    prompt_tokens: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    completion_tokens: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    total_tokens: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    tokens_used: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    usage_count: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
    },
    // Provider-attempted question count for THIS call — cost-ledger context
    // only. Creator question allowance is committed separately and
    // authoritatively from AIGenerationRun.quotaChargedCount; do not treat
    // this field as quota consumption.
    question_count: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    // Set on every provider call that belongs to a durable generation run, so
    // run telemetry can be aggregated and the legacy usage-derived quota term
    // can exclude run-linked rows (avoids double counting after the cutover to
    // authoritative run accounting).
    generation_run_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AIGenerationRun',
      default: null,
      index: true,
    },
    feature: {
      type: String,
      required: true,
      trim: true,
      default: 'unknown',
      index: true,
    },
    feature_type: {
      type: String,
      required: true,
      trim: true,
      default: 'unknown',
      index: true,
    },
    user_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    model: {
      type: String,
      trim: true,
      default: '',
    },
    provider: {
      type: String,
      trim: true,
      lowercase: true,
      default: '',
      index: true,
    },
    operation: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    cost_usd: {
      type: Number,
      default: null,
    },
    request_status: {
      type: String,
      trim: true,
      uppercase: true,
      enum: ['SUCCESS', 'FAILED', 'TIMEOUT', 'CANCELLED', 'RATE_LIMITED', 'RETRIED', 'PARTIALLY_COMPLETED'],
      default: 'SUCCESS',
      index: true,
    },
    error_message: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    correlation_id: { type: String, default: '', index: true },
    trace_id: { type: String, default: '' },
    provider_request_id: { type: String, default: '' },
    provider_response_id: { type: String, default: '' },
    environment: { type: String, default: '' },
    tenant_name: { type: String, default: '' },
    tenant_slug: { type: String, default: '' },
    user_name: { type: String, default: '' },
    user_email: { type: String, default: '' },
    user_role: { type: String, default: '' },
    module: { type: String, default: '', index: true },
    request_type: { type: String, default: '' },
    modality: { type: String, default: 'text', index: true },
    exam_id: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    exam_name: { type: String, default: '' },
    lifecycle_role: { type: String, default: 'other', index: true },
    attempts: { type: [mongoose.Schema.Types.Mixed], default: [] },
    question_id: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    question_ids: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    question_type: { type: String, default: '' },
    subject_name: { type: String, default: '' },
    difficulty: { type: String, default: '' },
    attempt_id: { type: mongoose.Schema.Types.ObjectId, default: null },
    batch_id: { type: String, default: '' },
    model_snapshot: { type: String, default: '' },
    reasoning_effort: { type: String, default: '' },
    service_tier: { type: String, default: '' },
    provider_project_id: { type: String, default: '' },
    api_key_fingerprint: { type: String, default: '' },
    batch_request: { type: Boolean, default: false },
    input_tokens: { type: Number, default: 0, min: 0 },
    cached_input_tokens: { type: Number, default: 0, min: 0 },
    uncached_input_tokens: { type: Number, default: 0, min: 0 },
    output_tokens: { type: Number, default: 0, min: 0 },
    reasoning_tokens: { type: Number, default: 0, min: 0 },
    has_image: { type: Boolean, default: false },
    image_input_count: { type: Number, default: 0, min: 0 },
    generated_image_count: { type: Number, default: 0, min: 0 },
    image_metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    provider_usage: { type: mongoose.Schema.Types.Mixed, default: {} },
    request_started_at: { type: Date, default: null },
    completed_at: { type: Date, default: null },
    latency_ms: { type: Number, default: 0, min: 0 },
    http_status: { type: Number, default: null },
    error_code: { type: String, default: '' },
    error_type: { type: String, default: '' },
    retry_count: { type: Number, default: 0, min: 0 },
    original_model: { type: String, default: '' },
    final_model: { type: String, default: '' },
    timeout: { type: Boolean, default: false },
    cancelled: { type: Boolean, default: false },
    estimated_cost_usd_scaled: { type: Number, default: null },
    estimated_cost_inr_scaled: { type: Number, default: null },
    fx_rate_used: { type: Number, default: 97 },
    cost_components: { type: mongoose.Schema.Types.Mixed, default: {} },
    allocation_method: { type: String, default: '' },
    allocated_cost_usd_scaled: { type: Number, default: null },
    allocated_cost_inr_scaled: { type: Number, default: null },
    pricing_source: { type: String, default: '' },
    pricing_status: { type: String, default: '' },
    rate_card_id: { type: mongoose.Schema.Types.ObjectId, default: null },
    rate_card_model: { type: String, default: '' },
    rate_card_effective_from: { type: Date, default: null },
    rate_card_snapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    reconciliation_status: {
      type: String,
      default: 'not_configured',
      index: true,
    },
    provider_sync_at: { type: Date, default: null },
    prompt_character_count: { type: Number, default: 0 },
    response_character_count: { type: Number, default: 0 },
    prompt_hash: { type: String, default: '' },
  },
  {
    collection: 'ai_token_usage',
    timestamps: {
      createdAt: 'created_at',
      updatedAt: false,
    },
  }
);

AITokenUsageSchema.index({ tenant_id: 1, created_at: -1 });
AITokenUsageSchema.index({ feature: 1, created_at: -1 });
AITokenUsageSchema.index({ feature_type: 1, created_at: -1 });
AITokenUsageSchema.index({ model: 1, created_at: -1 });
AITokenUsageSchema.index({ created_at: -1 });
AITokenUsageSchema.index({ request_status: 1, created_at: -1 });
AITokenUsageSchema.index({ tenant_id: 1, user_id: 1, created_at: -1 });
AITokenUsageSchema.index({ question_id: 1, created_at: -1 });
AITokenUsageSchema.index({ exam_id: 1, created_at: -1 });
AITokenUsageSchema.index({ provider: 1, model: 1, created_at: -1 });
AITokenUsageSchema.index({ reconciliation_status: 1, created_at: -1 });
AITokenUsageSchema.index({ modality: 1, created_at: -1 });

export default mongoose.model('AITokenUsage', AITokenUsageSchema);

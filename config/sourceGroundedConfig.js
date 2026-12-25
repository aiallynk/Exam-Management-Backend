// Source-Grounded AI Question Generation — every tunable constant this
// feature needs, centralized so none of it is scattered as inline magic
// numbers across services/routes (mirrors the intent of the
// MAX_IMPORT_AI_CHUNKS-style constants in services/aiService.js, pulled
// into its own module since this feature has far more knobs than fit
// comfortably at the top of one file).
export default Object.freeze({
  // --- Ingestion ---
  // Platform-wide default for how many Content Library/context sources one
  // Source-Grounded generation request may draw from. A tenant may override
  // this (Super Admin only — Tenant.subscription.customLimits.maxContextSourcesPerSet,
  // resolveTenantMaxContextSources() in routes/ai.js); this value is the
  // fallback when no tenant override is set.
  MAX_CONTEXT_SOURCES_PER_SET: Math.max(1, Number(process.env.MAX_CONTEXT_SOURCES_PER_SET) || 25),
  CONTEXT_CHUNK_SIZE_CHARS: 1200,
  CONTEXT_CHUNK_OVERLAP_CHARS: 150,
  MAX_PARALLEL_EMBEDDING_REQUESTS: 4,

  // --- Retrieval ---
  RETRIEVAL_TOP_K: 24,
  RETRIEVAL_MIN_SIMILARITY: 0.18,
  // A generation run builds this bounded evidence inventory once.  The
  // inventory stores only IDs in Redis; source text is reloaded from Mongo
  // under the requester's tenant/scope checks before a provider call.
  EVIDENCE_PLAN_CACHE_TTL_SECONDS: Math.min(900, Math.max(300, Number(process.env.EVIDENCE_PLAN_CACHE_TTL_SECONDS) || 600)),
  MAX_EVIDENCE_PLAN_CHUNKS: Math.max(120, Number(process.env.MAX_EVIDENCE_PLAN_CHUNKS) || 800),
  MAX_RETRIEVAL_INTENTS_PER_RUN: Math.max(1, Number(process.env.MAX_RETRIEVAL_INTENTS_PER_RUN) || 4),

  // --- Source discovery (spec Parts 5, 6, 23) ---
  // Per-source coverage buckets from (share of a source's chunks scoring
  // above RETRIEVAL_MIN_SIMILARITY) blended with that source's best score.
  // A source below LOW is dropped from the evidence set and from provenance
  // even though the creator selected it in the UI.
  DISCOVERY_MAX_CHUNKS_SCANNED_PER_SOURCE: 400,
  DISCOVERY_COVERAGE_HIGH: 0.22,
  DISCOVERY_COVERAGE_MEDIUM: 0.10,
  DISCOVERY_COVERAGE_LOW: 0.03,
  // A source with at least this best-chunk similarity is kept even if its
  // coverage share is tiny (a short but highly on-topic passage).
  DISCOVERY_STRONG_SINGLE_HIT_SIMILARITY: 0.42,
  DISCOVERY_TOP_CHUNKS_PER_SOURCE: 6,

  // --- Candidate pool / novelty ---
  // Legacy candidate-pool values remain for historical callers. The active
  // 1-50 planner generates exact slots and retries failed slots only.
  CANDIDATE_POOL_OVERSAMPLE_FACTOR: 1.6,
  CANDIDATE_POOL_MAX_ATTEMPTS: 3,
  MAX_GENERATION_SHARD_INPUT_TOKENS: Math.max(2000, Number(process.env.MAX_GENERATION_SHARD_INPUT_TOKENS) || 12000),
  TARGET_GENERATION_SHARD_OUTPUT_TOKENS: Math.max(400, Number(process.env.TARGET_GENERATION_SHARD_OUTPUT_TOKENS) || 2600),
  MAX_QUESTIONS_PER_GENERATION_SHARD: Math.max(1, Number(process.env.MAX_QUESTIONS_PER_GENERATION_SHARD) || 14),
  GENERATION_SHARD_CONCURRENCY_PER_JOB: Math.max(1, Number(process.env.GENERATION_SHARD_CONCURRENCY_PER_JOB) || 2),
  GENERATION_JOB_CONCURRENCY: Math.max(1, Number(process.env.GENERATION_JOB_CONCURRENCY) || 2),
  GLOBAL_AI_GENERATION_CONCURRENCY: Math.max(1, Number(process.env.GLOBAL_AI_GENERATION_CONCURRENCY) || 3),
  CONTENT_INGESTION_CONCURRENCY: Math.max(1, Number(process.env.CONTENT_INGESTION_CONCURRENCY) || 1),
  MAX_GENERATION_PROVIDER_CALLS: Math.max(1, Number(process.env.MAX_GENERATION_PROVIDER_CALLS) || 12),
  MAX_GROUNDING_PROVIDER_CALLS: Math.max(0, Number(process.env.MAX_GROUNDING_PROVIDER_CALLS) || 4),
  // Run-level guards scale from the deterministic slot count at execution
  // time, but always stop at these deployment-configurable hard ceilings.
  // This avoids an 8-question-safe constant prematurely ending a 25/50 slot
  // plan while keeping retries bounded and operationally predictable.
  MAX_GENERATION_PROVIDER_CALLS_HARD_CAP: Math.max(1, Number(process.env.MAX_GENERATION_PROVIDER_CALLS_HARD_CAP) || 24),
  MAX_GROUNDING_PROVIDER_CALLS_HARD_CAP: Math.max(0, Number(process.env.MAX_GROUNDING_PROVIDER_CALLS_HARD_CAP) || 12),
  MAX_RETRIEVAL_REFRESHES_HARD_CAP: Math.max(0, Number(process.env.MAX_RETRIEVAL_REFRESHES_HARD_CAP) || 4),
  MAX_GENERATED_CANDIDATES_HARD_CAP: Math.max(1, Number(process.env.MAX_GENERATED_CANDIDATES_HARD_CAP) || 100),
  MAX_RETRY_ATTEMPTS_PER_SLOT: Math.max(0, Number(process.env.MAX_RETRY_ATTEMPTS_PER_SLOT) || 2),
  MAX_RETRIEVAL_REFRESHES: Math.max(0, Number(process.env.MAX_RETRIEVAL_REFRESHES) || 1),
  MAX_GENERATED_CANDIDATE_RATIO: Math.max(1, Number(process.env.MAX_GENERATED_CANDIDATE_RATIO) || 1.3),
  MAX_GENERATION_INPUT_TOKENS: Math.max(1000, Number(process.env.MAX_GENERATION_INPUT_TOKENS) || 60000),
  // Hard ceiling for a generation shard's `max_completion_tokens`. For a
  // reasoning model (gpt-5.6-luna) this budget covers hidden reasoning tokens
  // PLUS the visible JSON, so it must be well above the visible-output
  // estimate — see resolveMaxCompletionTokens() in openaiModelCapabilities.js.
  MAX_GENERATION_OUTPUT_TOKENS: Math.max(1000, Number(process.env.MAX_GENERATION_OUTPUT_TOKENS) || 32000),
  MAX_AMBIGUOUS_GROUNDING_PER_BATCH: Math.max(1, Number(process.env.MAX_AMBIGUOUS_GROUNDING_PER_BATCH) || 10),
  SAME_BATCH_SEMANTIC_DUPLICATE_THRESHOLD: Math.min(0.99, Math.max(0.5, Number(process.env.SAME_BATCH_SEMANTIC_DUPLICATE_THRESHOLD) || 0.86)),
  NOVELTY_NEAR_DUP_SIMILARITY_THRESHOLD: 0.85,
  NOVELTY_SHINGLE_SIZE: 3,

  // --- Grounding validator ---
  // Heuristic term-coverage score range that escalates to a single cheap
  // LLM verification call rather than deciding purely on the heuristic.
  GROUNDING_VALIDATOR_AMBIGUITY_BAND: [0.35, 0.65],
  // Evidence-based confidence bands for educator review. Kept here rather
  // than scattered through UI/services so deployments can calibrate from
  // observed runs without changing question semantics.
  GROUNDING_CONFIDENCE_HIGH: 0.8,
  GROUNDING_CONFIDENCE_MEDIUM: 0.55,

  // --- SSRF-safe URL fetch ---
  SSRF_FETCH_TIMEOUT_MS: 8000,
  SSRF_MAX_REDIRECTS: 3,
  SSRF_MAX_RESPONSE_BYTES: 5 * 1024 * 1024,
  // text/csv is needed for Google Sheets export (see
  // services/googleDriveSourceProvider.js) — every other URL source keeps
  // going through the same html/plain/pdf branches as before.
  SSRF_ALLOWED_CONTENT_TYPES: ['text/html', 'text/plain', 'application/pdf', 'text/csv'],
});

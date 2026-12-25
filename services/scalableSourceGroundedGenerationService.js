import sourceGroundedConfig from '../config/sourceGroundedConfig.js';
import { buildGenerationShards } from './generationSlotPlannerService.js';
import { generateGroundedCandidatesForShard } from './groundedGenerationService.js';
import {
  verifyGroundingAgainstEvidence,
  verifyAmbiguousGroundingBatch,
  resolveGroundingMode,
  assessGroundingConfidence,
  GROUNDING_MODES,
} from './groundingValidatorService.js';
import { createBatchNoveltyTracker, reserveNovelty } from './noveltyService.js';
import { evaluateQuestionRepeatPolicy, REPEAT_POLICIES, classifyRepeatRelationship } from './questionMemoryService.js';
import { embedQuestionTexts, cosineSimilarity } from './questionEmbeddingService.js';
import { isGenericPedagogicalFiller, assessSourceDependency } from './sourceGroundingContract.js';
import { estimateCostUsd, isModelPricingConfigured } from '../utils/aiPricing.js';
import { classifyGenerationError, GENERATION_FAILURE_CLASS } from './jobs/generationFailureClassification.js';
import { refreshEvidenceBundlesForSlots } from './evidencePlanService.js';
import { assessPedagogicalDifficulty } from './pedagogicalDifficultyService.js';

const reason = (reasons, key) => { reasons[key] = (reasons[key] || 0) + 1; };
const now = () => Date.now();

// These are intentionally broader than the existing provider-error class:
// they describe why an individual deterministic slot did not complete, which
// is what recovery, telemetry and the creator's partial-result UI need.
export const SLOT_FAILURE_CATEGORIES = Object.freeze({
  NO_SOURCE_EVIDENCE: 'NO_SOURCE_EVIDENCE',
  GENERATION_QUALITY_FAILURE: 'GENERATION_QUALITY_FAILURE',
  GROUNDING_FAILURE: 'GROUNDING_FAILURE',
  NOVELTY_FAILURE: 'NOVELTY_FAILURE',
  TECHNICAL_FAILURE: 'TECHNICAL_FAILURE',
  BUDGET_LIMIT_REACHED: 'BUDGET_LIMIT_REACHED',
  UNKNOWN: 'UNKNOWN',
});

export const categoryForRejectionReason = (rejectionReason = '') => {
  const code = String(rejectionReason || '').toUpperCase();
  if (code === 'NO_EVIDENCE_BUNDLE') return SLOT_FAILURE_CATEGORIES.NO_SOURCE_EVIDENCE;
  // Reaching a configured verification budget is a bounded-capacity outcome,
  // not a provider/configuration defect. It remains retryable only through an
  // exact missing-slot continuation, never by regenerating accepted slots.
  if (code === 'VERIFICATION_BUDGET_EXHAUSTED') return SLOT_FAILURE_CATEGORIES.BUDGET_LIMIT_REACHED;
  if (['NOT_GROUNDED', 'WEAK_SOURCE_DEPENDENCY'].includes(code)) return SLOT_FAILURE_CATEGORIES.GROUNDING_FAILURE;
  if (code.includes('DUPLICATE') || code.startsWith('MEMORY_')) return SLOT_FAILURE_CATEGORIES.NOVELTY_FAILURE;
  if (code.includes('LIMIT') || code.includes('BUDGET')) return SLOT_FAILURE_CATEGORIES.BUDGET_LIMIT_REACHED;
  if (code.includes('TECHNICAL') || code.includes('PROVIDER')) return SLOT_FAILURE_CATEGORIES.TECHNICAL_FAILURE;
  if (['GENERIC_FILLER', 'QUESTION_TYPE_INVALID', 'QUESTION_SHAPE_INVALID', 'GENERATION_QUALITY_FAILURE', 'DIFFICULTY_MISMATCH'].includes(code)) {
    return SLOT_FAILURE_CATEGORIES.GENERATION_QUALITY_FAILURE;
  }
  return SLOT_FAILURE_CATEGORIES.UNKNOWN;
};

const retryDirectiveForReason = (rejectionReason = '') => {
  const code = String(rejectionReason || '').toUpperCase();
  if (code === 'NOT_GROUNDED' || code === 'WEAK_SOURCE_DEPENDENCY') {
    return 'Use only the concrete facts, events, entities and relationships in this slot\'s issued evidence. Do not add background knowledge or broad subject wording.';
  }
  if (code.includes('DUPLICATE') || code.startsWith('MEMORY_')) {
    return 'Keep the same source evidence, but use a clearly different angle, cognitive operation, entity, example or question construction from earlier questions.';
  }
  if (code === 'QUESTION_TYPE_INVALID' || code === 'QUESTION_SHAPE_INVALID' || code === 'GENERATION_QUALITY_FAILURE') {
    return 'Return this exact requested question type and its required answer shape. Do not substitute a different type or omit the issued slot.';
  }
  if (code === 'GENERIC_FILLER') {
    return 'Write a specific, meaningful question that materially depends on the issued source evidence. Broad subject-only prompts and copied source sentences are invalid.';
  }
  if (code === 'DIFFICULTY_MISMATCH') {
    return 'Keep this exact response type, but make the required hard cognitive operation explicit. Use source-supported inference, comparison, causal reasoning, evaluation, justification, or application; do not ask for a direct definition, name, date, or isolated fact.';
  }
  return '';
};

// All limits remain finite. The configured values act as small-run floors;
// deterministic slots and shards provide the workload-aware increment needed
// for 25/50-question runs. This is deliberately not a blanket multiplier.
export const resolveScaledGenerationBudget = ({ requestedCount = 0, initialShardCount = 0 } = {}) => {
  const slots = Math.max(1, Number(requestedCount) || 1);
  const shards = Math.max(1, Number(initialShardCount) || 1);
  const recoveryCandidates = slots + Math.max(3, Math.ceil(slots * 0.75));
  const candidateLimit = Math.min(
    sourceGroundedConfig.MAX_GENERATED_CANDIDATES_HARD_CAP,
    Math.max(Math.floor(slots * sourceGroundedConfig.MAX_GENERATED_CANDIDATE_RATIO), recoveryCandidates),
  );
  return {
    candidateLimit,
    generationProviderCallLimit: Math.min(
      sourceGroundedConfig.MAX_GENERATION_PROVIDER_CALLS_HARD_CAP,
      Math.max(sourceGroundedConfig.MAX_GENERATION_PROVIDER_CALLS, shards * (1 + Math.min(2, sourceGroundedConfig.MAX_RETRY_ATTEMPTS_PER_SLOT))),
    ),
    groundingProviderCallLimit: Math.min(
      sourceGroundedConfig.MAX_GROUNDING_PROVIDER_CALLS_HARD_CAP,
      Math.max(sourceGroundedConfig.MAX_GROUNDING_PROVIDER_CALLS, Math.ceil(candidateLimit / sourceGroundedConfig.MAX_AMBIGUOUS_GROUNDING_PER_BATCH)),
    ),
    retrievalRefreshLimit: Math.min(
      sourceGroundedConfig.MAX_RETRIEVAL_REFRESHES_HARD_CAP,
      Math.max(sourceGroundedConfig.MAX_RETRIEVAL_REFRESHES, Math.ceil(slots / 20)),
    ),
  };
};

// Human-readable phrasing for the creator-facing progress message — the same
// codes recorded in rejectionReasons/passRejections, but worded for someone
// who isn't reading the JSON. Counts/IDs only, never question or source text.
export const REJECTION_REASON_LABELS = Object.freeze({
  NOT_GROUNDED: 'not directly supported by the selected sources',
  GROUNDING_CALL_LIMIT_REACHED: 'the grounding-verification budget for this run was reached',
  VERIFICATION_BUDGET_EXHAUSTED: 'the technical grounding-verification budget was exhausted before all remaining slots could be checked',
  GENERATION_CALL_LIMIT_REACHED: 'the generation-call budget for this run was reached',
  CANDIDATE_RATIO_LIMIT_REACHED: 'the candidate-oversampling limit for this run was reached',
  DUPLICATE_BATCH: 'too similar to another question generated in the same run',
  DUPLICATE_NOVELTY: 'too similar to a question already used for this tenant',
  MEMORY_BLOCKED: 'blocked by the question-repeat policy',
  MEMORY_REGENERATE: 'flagged for regeneration by the question-repeat policy',
  NO_EVIDENCE_BUNDLE: 'no matching evidence was found for this slot',
  WEAK_SOURCE_DEPENDENCY: 'too loosely tied to the source material',
  GENERIC_FILLER: 'too generic to be source-grounded',
  DIFFICULTY_MISMATCH: 'too shallow for the requested difficulty',
});

const describeRejectionDelta = (delta = []) => {
  const [topKey] = delta[0] || [];
  if (!topKey) return '';
  return REJECTION_REASON_LABELS[topKey] || topKey.replace(/_/g, ' ').toLowerCase();
};

// Summarize a { REASON_CODE: count } map into a short, creator-readable
// phrase for a terminal (PARTIAL/FAILED) message. Counts only — never
// question or source text. Exported so routes/ai.js and
// questionGenerationJobHandler.js can word the delivered-result message
// without duplicating the label map.
export const summarizeRejectionReasons = (rejectionReasons = {}, { limit = 3 } = {}) => {
  const entries = Object.entries(rejectionReasons || {})
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => b[1] - a[1]);
  if (!entries.length) return '';
  return entries
    .slice(0, limit)
    .map(([key, count]) => `${count} ${REJECTION_REASON_LABELS[key] || key.replace(/_/g, ' ').toLowerCase()}`)
    .join('; ');
};

const mapBounded = async (items, concurrency, fn) => {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      // eslint-disable-next-line no-await-in-loop
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
};

const aggregateUsage = (metrics, usage) => {
  if (!usage) return;
  metrics.inputTokens += Number(usage.inputTokens) || 0;
  metrics.cachedInputTokens += Number(usage.cachedInputTokens) || 0;
  metrics.cacheWriteTokens += Number(usage.cacheWriteTokens) || 0;
  metrics.outputTokens += Number(usage.outputTokens) || 0;
  metrics.reasoningTokens += Number(usage.reasoningTokens) || 0;
  metrics.totalTokens += Number(usage.totalTokens) || 0;
  metrics.providerGenerationMs += Number(usage.latencyMs) || 0;
  if (usage.model) metrics.models.add(usage.model);
};

const aggregateProviderTelemetry = (metrics, telemetry) => {
  const usage = telemetry?.usage || {};
  aggregateUsage(metrics, {
    inputTokens: usage.input_tokens ?? usage.prompt_tokens,
    cachedInputTokens: usage.cached_input_tokens ?? usage.prompt_tokens_details?.cached_tokens,
    cacheWriteTokens: usage.cache_write_tokens ?? usage.prompt_tokens_details?.cache_write_tokens,
    outputTokens: usage.output_tokens ?? usage.completion_tokens,
    reasoningTokens: usage.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens,
    totalTokens: usage.total_tokens,
    model: telemetry?.model,
  });
};

const buildBlueprint = ({ question, topic, difficulty }) => ({
  topic,
  concept: question.category || question.title || topic,
  answerFingerprint: question.correctAnswer,
  questionType: question.questionType,
  difficulty,
});

const deterministicGrounding = async ({ candidate, tenantId, userId }) => {
  const intendedMode = resolveGroundingMode({ questionType: candidate.questionType });
  const result = await verifyGroundingAgainstEvidence({
    questionText: candidate.questionText,
    correctAnswer: candidate.correctAnswer,
    questionType: candidate.questionType,
    passage: candidate.passage,
    groundingMode: intendedMode,
    evidenceChunks: candidate.retrievedChunksForValidation || [],
    tenantId,
    userId,
    // The existing verifier reports an escalation-required ambiguity. Batch
    // it later; do not make this deterministic pass call a provider.
    escalateFn: async () => null,
  });
  return { ...result, intendedMode, needsProvider: result.escalated === true };
};

const hasSameBatchSemanticDuplicate = (candidate, accepted) => {
  if (!Array.isArray(candidate.semanticEmbedding) || !candidate.semanticEmbedding.length) return false;
  const canonical = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const terms = (value) => new Set(canonical(value).split(' ').filter((word) => word.length > 2));
  const overlap = (left, right) => {
    const leftTerms = terms(left);
    const rightTerms = terms(right);
    let shared = 0;
    leftTerms.forEach((term) => { if (rightTerms.has(term)) shared += 1; });
    return shared / Math.max(leftTerms.size, rightTerms.size, 1);
  };
  return accepted.some((prior) =>
    Array.isArray(prior.semanticEmbedding)
    && cosineSimilarity(candidate.semanticEmbedding, prior.semanticEmbedding) >= sourceGroundedConfig.SAME_BATCH_SEMANTIC_DUPLICATE_THRESHOLD
    && overlap(candidate.questionText, prior.questionText) >= 0.92
    && canonical(candidate.correctAnswer) === canonical(prior.correctAnswer)
  );
};

const cleanAcceptedCandidate = ({ candidate, grounding, reservation, memoryResult }) => {
  const groundingMode = grounding.lowSupport
    ? GROUNDING_MODES.LOW_SUPPORT
    : grounding.groundingMode || grounding.intendedMode;
  const confidence = assessGroundingConfidence({
    score: grounding.score,
    verdict: grounding.verdict,
    groundingMode,
    evidenceChunks: candidate.retrievedChunksForValidation || [],
  });
  const { retrievedChunksForValidation, sourceSlot, semanticEmbedding, slotId, ...safeCandidate } = candidate;
  return {
    ...safeCandidate,
    // Internal only: the route uses this immutable application-owned ID to
    // recompute an exact continuation list after its final quality gates.
    // It is stripped before any active partial/result payload reaches a
    // browser or is persisted as a creator-facing question.
    __sourceGenerationSlotId: candidate.slotId,
    order: candidate.sourceSlot.ordinal,
    groundingVerdict: grounding.verdict,
    groundingMode,
    groundingConfidence: confidence.confidence,
    groundingBand: confidence.band,
    previousQuestionCheck: classifyRepeatRelationship({ questionText: candidate.questionText, repeatResult: memoryResult }),
    provenance: {
      ...(candidate.provenance || {}),
      noveltySignatures: {
        exact: reservation.exactSignature,
        near: reservation.nearSignature,
        blueprint: reservation.blueprintSignature,
      },
    },
  };
};

const emptyMetrics = () => ({
  providerGenerationCalls: 0,
  providerGroundingCalls: 0,
  embeddingCalls: 0,
  generatedCandidateCount: 0,
  // Count trace stages are intentionally separate from final acceptedCount.
  // They make a shortfall diagnosable without retaining question/source text.
  modelReturnedCount: 0,
  parsedCount: 0,
  schemaValidCount: 0,
  // New, unambiguous deduplication trace. `deduplicatedCount` remains as a
  // compatibility alias for historical dashboards but never substitutes for
  // these explicit before/rejected/after values.
  candidatesBeforeDedup: 0,
  duplicateRejectedCount: 0,
  candidatesAfterDedup: 0,
  deduplicatedCount: 0,
  groundingValidCount: 0,
  acceptedCount: 0,
  rejectedCount: 0,
  retryCount: 0,
  retrievalRefreshCount: 0,
  groundingDeterministicMs: 0,
  groundingProviderMs: 0,
  noveltyMs: 0,
  embeddingMs: 0,
  retryMs: 0,
  providerGenerationMs: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  models: new Set(),
});

// Exact slot generation replaces broad oversampling. It preserves strict
// source semantics, history/novelty reservations and bounded retries while
// sharing one already-authorized EvidencePlan across every shard and retry.
export const generatePlannedSourceGroundedQuestions = async ({
  tenantId,
  userId,
  generationRunId,
  topic,
  instructions,
  examTitle,
  difficulty,
  slotPlan,
  evidencePlan,
  chunksById,
  sourceIds = [],
  academicContext = {},
  frameworkContext = {},
  memoryPolicy = null,
  allowLowSupport = false,
  onVerifiedBatch = async () => {},
  onStage = async () => {},
  // Test seam only. Production uses the imported authoritative services;
  // deterministic fixtures can prove slot recovery without a provider call.
  dependencies = {},
}) => {
  const startedAt = now();
  const slots = [...(slotPlan?.slots || [])];
  const generateShard = dependencies.generateGroundedCandidatesForShard || generateGroundedCandidatesForShard;
  const checkDeterministicGrounding = dependencies.deterministicGrounding || deterministicGrounding;
  const checkAmbiguousGrounding = dependencies.verifyAmbiguousGroundingBatch || verifyAmbiguousGroundingBatch;
  const embedCandidates = dependencies.embedQuestionTexts || embedQuestionTexts;
  const checkRepeatPolicy = dependencies.evaluateQuestionRepeatPolicy || evaluateQuestionRepeatPolicy;
  const reserveCandidateNovelty = dependencies.reserveNovelty || reserveNovelty;
  const refreshEvidence = dependencies.refreshEvidenceBundlesForSlots || refreshEvidenceBundlesForSlots;
  const bundlesById = new Map((evidencePlan?.bundles || []).map((bundle) => [bundle.evidenceBundleId, bundle]));
  const metrics = emptyMetrics();
  const accepted = [];
  const acceptedBySlot = new Map();
  const rejectionReasons = {};
  const attemptsBySlot = new Map(slots.map((slot) => [slot.slotId, 0]));
  const batchTracker = createBatchNoveltyTracker();
  const slotDiagnostics = new Map(slots.map((slot) => [slot.slotId, {
    slotId: slot.slotId,
    questionType: slot.questionType,
    difficulty: slot.difficulty,
    evidenceBundle: Boolean((bundlesById.get(slot.evidenceBundleId)?.chunkIds || []).length),
    generationAttempts: 0,
    candidateProduced: false,
    groundingResult: null,
    noveltyResult: null,
    retryReasons: [],
    finalResult: 'PENDING',
    failureCategory: null,
    finalReason: null,
  }]));
  const failureBySlot = new Map();
  const recordSlotFailure = (slotId, rejectionReason) => {
    if (!slotId) return;
    reason(rejectionReasons, rejectionReason);
    failureBySlot.set(slotId, rejectionReason);
    const diagnostic = slotDiagnostics.get(slotId);
    if (diagnostic) {
      diagnostic.retryReasons.push(rejectionReason);
      diagnostic.finalReason = rejectionReason;
      diagnostic.failureCategory = categoryForRejectionReason(rejectionReason);
    }
  };
  const recordSlotAccepted = (slotId) => {
    failureBySlot.delete(slotId);
    const diagnostic = slotDiagnostics.get(slotId);
    if (diagnostic) {
      diagnostic.finalResult = 'ACCEPTED';
      diagnostic.failureCategory = null;
      diagnostic.finalReason = null;
    }
  };

  const initialShards = buildGenerationShards({ slots, evidenceBundlesById: bundlesById, chunksById });
  const budget = resolveScaledGenerationBudget({ requestedCount: slots.length, initialShardCount: initialShards.length });
  metrics.guardrailBudget = budget;

  const mergeTargetedEvidenceRefresh = async (refreshSlots) => {
    if (!refreshSlots.length || !sourceIds.length || metrics.retrievalRefreshCount >= budget.retrievalRefreshLimit) return false;
    const refreshed = await refreshEvidence({
      tenantId,
      userId,
      sourceIds,
      topic,
      instructions,
      slots: refreshSlots.map((slot) => ({ ...slot })),
      academicContext,
      frameworkContext,
    });
    const refreshedBySlot = new Map((refreshed.plan?.bundles || []).flatMap((bundle) => {
      const slotIds = Array.isArray(bundle?.slotIds) && bundle.slotIds.length ? bundle.slotIds : [bundle?.slotId];
      return slotIds.filter(Boolean).map((slotId) => [slotId, bundle]);
    }));
    let changed = false;
    for (const slot of refreshSlots) {
      const current = bundlesById.get(slot.evidenceBundleId);
      const replacement = refreshedBySlot.get(slot.slotId);
      if (!current || !replacement?.chunkIds?.length) continue;
      current.chunkIds = [...replacement.chunkIds];
      current.questionType = slot.questionType;
      replacement.chunkIds.forEach((id) => {
        const chunk = refreshed.chunksById?.get(String(id));
        if (chunk) chunksById.set(String(id), chunk);
      });
      const diagnostic = slotDiagnostics.get(slot.slotId);
      if (diagnostic) diagnostic.evidenceBundle = true;
      changed = true;
    }
    metrics.retrievalRefreshCount += 1;
    return changed;
  };

  let pending = slots.filter((slot) => (bundlesById.get(slot.evidenceBundleId)?.chunkIds || []).length > 0);
  const unsupportedSlots = slots.filter((slot) => !pending.includes(slot));
  unsupportedSlots.forEach((slot) => recordSlotFailure(slot.slotId, 'NO_EVIDENCE_BUNDLE'));
  if (unsupportedSlots.length) {
    await onStage('RETRIEVING_SOURCES', `Finding evidence for ${unsupportedSlots.length} remaining question${unsupportedSlots.length === 1 ? '' : 's'}`);
    await mergeTargetedEvidenceRefresh(unsupportedSlots);
    pending = slots.filter((slot) => !acceptedBySlot.has(slot.slotId) && (bundlesById.get(slot.evidenceBundleId)?.chunkIds || []).length > 0);
  }

  // Retrieval inventory vs what actually reaches the provider. Scanning many
  // candidate chunks locally is fine; sending hundreds of full chunks to Luna
  // is not — these two numbers are reported separately so that regression is
  // visible. Per-shard prompt volume is bounded by
  // MAX_GENERATION_SHARD_INPUT_TOKENS in buildGenerationShards.
  const selectedChunkIds = new Set();
  for (const bundle of evidencePlan?.bundles || []) {
    for (const id of bundle.chunkIds || []) selectedChunkIds.add(String(id));
  }
  metrics.retrievedCandidateChunkCount = chunksById?.size || 0;
  metrics.selectedEvidenceChunkCount = selectedChunkIds.size;
  metrics.providerEvidenceTokensEstimate = [...selectedChunkIds]
    .reduce((sum, id) => sum + Math.ceil(String(chunksById?.get(id)?.text || '').length / 4), 0);
  let firstVerifiedBatchMs = null;
  // Per-iteration generation telemetry so a multi-round run (e.g. the observed
  // "2+4+2+4" for a 6-slot request) is fully explainable: which slots ran in
  // each pass, how many shards, and WHY a second pass happened. IDs and the
  // dominant rejection-reason delta only — never question or source text.
  metrics.shardAttempts = [];
  let generationPass = 0;

  while (pending.length) {
    generationPass += 1;
    const rejectionsBefore = { ...rejectionReasons };
    if (metrics.providerGenerationCalls >= budget.generationProviderCallLimit) {
      pending.forEach((slot) => recordSlotFailure(slot.slotId, 'GENERATION_CALL_LIMIT_REACHED'));
      break;
    }
    if (metrics.generatedCandidateCount >= budget.candidateLimit) {
      pending.forEach((slot) => recordSlotFailure(slot.slotId, 'CANDIDATE_RATIO_LIMIT_REACHED'));
      break;
    }
    const shards = buildGenerationShards({ slots: pending, evidenceBundlesById: bundlesById, chunksById });
    if (!shards.length) break;
    await onStage('GENERATING', `Generating ${pending.length} planned question slots`);
    const shardStartedAt = now();
    const passSlotIds = pending.map((slot) => slot.slotId);
    const outcomes = await mapBounded(shards, sourceGroundedConfig.GENERATION_SHARD_CONCURRENCY_PER_JOB, async (shard) => {
      shard.slots.forEach((slot) => {
        attemptsBySlot.set(slot.slotId, (attemptsBySlot.get(slot.slotId) || 0) + 1);
        const diagnostic = slotDiagnostics.get(slot.slotId);
        if (diagnostic) diagnostic.generationAttempts = attemptsBySlot.get(slot.slotId);
      });
      return generateShard({
        tenantId, userId, topic, instructions, examTitle, difficulty, shard,
        evidenceBundlesById: bundlesById, chunksById,
        generationRunId,
        promptCacheKey: `xamigo-source-grounded:${String(tenantId)}:policy-v1`,
      });
    });
    metrics.retryMs += now() - shardStartedAt;
    metrics.providerGenerationCalls += outcomes.length;
    let passGeneratedCandidates = 0;
    outcomes.forEach((outcome) => {
      const outcomeCandidates = Number(outcome.generatedCandidateCount) || 0;
      passGeneratedCandidates += outcomeCandidates;
      metrics.generatedCandidateCount += outcomeCandidates;
      metrics.modelReturnedCount += outcomeCandidates;
      aggregateUsage(metrics, outcome.usage);
    });
    // `retryReason` is filled in at the end of the iteration once this pass's
    // rejections are known (INITIAL for pass 1).
    metrics.shardAttempts.push({
      pass: generationPass,
      shardCount: shards.length,
      slotCount: passSlotIds.length,
      slotIds: passSlotIds,
      shardSlotCounts: shards.map((shard) => shard.slots.length),
      generatedCandidateCount: passGeneratedCandidates,
      rejectionsBefore,
      retryReason: generationPass === 1 ? 'INITIAL' : null,
    });

    const candidates = outcomes.flatMap((outcome) => outcome.candidates || []);
    // `generateGroundedCandidatesForShard` returns only candidates that passed
    // its strict parser/schema contract; raw malformed entries are reflected
    // in generatedCandidateCount but cannot reach grounding or the browser.
    metrics.parsedCount += candidates.length;
    metrics.schemaValidCount += candidates.length;
    metrics.candidatesBeforeDedup += candidates.length;
    const failedSlotIds = new Set(outcomes.flatMap((outcome) => outcome.failedSlotIds || []));
    const candidateSlotIds = new Set(candidates.map((candidate) => candidate.slotId));
    candidates.forEach((candidate) => {
      const diagnostic = slotDiagnostics.get(candidate.slotId);
      if (diagnostic) diagnostic.candidateProduced = true;
    });
    outcomes.forEach((outcome) => {
      Object.entries(outcome.failedSlotReasons || {}).forEach(([slotId, failureReason]) => {
        if (!candidateSlotIds.has(slotId)) recordSlotFailure(slotId, failureReason || 'GENERATION_QUALITY_FAILURE');
      });
    });
    failedSlotIds.forEach((slotId) => {
      if (!candidateSlotIds.has(slotId) && !failureBySlot.has(slotId)) recordSlotFailure(slotId, 'GENERATION_QUALITY_FAILURE');
    });
    // Provider could theoretically omit usage; hard limits still apply to
    // call/candidate counts. Token limits are enforced when telemetry exists.
    if (metrics.inputTokens > sourceGroundedConfig.MAX_GENERATION_INPUT_TOKENS || metrics.outputTokens > sourceGroundedConfig.MAX_GENERATION_OUTPUT_TOKENS) {
      pending.forEach((slot) => recordSlotFailure(slot.slotId, 'TOKEN_LIMIT_REACHED'));
      break;
    }

    await onStage('VERIFYING_GROUNDING', 'Running deterministic grounding checks');
    const deterministicStartedAt = now();
    const groundingBySlot = new Map();
    for (const candidate of candidates) {
      // eslint-disable-next-line no-await-in-loop
      groundingBySlot.set(candidate.slotId, await checkDeterministicGrounding({ candidate, tenantId, userId }));
    }
    metrics.groundingDeterministicMs += now() - deterministicStartedAt;
    const ambiguous = candidates.filter((candidate) => groundingBySlot.get(candidate.slotId)?.needsProvider);
    if (ambiguous.length) {
      await onStage('VERIFYING_GROUNDING', `Batch-verifying ${ambiguous.length} ambiguous source-grounding checks`);
      const batchStartedAt = now();
      const batches = [];
      for (let index = 0; index < ambiguous.length; index += sourceGroundedConfig.MAX_AMBIGUOUS_GROUNDING_PER_BATCH) {
        batches.push(ambiguous.slice(index, index + sourceGroundedConfig.MAX_AMBIGUOUS_GROUNDING_PER_BATCH));
      }
      const availableVerificationCalls = Math.max(0, budget.groundingProviderCallLimit - metrics.providerGroundingCalls);
      const providerCheckedSlotIds = new Set();
      for (const batch of batches.slice(0, availableVerificationCalls)) {
        let verdicts;
        try {
          // eslint-disable-next-line no-await-in-loop
          verdicts = await checkAmbiguousGrounding({ candidates: batch, tenantId, userId, generationRunId });
        } catch (groundingError) {
          // A TECHNICAL grounding failure (invalid provider request, bad
          // parameter, provider misconfigured) is a code/config bug that will
          // fail identically on every candidate and every retry. Abort the
          // whole run NOW — do not let the outer `while (pending.length)` loop
          // start another full generation round against a known-broken
          // dependency (the "2+4+2+4" wasted-regeneration cascade).
          if (classifyGenerationError(groundingError) === GENERATION_FAILURE_CLASS.TECHNICAL) {
            metrics.groundingProviderMs += now() - batchStartedAt;
            throw groundingError;
          }
          // Non-technical (rate limit / transient / provider unavailable):
          // leave this batch's candidates ungrounded and stop calling the
          // provider for the rest of this iteration — existing behavior.
          metrics.groundingBatchErrors = (metrics.groundingBatchErrors || 0) + 1;
          break;
        }
        metrics.providerGroundingCalls += verdicts.providerCalls;
        aggregateProviderTelemetry(metrics, verdicts.telemetry);
        for (const candidate of batch) {
          providerCheckedSlotIds.add(candidate.slotId);
          const current = groundingBySlot.get(candidate.slotId);
          if (verdicts.decisions.get(candidate.slotId) === true) {
            groundingBySlot.set(candidate.slotId, { ...current, verdict: 'SUPPORTED', grounded: true, needsProvider: false });
          }
        }
      }
      const pendingVerificationSlotIds = ambiguous
        .filter((candidate) => !providerCheckedSlotIds.has(candidate.slotId) && groundingBySlot.get(candidate.slotId)?.needsProvider === true)
        .map((candidate) => candidate.slotId);
      if (pendingVerificationSlotIds.length) {
        metrics.pendingVerificationSlotIds = [...new Set([
          ...(metrics.pendingVerificationSlotIds || []),
          ...pendingVerificationSlotIds,
        ])];
        metrics.verificationBudgetExhaustedCount = (metrics.verificationBudgetExhaustedCount || 0) + pendingVerificationSlotIds.length;
      }
      metrics.groundingProviderMs += now() - batchStartedAt;
    }

    // One embedding request per candidate batch. The resulting vector is
    // reused for local semantic de-duplication and historical memory lookup.
    let embeddings = [];
    if (candidates.length) {
      const embeddingStartedAt = now();
      try {
        embeddings = await embedCandidates(candidates.map((candidate) => candidate.questionText), { tenantId, userId, feature: 'source_grounded_candidate_embedding_batch' });
        if (embeddings.length) metrics.embeddingCalls += 1;
      } catch {
        embeddings = [];
        metrics.embeddingFailures = (metrics.embeddingFailures || 0) + 1;
      } finally {
        metrics.embeddingMs += now() - embeddingStartedAt;
      }
    }
    candidates.forEach((candidate, index) => { candidate.semanticEmbedding = embeddings[index] || null; });

    await onStage('CHECKING_NOVELTY', 'Checking verified questions for duplicates and history');
    const acceptedThisBatch = [];
    for (const candidate of candidates.sort((left, right) => left.sourceSlot.ordinal - right.sourceSlot.ordinal)) {
      const grounding = groundingBySlot.get(candidate.slotId);
      const dependency = assessSourceDependency({
        questionType: candidate.questionType,
        questionText: candidate.questionText,
        passage: candidate.passage,
        evidenceChunks: candidate.retrievedChunksForValidation || [],
        requiresStimulus: Boolean(candidate.sourceSlot?.stimulusGroupId),
      });
      // A valid factual proposition can still be a shallow, source-optional
      // prompt. Medium/hard slots need at least a meaningful source anchor;
      // the type-aware grounding validator still owns factual truth/answers.
      const requiresStrongerDependency = ['medium', 'hard', 'ultra_hard'].includes(String(candidate.sourceSlot?.difficulty || difficulty || '').toLowerCase());
      if (isGenericPedagogicalFiller(candidate) || !dependency.valid || (requiresStrongerDependency && Number(dependency.score) < 0.5)) {
        recordSlotFailure(candidate.slotId, isGenericPedagogicalFiller(candidate) ? 'GENERIC_FILLER' : 'WEAK_SOURCE_DEPENDENCY');
        failedSlotIds.add(candidate.slotId);
        continue;
      }
      const difficultyFitness = assessPedagogicalDifficulty({
        questionType: candidate.questionType,
        questionText: candidate.questionText,
        difficulty: candidate.sourceSlot?.difficulty || difficulty,
      });
      if (!difficultyFitness.valid) {
        recordSlotFailure(candidate.slotId, difficultyFitness.reason || 'DIFFICULTY_MISMATCH');
        failedSlotIds.add(candidate.slotId);
        continue;
      }
      const deterministicPartial = grounding?.verdict === 'PARTIALLY_SUPPORTED';
      const acceptedGrounding = grounding?.verdict === 'SUPPORTED' || (allowLowSupport && deterministicPartial);
      if (!acceptedGrounding) {
        // A verifier-budget shortfall is a technical capacity outcome, never
        // evidence insufficiency. It remains explicit for terminal diagnostics.
        recordSlotFailure(candidate.slotId, grounding?.needsProvider ? 'VERIFICATION_BUDGET_EXHAUSTED' : 'NOT_GROUNDED');
        const diagnostic = slotDiagnostics.get(candidate.slotId);
        if (diagnostic) diagnostic.groundingResult = grounding?.needsProvider ? 'VERIFICATION_BUDGET_EXHAUSTED' : (grounding?.verdict || 'UNSUPPORTED');
        failedSlotIds.add(candidate.slotId);
        continue;
      }
      metrics.groundingValidCount += 1;
      const groundingDiagnostic = slotDiagnostics.get(candidate.slotId);
      if (groundingDiagnostic) groundingDiagnostic.groundingResult = grounding.verdict;
      grounding.lowSupport = allowLowSupport && deterministicPartial;
      if (batchTracker.isDuplicate(candidate) || hasSameBatchSemanticDuplicate(candidate, [...accepted, ...acceptedThisBatch])) {
        metrics.duplicateRejectedCount += 1;
        recordSlotFailure(candidate.slotId, 'DUPLICATE_BATCH');
        const diagnostic = slotDiagnostics.get(candidate.slotId);
        if (diagnostic) diagnostic.noveltyResult = 'DUPLICATE_BATCH';
        failedSlotIds.add(candidate.slotId);
        continue;
      }
      const noveltyStartedAt = now();
      const blueprint = buildBlueprint({ question: candidate, topic, difficulty });
      // eslint-disable-next-line no-await-in-loop
      const memory = await checkRepeatPolicy({
        tenantId, userId, question: candidate, blueprint, policy: memoryPolicy || undefined,
        semanticEmbedding: candidate.semanticEmbedding,
      });
      if ([REPEAT_POLICIES.BLOCK, REPEAT_POLICIES.REGENERATE].includes(memory.decision)) {
        metrics.duplicateRejectedCount += 1;
        const rejectionReason = memory.decision === REPEAT_POLICIES.BLOCK ? 'MEMORY_BLOCKED' : 'MEMORY_REGENERATE';
        recordSlotFailure(candidate.slotId, rejectionReason);
        const diagnostic = slotDiagnostics.get(candidate.slotId);
        if (diagnostic) diagnostic.noveltyResult = rejectionReason;
        failedSlotIds.add(candidate.slotId);
        metrics.noveltyMs += now() - noveltyStartedAt;
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const reservation = await reserveCandidateNovelty({ tenantId, question: candidate, blueprint, generationRunId });
      metrics.noveltyMs += now() - noveltyStartedAt;
      if (!reservation.novel) {
        metrics.duplicateRejectedCount += 1;
        recordSlotFailure(candidate.slotId, 'DUPLICATE_NOVELTY');
        const diagnostic = slotDiagnostics.get(candidate.slotId);
        if (diagnostic) diagnostic.noveltyResult = 'DUPLICATE_NOVELTY';
        failedSlotIds.add(candidate.slotId);
        continue;
      }
      metrics.candidatesAfterDedup += 1;
      // Legacy dashboard field: preserve its historical accepted-after-
      // novelty meaning while new dashboards use the explicit fields above.
      metrics.deduplicatedCount = metrics.candidatesAfterDedup;
      batchTracker.record(candidate);
      const acceptedCandidate = cleanAcceptedCandidate({ candidate, grounding, reservation, memoryResult: memory });
      accepted.push(acceptedCandidate);
      acceptedThisBatch.push({ ...candidate, semanticEmbedding: candidate.semanticEmbedding });
      acceptedBySlot.set(candidate.slotId, acceptedCandidate);
      recordSlotAccepted(candidate.slotId);
      failedSlotIds.delete(candidate.slotId);
    }

    if (acceptedThisBatch.length) {
      metrics.acceptedCount = accepted.length;
      if (firstVerifiedBatchMs === null) firstVerifiedBatchMs = now() - startedAt;
      // Durable-job caller persists only structurally/grounding/novelty
      // verified candidates. The final route still freezes user-facing
      // provenance from database-owned chunks before completion.
      // eslint-disable-next-line no-await-in-loop
      await onVerifiedBatch({ questions: accepted.map((question) => ({ ...question })), verifiedCount: accepted.length, requestedCount: slots.length });
    }

    let retryable = [...failedSlotIds]
      .map((slotId) => slots.find((slot) => slot.slotId === slotId))
      .filter(Boolean)
      .filter((slot) => (attemptsBySlot.get(slot.slotId) || 0) <= sourceGroundedConfig.MAX_RETRY_ATTEMPTS_PER_SLOT)
      .filter((slot) => categoryForRejectionReason(failureBySlot.get(slot.slotId)) !== SLOT_FAILURE_CATEGORIES.BUDGET_LIMIT_REACHED)
      .filter((slot) => categoryForRejectionReason(failureBySlot.get(slot.slotId)) !== SLOT_FAILURE_CATEGORIES.TECHNICAL_FAILURE);

    // A retry first changes construction against the same evidence. Only after
    // a second failed attempt do we spend one bounded, slot-only evidence
    // refresh. This includes repeated novelty rejection: retry guidance alone
    // changes framing, then a different authorized evidence bundle is sought
    // if one exists. Accepted slots are never refreshed or regenerated.
    const evidenceRefreshRetries = retryable.filter((slot) =>
      ['NOT_GROUNDED', 'WEAK_SOURCE_DEPENDENCY', 'DUPLICATE_BATCH', 'DUPLICATE_NOVELTY', 'MEMORY_REGENERATE']
        .includes(failureBySlot.get(slot.slotId))
      && (attemptsBySlot.get(slot.slotId) || 0) >= 2
      // A shared passage has already been materialized for an accepted child
      // in this group. Refreshing it for one failed child would silently
      // change that group’s source stimulus, so retry the exact slot against
      // its immutable bundle instead.
      && !slot.stimulusGroupId
    );
    if (evidenceRefreshRetries.length) {
      await onStage('RETRIEVING_SOURCES', `Refreshing evidence for ${evidenceRefreshRetries.length} remaining question${evidenceRefreshRetries.length === 1 ? '' : 's'}`);
      await mergeTargetedEvidenceRefresh(evidenceRefreshRetries);
    }
    retryable.forEach((slot) => {
      const retryReason = failureBySlot.get(slot.slotId) || 'UNKNOWN';
      slot.retryDirective = retryDirectiveForReason(retryReason);
      const diagnostic = slotDiagnostics.get(slot.slotId);
      if (diagnostic) diagnostic.finalResult = 'RETRYING';
    });
    metrics.retryCount += retryable.length;

    // Record why this pass rejected slots (drives the NEXT pass, if any).
    const currentAttempt = metrics.shardAttempts[metrics.shardAttempts.length - 1];
    if (currentAttempt) {
      const before = currentAttempt.rejectionsBefore || {};
      const delta = Object.entries(rejectionReasons)
        .map(([key, count]) => [key, count - (before[key] || 0)])
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
      currentAttempt.passRejections = Object.fromEntries(delta);
      currentAttempt.acceptedThisPass = acceptedThisBatch.length;
      currentAttempt.retryScheduledSlotCount = retryable.length;
      if (currentAttempt.pass > 1) currentAttempt.retryReason = delta[0]?.[0] || 'UNKNOWN';
      delete currentAttempt.rejectionsBefore;

      // Make the creator-facing progress message carry the real reason for a
      // retry pass, not just a percentage that appears to sit still for the
      // 30-60s a provider call can take. Truthful (uses the actual dominant
      // rejection reason this pass), never a fabricated/simulated detail.
      if (retryable.length > 0) {
        const reasonText = describeRejectionDelta(delta);
        // eslint-disable-next-line no-await-in-loop
        await onStage(
          'VERIFYING_GROUNDING',
          `${accepted.length}/${slots.length} verified — retrying ${retryable.length} question${retryable.length === 1 ? '' : 's'}${reasonText ? ` (${reasonText})` : ''}`,
        );
      }
    }

    pending = retryable;
    if (!pending.length) break;
  }

  const rejectedCount = Object.values(rejectionReasons).reduce((total, count) => total + count, 0);
  for (const slot of slots) {
    const diagnostic = slotDiagnostics.get(slot.slotId);
    if (!diagnostic || acceptedBySlot.has(slot.slotId)) continue;
    const finalReason = failureBySlot.get(slot.slotId)
      || (!(bundlesById.get(slot.evidenceBundleId)?.chunkIds || []).length ? 'NO_EVIDENCE_BUNDLE' : 'UNKNOWN');
    diagnostic.finalResult = 'FAILED';
    diagnostic.finalReason = finalReason;
    diagnostic.failureCategory = categoryForRejectionReason(finalReason);
  }
  const failureCategoryCounts = [...slotDiagnostics.values()]
    .filter((slot) => slot.failureCategory)
    .reduce((counts, slot) => ({
      ...counts,
      [slot.failureCategory]: (counts[slot.failureCategory] || 0) + 1,
    }), {});
  metrics.rejectedCount = rejectedCount;
  metrics.acceptedCount = accepted.length;
  metrics.slotDiagnostics = [...slotDiagnostics.values()];
  metrics.failureCategoryCounts = failureCategoryCounts;
  const totalMs = now() - startedAt;
  const candidateEfficiency = metrics.generatedCandidateCount
    ? Number((accepted.length / metrics.generatedCandidateCount).toFixed(4))
    : 0;
  const cacheDenominator = metrics.inputTokens || 0;
  const cacheHitRate = cacheDenominator ? Number((metrics.cachedInputTokens / cacheDenominator).toFixed(4)) : null;
  const models = [...metrics.models];
  // Mixed-model grounding runs do not attribute token buckets by model yet;
  // report cost as unavailable instead of multiplying one token total by each
  // rate. A single configured model receives an honest derived estimate.
  const pricingConfigured = models.length === 1 && isModelPricingConfigured(models[0]);
  const estimatedRunCost = pricingConfigured ? estimateCostUsd({
    model: models[0],
    promptTokens: metrics.inputTokens,
    completionTokens: metrics.outputTokens,
  }) : null;
  const requestedDistribution = Object.fromEntries((slotPlan?.distribution || []).map((entry) => [entry.questionType, entry.count]));
  const fulfilledDistribution = accepted.reduce((out, question) => ({
    ...out,
    [question.questionType]: (out[question.questionType] || 0) + 1,
  }), {});
  const missingSlots = slots.filter((slot) => !acceptedBySlot.has(slot.slotId));
  const missingDistribution = missingSlots.reduce((out, slot) => ({
    ...out,
    [slot.questionType]: (out[slot.questionType] || 0) + 1,
  }), {});
  return {
    questions: accepted.sort((left, right) => left.order - right.order),
    acceptedCount: accepted.length,
    rejectedCount,
    rejectionReasons,
    failureCategoryCounts,
    requestedDistribution,
    generatedDistribution: fulfilledDistribution,
    fulfilledDistribution,
    missingDistribution,
    missingSlotIds: missingSlots.map((slot) => slot.slotId),
    metrics: {
      ...metrics,
      models,
      totalMs,
      timeToFirstVerifiedBatchMs: firstVerifiedBatchMs,
      candidateEfficiency,
      cacheHitRate,
      providerCallsPerQuestion: accepted.length ? Number(((metrics.providerGenerationCalls + metrics.providerGroundingCalls) / accepted.length).toFixed(4)) : null,
      inputTokensPerAcceptedQuestion: accepted.length ? Number((metrics.inputTokens / accepted.length).toFixed(2)) : null,
      outputTokensPerAcceptedQuestion: accepted.length ? Number((metrics.outputTokens / accepted.length).toFixed(2)) : null,
      totalTokensPerAcceptedQuestion: accepted.length ? Number((metrics.totalTokens / accepted.length).toFixed(2)) : null,
      millisecondsPerAcceptedQuestion: accepted.length ? Number((totalMs / accepted.length).toFixed(2)) : null,
      estimatedRunCost,
      estimatedProviderCostPerAcceptedQuestion: estimatedRunCost !== null && accepted.length
        ? Number((estimatedRunCost / accepted.length).toFixed(6))
        : null,
      pricingConfigured,
      // Retry/aggregate fields overlap with one another and are intentionally
      // excluded from this serial timing sum. The remainder is explicit
      // orchestration/queue/serialization overhead rather than hidden time.
      unaccountedMs: Math.max(0, totalMs - (
        (metrics.providerGenerationMs || 0)
        + (metrics.groundingDeterministicMs || 0)
        + (metrics.groundingProviderMs || 0)
        + (metrics.noveltyMs || 0)
        + (metrics.embeddingMs || 0)
      )),
    },
  };
};

export const scalableGenerationInternals = Object.freeze({ mapBounded, emptyMetrics, hasSameBatchSemanticDuplicate, aggregateProviderTelemetry });

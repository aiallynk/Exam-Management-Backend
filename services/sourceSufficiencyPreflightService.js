import ContextSource from '../models/ContextSource.js';
import { buildGenerationContext, CONTEXT_MODES } from './generationContextOrchestrator.js';
import { assertContentSourcesSelectable, ContentLibraryError } from './contentLibraryService.js';
import { normalizeQuestionType } from '../utils/questionTypeRegistry.js';
import { countTypeSpecificEvidenceCandidates } from './sourceGroundingContract.js';
import { planQuestionSlots } from './generationSlotPlannerService.js';
import { getOrCreateEvidencePlan, summarizeScalableEvidencePlan } from './evidencePlanService.js';
import { assertSourceStimulusResponseTypes, normalizeSourceStimulusPlan } from './sourceStimulusService.js';

// A bounded, retrieval-only check used before a creator starts a durable
// grounded-generation job. It reuses the same source resolution, embedding,
// academic visibility and top-K retrieval path as generation, but never calls
// the question model, grounding verifier or novelty service.

const unique = (values = []) => [...new Set((values || []).map(String).filter(Boolean))];

const requestedTypeCounts = (questionTypes = [], distribution = []) => {
  const fromDistribution = (Array.isArray(distribution) ? distribution : [])
    .map((item) => ({ type: normalizeQuestionType(item?.type), count: Math.max(0, Number.parseInt(item?.count, 10) || 0) }))
    .filter((item) => item.type && item.count > 0);
  if (fromDistribution.length) return fromDistribution;
  return unique((questionTypes || []).map(normalizeQuestionType)).map((type) => ({ type, count: null }));
};

export const buildSufficiencyDiagnostics = ({
  selectedSourceCount = 0,
  relevantSourceIds = [],
  relevantChunkCount = 0,
  requestedCount = 0,
  requestedTypes = [],
  retrievedChunks = [],
  contextShortfall = null,
  timings = {},
  plannedSlotCoverage = null,
} = {}) => {
  const requested = Math.max(0, Number(requestedCount) || 0);
  const relevantSources = unique(relevantSourceIds);
  const chunks = Math.max(0, Number(relevantChunkCount) || 0);
  let coverageBand = 'INSUFFICIENT';
  if (chunks > 0 && chunks < Math.max(2, Math.ceil(requested / 2))) coverageBand = 'LIMITED';
  else if (chunks >= Math.max(2, Math.ceil(requested / 2)) && chunks < Math.max(4, requested)) coverageBand = 'MODERATE';
  else if (chunks >= Math.max(4, requested)) coverageBand = 'STRONG';

  const gaps = [];
  if (!selectedSourceCount) gaps.push({ code: 'NO_SELECTED_SOURCES', message: 'No approved AI-ready source was available for this request.' });
  if (contextShortfall?.reason === 'NO_READY_SOURCES') gaps.push({ code: 'NO_READY_SOURCES', message: 'The selected material is not AI-ready yet.' });
  if (!chunks && selectedSourceCount) gaps.push({ code: 'NO_RELEVANT_CHUNKS', message: 'No relevant indexed evidence was found for this topic or request.' });
  if (chunks > 0 && coverageBand === 'LIMITED') gaps.push({ code: 'LIMITED_EVIDENCE', message: 'Only a small amount of relevant evidence was found; some requested coverage may be thin.' });

  const likelySupportableTypes = requestedTypes.map((item) => {
    const evidenceCandidates = countTypeSpecificEvidenceCandidates({ questionType: item.type, chunks: retrievedChunks });
    const requestedForType = Math.max(1, Number(item.count) || 1);
    const supportBand = evidenceCandidates === 0
      ? 'INSUFFICIENT'
      : evidenceCandidates < Math.min(2, requestedForType)
        ? 'LIMITED'
        : 'LIKELY_SUPPORTABLE';
    return {
      type: item.type,
      requestedCount: item.count,
      evidenceCandidates,
      supportBand,
      // This deliberately says only that type-appropriate candidates exist,
      // never that the requested count is guaranteed after validation.
      likelySupportable: supportBand === 'LIKELY_SUPPORTABLE',
      reason: supportBand === 'INSUFFICIENT'
        ? 'No type-appropriate source evidence candidate was found.'
        : supportBand === 'LIMITED'
          ? `${evidenceCandidates} type-appropriate evidence candidate${evidenceCandidates === 1 ? '' : 's'} found; coverage is limited.`
          : `${evidenceCandidates} type-appropriate evidence candidate${evidenceCandidates === 1 ? '' : 's'} found; final grounding and novelty still decide.`,
    };
  });

  return {
    sourcesSelected: Math.max(0, Number(selectedSourceCount) || 0),
    sourcesRelevant: relevantSources.length,
    chunksRelevant: chunks,
    coverageBand,
    coverageConfidence: coverageBand === 'STRONG' ? 'HIGH' : coverageBand === 'MODERATE' ? 'MEDIUM' : coverageBand === 'LIMITED' ? 'LOW' : 'NONE',
    requestedQuestionTypes: likelySupportableTypes,
    // Per-slot plan coverage is more useful than a raw chunk count for a
    // creator deciding whether to spend a Strict Source generation credit.
    // It remains a retrieval estimate, never a promise that final grounding
    // or novelty will accept every slot.
    plannedSlotCoverage: plannedSlotCoverage && typeof plannedSlotCoverage === 'object'
      ? {
        planned: requested,
        strong: Math.max(0, Number(plannedSlotCoverage.strong) || 0),
        limited: Math.max(0, Number(plannedSlotCoverage.limited) || 0),
        unsupported: Math.max(0, Number(plannedSlotCoverage.unsupported) || 0),
        byType: plannedSlotCoverage.byType || {},
      }
      : null,
    gaps,
    strictSourceWarning: coverageBand === 'INSUFFICIENT' || coverageBand === 'LIMITED'
      ? {
          code: coverageBand === 'INSUFFICIENT' ? 'STRICT_EVIDENCE_INSUFFICIENT' : 'STRICT_EVIDENCE_LIMITED',
          message: coverageBand === 'INSUFFICIENT'
            ? 'Strict source generation will fail closed because no sufficient relevant evidence was found.'
            : 'Strict source generation may return fewer questions because the retrieved evidence is limited.',
        }
      : null,
    performance: {
      sourceResolutionMs: Number(timings.sourceResolutionMs) || 0,
      embeddingMs: Number(timings.embeddingMs) || 0,
      retrievalMs: Number(timings.retrievalMs) || 0,
      totalMs: Number(timings.totalMs) || 0,
    },
  };
};

export const runSourceSufficiencyPreflight = async ({ user, payload = {} }) => {
  const contextMode = String(payload.contextMode || CONTEXT_MODES.SELECTED_CONTEXT).toUpperCase();
  if (![CONTEXT_MODES.AUTO_CONTEXT, CONTEXT_MODES.SELECTED_CONTEXT, CONTEXT_MODES.STRICT_SOURCE].includes(contextMode)) {
    throw new ContentLibraryError(400, 'A source-grounded context mode is required for source sufficiency preflight.', 'CONTEXT_MODE_REQUIRED');
  }

  const context = await buildGenerationContext({
    user,
    creationMode: payload.creationMode || 'STANDARD',
    academicContext: payload.academicContext || {},
    assessmentPurpose: payload.assessmentPurpose || null,
    resolvedSpecification: payload.resolvedSpecification || null,
    topic: payload.topic || '',
    questionBlueprint: { questionTypes: payload.questionTypes || [] },
    selectedLibraryResourceIds: payload.libraryResourceIds || [],
    selectedContextSourceIds: payload.contextSourceIds || [],
    contextMode,
    creatorInstructions: payload.instructions || '',
    instructions: payload.instructions || '',
    // Preflight shares the generation EvidencePlan rather than doing a
    // generic retrieval that generation would immediately repeat.
    deferEvidenceRetrieval: true,
  });

  const sourceIds = unique(context.selectedContextSourceIds || []);
  const sources = sourceIds.length
    ? await ContextSource.find({ tenantId: user.tenantId, _id: { $in: sourceIds }, status: 'READY' })
      .select('_id createdBy isLibraryItem visibility academicScope libraryResourceId')
      .lean()
    : [];
  if (sources.length !== sourceIds.length) {
    throw new ContentLibraryError(403, 'One or more selected sources are unavailable, still processing, or not authorized for this tenant.', 'SOURCE_NOT_READY');
  }
  await assertContentSourcesSelectable(user, sources);

  const requestedCount = Math.max(0, Number.parseInt(payload.count, 10) || 0);
  const sourceStimulusPlan = normalizeSourceStimulusPlan({
    sourceStimulus: payload.sourceStimulus,
    targetCount: requestedCount,
  });
  if (sourceStimulusPlan.enabled) assertSourceStimulusResponseTypes(payload.questionTypes || []);
  const slots = requestedCount
    ? planQuestionSlots({
      targetCount: requestedCount,
      questionTypes: payload.questionTypes || [],
      questionTypeDistribution: payload.questionTypeDistribution || [],
      difficulty: payload.difficulty || 'medium',
      sourceStimulus: sourceStimulusPlan,
    }).slots
    : [];
  const evidence = await getOrCreateEvidencePlan({
    tenantId: user.tenantId,
    userId: user._id,
    sourceIds,
    topic: payload.topic || '',
    instructions: payload.instructions || '',
    slots,
    academicContext: payload.academicContext || {},
    frameworkContext: payload.resolvedSpecification?.framework || {},
  });
  const evidenceSummary = summarizeScalableEvidencePlan(evidence.plan);

  return {
    contextMode,
    ...buildSufficiencyDiagnostics({
      selectedSourceCount: sourceIds.length,
      relevantSourceIds: evidence.chunks.map((chunk) => chunk.sourceId),
      relevantChunkCount: evidence.chunks.length,
      requestedCount: payload.count,
      requestedTypes: requestedTypeCounts(payload.questionTypes, payload.questionTypeDistribution),
      retrievedChunks: evidence.chunks,
      contextShortfall: context.contextShortfall,
      timings: {
        ...(context.performance || {}),
        embeddingMs: evidence.metrics.queryEmbeddingMs,
        retrievalMs: evidence.metrics.retrievalMs,
        totalMs: evidence.metrics.evidencePlanningMs,
      },
      plannedSlotCoverage: evidenceSummary.slotCoverage,
    }),
    // Opaque cache identity only: browser never receives chunks or source
    // content. Generation re-authorizes and verifies source versions before
    // it reuses this tenant-scoped plan.
    evidencePlan: evidenceSummary,
  };
};

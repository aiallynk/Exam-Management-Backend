import AIGenerationRun from '../../models/AIGenerationRun.js';
import User from '../../models/User.js';
import { NonRetryableJobError } from './jobErrors.js';
import { classifyGenerationError, generationErrorCodeFor, GENERATION_FAILURE_CLASS } from './generationFailureClassification.js';
import { commitRunQuota } from '../questionQuotaLedgerService.js';
import { applyRunProviderTelemetry, buildGenerationCountTelemetry, buildGenerationTimingBreakdown } from '../generationRunTelemetryService.js';
import { summarizeRejectionReasons } from '../scalableSourceGroundedGenerationService.js';
import {
  QUESTION_GENERATION_RUN_STATUS,
  isPartialSuccessStatus,
  isTerminalQuestionGenerationRunStatus,
} from '../questionGenerationRunStatusService.js';
import { planQuestionSlots } from '../generationSlotPlannerService.js';

const terminalStatuses = { has: isTerminalQuestionGenerationRunStatus };

// Aggregate real provider telemetry onto the run and commit the creator
// question allowance exactly once. Never throws — accounting must not turn a
// delivered result into a failure.
const finalizeRunAccounting = async (run, { classification = null } = {}) => {
  try {
    await applyRunProviderTelemetry(run);
    await run.save();
  } catch (error) {
    console.warn('[question-generation] telemetry aggregation failed:', error?.message || error);
  }
  try {
    return await commitRunQuota(run, { classification });
  } catch (error) {
    console.warn('[question-generation] quota commit failed:', error?.message || error);
    return null;
  }
};

const capturedResponse = () => {
  const response = {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return payload; },
  };
  return response;
};

const failureMessage = (payload, fallback) =>
  payload?.error || payload?.errors?.[0]?.msg || fallback;

// A `res.status(4xx).json(payload)` reply from generateQuestionsController is
// ALWAYS this backend's own request/business-rule validation (missing field,
// "at most 10 sources", a plan/quota limit, an invalid content type, an
// authorization/capability check, ...). It is never how an AI-provider
// failure surfaces — a genuine provider/schema/parameter fault always THROWS
// and is handled separately via classifyGenerationError() on the real error
// object. Exported + pure so a regression here (an ordinary validation 400
// mislabeled as an AI "configuration error") is caught by `npm test`, not by
// a confused user report.
export const classifyValidationResponse = (payload = {}) => {
  const code = payload?.code || '';
  const isKnownTechnicalCode = /SCHEMA|TECHNICAL|MISCONFIG|NOT_CONFIGURED/i.test(code);
  return {
    classification: isKnownTechnicalCode ? GENERATION_FAILURE_CLASS.TECHNICAL : null,
    errorCode: code || (isKnownTechnicalCode ? null : 'GENERATION_REQUEST_INVALID'),
    isKnownTechnicalCode,
  };
};

// The controller owns generation and validation, but the durable-job boundary
// owns the terminal promise made to the creator: a completed run contains the
// requested number of reviewable questions. Strict Source is the sole
// exception, and only when it retains an exact missing-slot plan for an honest
// bounded continuation. Keep this pure so a status regression is testable
// without Mongo, Redis, or a provider.
export const resolveTerminalQuestionGenerationContract = ({ run = {}, payload = {} } = {}) => {
  const requestedCount = Math.max(0, Number(run.requestedCount) || 0);
  const deliveredCount = Array.isArray(payload?.questions) ? payload.questions.length : 0;
  const sourceGrounded = String(run.generationMode || '').toUpperCase() === 'SOURCE_GROUNDED';
  const strictSource = String(run.requestPayload?.contextMode || '').toUpperCase() === 'STRICT_SOURCE';
  const sourceResult = payload?.sourceGrounded || {};
  const missingSlotIds = Array.isArray(sourceResult.missingSlotIds)
    ? [...new Set(sourceResult.missingSlotIds.map(String).filter(Boolean))]
    : [];
  const shortfall = deliveredCount !== requestedCount || sourceResult.fulfilled === false;

  if (!shortfall) {
    return { status: 'COMPLETED', deliveredCount, requestedCount, missingSlotIds, errorCode: '', classification: null };
  }
  if (sourceGrounded && deliveredCount > 0) {
    return {
      status: QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS,
      deliveredCount,
      requestedCount,
      missingSlotIds,
      // A partial delivery is chargeable from the exact delivered count. Do
      // not call it TECHNICAL merely because it is short; source/budget
      // diagnostics remain in payload.sourceGrounded for the creator.
      errorCode: strictSource ? 'GENERATION_SOURCE_INSUFFICIENT' : 'GENERATION_PARTIAL_DELIVERY',
      classification: null,
    };
  }
  if (sourceGrounded && strictSource) {
    return {
      status: 'FAILED', deliveredCount, requestedCount, missingSlotIds,
      errorCode: 'GENERATION_SOURCE_INSUFFICIENT',
      classification: GENERATION_FAILURE_CLASS.SOURCE_INSUFFICIENCY,
    };
  }
  return {
    status: 'FAILED', deliveredCount, requestedCount, missingSlotIds,
    errorCode: 'GENERATION_COUNT_CONTRACT_FAILED',
    classification: GENERATION_FAILURE_CLASS.TECHNICAL,
  };
};

// If a provider/worker error happens after safe candidates have already been
// durably checkpointed, preserve that reviewable subset. The checkpoint has
// passed structural, grounding and novelty gates; it is still not a final
// paper, and its original slot plan is reconstructed server-side for an exact
// continuation. This is intentionally pure so crash recovery is testable.
export const buildPartialSuccessFromCheckpoint = ({ run = {}, errorCode = '' } = {}) => {
  const checkpoint = run?.partialResultPayload;
  const questions = Array.isArray(checkpoint?.questions) ? checkpoint.questions : [];
  if (String(run?.generationMode || '').toUpperCase() !== 'SOURCE_GROUNDED' || !questions.length) return null;
  const request = run?.requestPayload || {};
  let slots = [];
  try {
    slots = planQuestionSlots({
      targetCount: Number(run?.requestedCount) || Number(request.count) || 0,
      questionTypes: request.questionTypes || [],
      questionTypeDistribution: request.questionTypeDistribution || [],
      difficulty: request.difficulty || 'medium',
      sourceStimulus: request.sourceStimulus || null,
    }).slots;
  } catch {
    return null;
  }
  const deliveredSlotIds = new Set(questions.map((question) => String(question?.generationSlotId || '')).filter(Boolean));
  const missingSlots = slots.filter((slot) => !deliveredSlotIds.has(String(slot.slotId)));
  const fulfilledDistribution = questions.reduce((counts, question) => {
    const type = String(question?.questionType || '').trim();
    if (type) counts[type] = (counts[type] || 0) + 1;
    return counts;
  }, {});
  return {
    ...checkpoint,
    sourceGrounded: {
      ...(checkpoint.sourceGrounded || {}),
      requestedCount: Number(run?.requestedCount) || slots.length,
      acceptedCount: questions.length,
      fulfilled: false,
      fulfilledDistribution,
      missingSlotIds: missingSlots.map((slot) => slot.slotId),
      missingDistribution: missingSlots.reduce((counts, slot) => ({
        ...counts,
        [slot.questionType]: (counts[slot.questionType] || 0) + 1,
      }), {}),
      failedSlots: missingSlots.map((slot) => ({
        slotId: slot.slotId,
        questionType: slot.questionType,
        difficulty: slot.difficulty,
        failureCategory: 'TECHNICAL_FAILURE',
        finalReason: errorCode || 'GENERATION_INTERRUPTED_AFTER_CHECKPOINT',
      })),
    },
  };
};

// The controller is imported lazily to avoid a startup cycle: routes/ai uses
// the dispatcher to enqueue work, while the worker reuses that exact
// controller so authorization, source selection, usage accounting and the
// legacy generation contract cannot drift.
export const executeQuestionGenerationJob = async ({ tenantId, generationRunId, userId, jobId, onProgress = async () => {} }) => {
  const run = await AIGenerationRun.findOne({ _id: generationRunId, tenantId }).select('+requestPayload +evidencePlanSnapshot +continuation +partialResultPayload');
  if (!run) throw new NonRetryableJobError('Question-generation run was not found.', 'GENERATION_RUN_NOT_FOUND');
  if (terminalStatuses.has(run.status)) return run.resultPayload || { runId: String(run._id), status: run.status };

  const user = await User.findOne({ _id: userId, tenantId }).lean();
  if (!user) throw new NonRetryableJobError('The creator no longer has access to this tenant.', 'GENERATION_CREATOR_UNAVAILABLE');

  const started = Date.now();
  run.jobId = jobId || run.jobId;
  run.status = 'PREPARING_CONTEXT';
  run.progress = 0;
  run.progressStage = 'PREPARING_CONTEXT';
  run.progressMessage = 'Validating source access and preparing context';
  // The schema's legacy default represents synchronous-run creation time;
  // queued jobs reset it when a worker actually starts so queue wait and
  // execution latency are not conflated.
  run.startedAt = new Date();
  run.performance = {
    ...(run.performance || {}),
    queueWaitMs: Math.max(0, Date.now() - new Date(run.createdAt).getTime()),
    // Legacy alias retained for historical readers.
    queueDelayMs: Math.max(0, Date.now() - new Date(run.createdAt).getTime()),
  };
  await run.save();
  await onProgress(0, run.progressMessage);

  const { generateQuestionsController } = await import('../../routes/ai.js');
  const response = capturedResponse();
  let forwardedError = null;
  await generateQuestionsController(
    { body: run.requestPayload || {}, user, generationRun: run },
    response,
    (error) => { forwardedError = error; }
  );
  if (forwardedError) {
    const classification = classifyGenerationError(forwardedError);
    const recoveredPartial = buildPartialSuccessFromCheckpoint({ run, errorCode: generationErrorCodeFor(classification, forwardedError) });
    if (recoveredPartial) {
      run.status = QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS;
      run.resultPayload = recoveredPartial;
      run.acceptedCount = recoveredPartial.questions.length;
      run.errorMessage = '';
      run.errorCode = generationErrorCodeFor(classification, forwardedError);
      run.progress = 100;
      run.progressStage = QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS;
      run.progressMessage = `Delivered ${run.acceptedCount} of ${run.requestedCount} verified questions before generation stopped. You can retry only the remaining slots.`;
      run.activeRequestHash = undefined;
      run.completedAt = new Date();
      run.performance = { ...(run.performance || {}), totalMs: Date.now() - started };
      await run.save();
      // The delivered checkpoint, not the later technical interruption, owns
      // quota accounting. This preserves exactly-once 6-of-8 charging.
      await finalizeRunAccounting(run, { classification: null });
      await onProgress(100, run.progressMessage);
      return { runId: String(run._id), status: run.status, questionCount: run.acceptedCount };
    }
    run.status = 'FAILED';
    run.errorMessage = forwardedError?.message || 'Question generation failed.';
    run.errorCode = generationErrorCodeFor(classification, forwardedError);
    run.progress = 100;
    run.progressStage = 'FAILED';
    run.progressMessage = classification === GENERATION_FAILURE_CLASS.TECHNICAL
      ? 'Question generation could not start because the AI generation service is misconfigured. No question quota was charged.'
      : run.errorMessage;
    run.activeRequestHash = undefined;
    run.completedAt = new Date();
    run.performance = { ...(run.performance || {}), totalMs: Date.now() - started };
    await run.save();
    await finalizeRunAccounting(run, { classification });
    // A technical/config failure must not be retried by BullMQ (it will fail
    // identically) and must not trigger topic fallback.
    if (classification === GENERATION_FAILURE_CLASS.TECHNICAL) {
      throw new NonRetryableJobError(run.errorMessage, run.errorCode);
    }
    throw forwardedError;
  }

  if (response.statusCode >= 400) {
    const { classification, errorCode, isKnownTechnicalCode } = classifyValidationResponse(response.payload);
    run.status = 'FAILED';
    run.errorMessage = failureMessage(response.payload, 'Question generation failed.');
    run.errorCode = errorCode || (isKnownTechnicalCode ? generationErrorCodeFor(classification, null) : 'GENERATION_REQUEST_INVALID');
    run.progress = 100;
    run.progressStage = 'FAILED';
    run.progressMessage = run.errorMessage;
    run.activeRequestHash = undefined;
    run.completedAt = new Date();
    run.performance = { ...(run.performance || {}), totalMs: Date.now() - started };
    await run.save();
    await finalizeRunAccounting(run, { classification });
    throw new NonRetryableJobError(run.errorMessage, run.errorCode);
  }

  const resultContract = resolveTerminalQuestionGenerationContract({ run, payload: response.payload });
  const persistenceStartedAt = Date.now();
  run.status = 'SAVING';
  // Generation/grounding/novelty are already fully done here — only DB
  // persistence remains, so this is genuinely near-complete, not an unknown
  // middle stage. Never regress a verified-count percentage back to 0.
  run.progress = Math.max(Number(run.progress) || 0, 96);
  run.progressStage = 'SAVING';
  run.progressMessage = 'Saving generated questions for review';
  await run.save();
  await onProgress(run.progress, run.progressMessage);

  run.status = resultContract.status;
  run.progress = 100;
  run.progressStage = run.status;
  if (isPartialSuccessStatus(run.status)) {
    // Truthful, specific reason instead of a generic "partially completed" —
    // directly answers "why did I only get N of M" without digging into logs.
    const sourceGrounded = response.payload?.sourceGrounded || {};
    const deliveredCount = Array.isArray(response.payload?.questions) ? response.payload.questions.length : 0;
    const reasonSummary = summarizeRejectionReasons(sourceGrounded.rejectionReasons);
    run.progressMessage = `Delivered ${deliveredCount} of ${run.requestedCount} requested — ${
      reasonSummary || 'the remaining slots could not be verified against your selected sources'
    }. You can generate the rest separately.`;
  } else if (run.status === 'COMPLETED') {
    run.progressMessage = 'Questions are ready to review';
  } else if (resultContract.errorCode === 'GENERATION_SOURCE_INSUFFICIENT') {
    run.progressMessage = 'The selected sources could not support the requested question count. No incomplete paper was released.';
  } else {
    run.progressMessage = 'Question generation did not meet the requested count. No incomplete paper was released.';
  }
  run.resultPayload = response.payload || {};
  run.activeRequestHash = undefined;
  run.completedAt = new Date();
  run.performance = {
    ...(run.performance || {}),
    persistenceMs: Date.now() - persistenceStartedAt,
    totalMs: Date.now() - started,
  };
  // The final gated payload is what the educator actually receives — it is the
  // authoritative count for the creator allowance (grounded + any accepted
  // supplement, after the final quality gate). Fall back to the
  // orchestrator-set acceptedCount only if the payload has no question array.
  const deliveredCount = Array.isArray(response.payload?.questions)
    ? response.payload.questions.length
    : Number(run.acceptedCount) || 0;
  run.acceptedCount = deliveredCount;
  run.errorCode = resultContract.status === 'COMPLETED' || isPartialSuccessStatus(resultContract.status)
    ? ''
    : resultContract.errorCode;
  run.errorMessage = resultContract.status === 'FAILED'
    ? run.progressMessage
    : '';
  run.performance = {
    ...(run.performance || {}),
    countTelemetry: buildGenerationCountTelemetry({
      requestedCount: run.requestedCount,
      resultPayload: response.payload,
      performance: run.performance,
      generationMode: run.generationMode,
    }),
    ...buildGenerationTimingBreakdown(run.performance || {}),
  };
  await run.save();
  await finalizeRunAccounting(run, { classification: resultContract.classification });
  if (process.env.NODE_ENV !== 'production') {
    // Identifiers/counts/timings only: source text and prompts never enter
    // operational logs.
    console.info('[Question Generation Performance]', JSON.stringify({
      runId: String(run._id), tenantId: String(tenantId), status: run.status,
      sourceCount: run.performance?.sourceCount || 0,
      requestedQuestionCount: run.performance?.requestedQuestionCount || run.requestedCount,
      ...run.performance,
    }));
  }
  await onProgress(100, run.progressMessage);
  return { runId: String(run._id), status: run.status, questionCount: Array.isArray(response.payload?.questions) ? response.payload.questions.length : 0 };
};

export const markQuestionGenerationPermanentlyFailed = async ({ tenantId, generationRunId, error }) => {
  const run = await AIGenerationRun.findOne({ _id: generationRunId, tenantId });
  if (!run || terminalStatuses.has(run.status)) return;
  const classification = classifyGenerationError(error);
  run.status = 'FAILED';
  run.progress = 100;
  run.progressStage = 'FAILED';
  run.errorMessage = error?.message || 'Question generation failed after retries.';
  run.errorCode = error?.code || generationErrorCodeFor(classification, error);
  run.progressMessage = run.errorMessage;
  run.activeRequestHash = undefined;
  run.completedAt = new Date();
  run.performance = { ...(run.performance || {}), totalMs: run.startedAt ? Date.now() - new Date(run.startedAt).getTime() : undefined };
  await run.save();
  // A run that never delivered questions charges zero, regardless of how many
  // provider calls/retries it made.
  await finalizeRunAccounting(run, { classification });
};

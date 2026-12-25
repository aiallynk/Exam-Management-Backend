import config from '../../config/env.js';
import { AI_OPERATIONS, AIEngineError, AI_ERROR_CODES, isNonRetryableProviderError } from './aiOperations.js';
import { getProviderForOperation } from './providerRegistry.js';
import { getEffectiveRuntimeSettings } from './aiConfigService.js';
import { trackAITokenUsage } from '../aiTokenUsageService.js';
import { getRequestContext } from '../../middleware/requestContext.js';

const normalizeProviderError = (error, { operation, providerId }) => {
  const message = String(error?.message || 'AI provider request failed.');
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  const base = { operation, provider: providerId, cause: error, status: Number.isFinite(status) ? status : undefined };
  // Non-retryable client errors first — a malformed request or bad strict
  // schema is a code/config bug, not a transient provider condition.
  if (isNonRetryableProviderError(error) && error?.code !== AI_ERROR_CODES.AI_PROVIDER_NOT_CONFIGURED && !/not configured/i.test(message)) {
    const detail = `${message} ${error?.error?.message || ''} ${error?.error?.param || ''}`.toLowerCase();
    const isSchema = /response_format|json_schema|schema|'required'|additionalproperties/.test(detail);
    return new AIEngineError(
      isSchema ? AI_ERROR_CODES.AI_SCHEMA_INVALID : AI_ERROR_CODES.AI_BAD_REQUEST,
      message,
      base,
    );
  }
  if (status === 429 || /rate limit/i.test(message)) {
    return new AIEngineError(AI_ERROR_CODES.AI_RATE_LIMITED, message, base);
  }
  if (/timeout|timed out/i.test(message)) {
    return new AIEngineError(AI_ERROR_CODES.AI_TIMEOUT, message, base);
  }
  if (/not configured/i.test(message)) {
    return new AIEngineError(AI_ERROR_CODES.AI_PROVIDER_NOT_CONFIGURED, message, base);
  }
  if (/safety|blocked/i.test(message)) {
    return new AIEngineError(AI_ERROR_CODES.AI_SAFETY_BLOCKED, message, base);
  }
  return new AIEngineError(AI_ERROR_CODES.AI_PROVIDER_UNAVAILABLE, message, base);
};

const dispatch = async (operation, payload, context, provider) => {
  switch (operation) {
    case AI_OPERATIONS.EMBEDDING:
      return provider.embed({ texts: payload.texts, context });
    case AI_OPERATIONS.QUESTION_IMAGE_GENERATION:
      return provider.generateImage({ operation, request: payload.request, context });
    case AI_OPERATIONS.HANDWRITING_EXTRACTION:
    case AI_OPERATIONS.ANSWER_SCRIPT_IDENTITY_EXTRACTION:
    case AI_OPERATIONS.ANSWER_SCRIPT_VISION:
    case AI_OPERATIONS.ANSWER_IMAGE_EVALUATION:
    case AI_OPERATIONS.DIAGRAM_RESPONSE_EVALUATION:
    case AI_OPERATIONS.VISUAL_RESPONSE_EVALUATION:
      return provider.analyzeImages({ operation, request: payload.request, context });
    default:
      if (payload?.request) return provider.generateStructured({ operation, request: payload.request, context });
      return provider.generateText({ operation, request: payload, context });
  }
};

export const executeAIOperation = async (operation, payload = {}, context = {}) => {
  const { providerId, provider } = getProviderForOperation(operation);
  if (!provider.supports(operation)) {
    throw new AIEngineError(AI_ERROR_CODES.AI_OPERATION_UNSUPPORTED, `Provider "${providerId}" does not support ${operation}.`, { operation, provider: providerId });
  }
  const runtime = getEffectiveRuntimeSettings();
  // Per-call overrides let latency-sensitive callers (e.g. question import,
  // which fans out many small calls) fail fast instead of inheriting the
  // global 2-retry / 60s budget, which can compound to minutes per call.
  const maxRetries = Number.isFinite(context.maxRetries)
    ? Math.max(0, context.maxRetries)
    : Number.isFinite(runtime.maxRetries) ? runtime.maxRetries : 2;
  const requestTimeoutMs = Number.isFinite(context.requestTimeoutMs) && context.requestTimeoutMs > 0
    ? context.requestTimeoutMs
    : (runtime.requestTimeoutMs || 60000);
  const requestStore = getRequestContext();
  const generationRunId = context.generationRunId || requestStore?.req?.generationRun?._id || null;
  const attempts = [];
  let lastError = null;
  const statusFromError = (error) => {
    if (/timeout|timed out/i.test(error?.message || '')) return 'TIMEOUT';
    if (Number(error?.status) === 429 || /rate limit/i.test(error?.message || '')) return 'RATE_LIMITED';
    return 'FAILED';
  };
  const usageFromError = (error) => error?.usage || error?.response?.usage || error?.error?.usage || null;
  const recordAttempt = ({ attemptNumber, status, startedAt, result = null, error = null }) => {
    const usage = result?.usage || result?.raw?.usage || result?.raw?.usageMetadata || usageFromError(error);
    attempts.push({
      attemptNumber,
      status,
      model: result?.model || context.model,
      latencyMs: Date.now() - startedAt,
      providerRequestId: result?.providerRequestId || error?.request_id || error?.requestId || '',
      providerResponseId: result?.providerResponseId || result?.raw?.id || '',
      usage,
      error: error?.message || '',
    });
  };
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const startedAt = Date.now();
    try {
      const result = await Promise.race([
        dispatch(operation, payload, context, provider),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('AI request timed out.')), requestTimeoutMs);
        }),
      ]);
      recordAttempt({ attemptNumber: attempt + 1, status: 'SUCCESS', startedAt, result });
      const enriched = {
        ...result,
        operation,
        provider: providerId,
        latencyMs: Date.now() - startedAt,
        retryCount: attempt,
      };
      const usagePayload = enriched.usage || enriched.raw?.usage || enriched.raw?.usageMetadata || null;
      await trackAITokenUsage({
        usage: usagePayload,
        feature: context.feature || operation,
        featureType: context.feature || operation,
        tenantId: context.tenantId,
        userId: context.userId,
        model: enriched.model || context.model,
        provider: providerId,
        operation: context.subOperation || operation,
        usageCount: usagePayload?.imageCount || context.usageCount || 1,
        questionCount: context.questionCount || 0,
        generationRunId,
        requestStatus: 'SUCCESS',
        ledger: {
          ...context.ledger,
          attempts,
          module: context.module,
          requestType: context.requestType || operation,
          hasImage: context.hasImage,
          imageInputCount: context.imageInputCount,
          imageMetadata: context.imageMetadata,
          generatedImageCount: context.generatedImageCount ?? usagePayload?.imageCount,
          latencyMs: enriched.latencyMs,
          retryCount: attempts.length - 1,
          providerRequestId: enriched.providerRequestId || result.providerRequestId,
          providerResponseId: enriched.providerResponseId || enriched.raw?.id,
          reasoningEffort: context.reasoningEffort,
          serviceTier: context.serviceTier,
          examId: context.examId,
          examName: context.examName,
          questionId: context.questionId,
          questionIds: context.questionIds,
          questionType: context.questionType,
          subjectName: context.subjectName,
          difficulty: context.difficulty,
          attemptId: context.attemptId,
          batchId: context.batchId || generationRunId,
          batchRequest: context.batchRequest,
          promptCharacterCount: context.promptCharacterCount,
          responseCharacterCount: context.responseCharacterCount || String(enriched.content || '').length,
          promptHash: context.promptHash,
          originalModel: context.model,
          modelSnapshot: enriched.model || context.model,
          requestStartedAt: startedAt,
          userName: context.userName,
          userEmail: context.userEmail,
          userRole: context.userRole,
          tenantName: context.tenantName,
          tenantSlug: context.tenantSlug,
          correlationId: context.correlationId,
          canonicalOperation: operation,
        },
      });
      return enriched;
    } catch (error) {
      lastError = error;
      recordAttempt({ attemptNumber: attempt + 1, status: statusFromError(error), startedAt, error });
      if (isNonRetryableProviderError(error)) break;
      if (attempt >= maxRetries) break;
    }
  }
  const failureStatus = statusFromError(lastError);
  await trackAITokenUsage({
    usage: null,
    feature: context.feature || operation,
    featureType: context.feature || operation,
    tenantId: context.tenantId,
    userId: context.userId,
    model: context.model,
    provider: providerId,
    operation: context.subOperation || operation,
    usageCount: context.usageCount || 1,
    questionCount: context.questionCount || 0,
    generationRunId,
    requestStatus: failureStatus,
    errorMessage: lastError?.message || 'AI provider request failed.',
    ledger: {
      ...context.ledger,
      attempts,
      imageMetadata: context.imageMetadata,
      latencyMs: attempts.reduce((sum, item) => sum + (item.latencyMs || 0), 0),
      retryCount: Math.max(attempts.length - 1, 0),
      errorCode: lastError?.code || lastError?.status,
      errorType: failureStatus,
      httpStatus: lastError?.status,
      hasImage: context.hasImage,
      imageInputCount: context.imageInputCount,
      examId: context.examId,
      questionId: context.questionId,
      reasoningEffort: context.reasoningEffort,
      promptCharacterCount: context.promptCharacterCount,
      promptHash: context.promptHash,
      originalModel: context.model,
      correlationId: context.correlationId,
      canonicalOperation: operation,
    },
  });
  throw normalizeProviderError(lastError, { operation, providerId });
};

export { AI_OPERATIONS };

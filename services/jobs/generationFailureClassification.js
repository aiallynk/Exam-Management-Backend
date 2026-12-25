import { AI_ERROR_CODES, isNonRetryableProviderError } from '../aiEngine/aiOperations.js';

// Three mutually-exclusive failure classes for a question-generation attempt.
// Only SOURCE_INSUFFICIENCY may enter the existing supplement / honest-shortfall
// policy. A TECHNICAL failure must fail the run and charge zero quota — it is a
// code/config bug, not an evidence gap, and topic fallback would only spend
// provider credits to paper over it.
export const GENERATION_FAILURE_CLASS = Object.freeze({
  TECHNICAL: 'TECHNICAL',
  TRANSIENT: 'TRANSIENT',
  SOURCE_INSUFFICIENCY: 'SOURCE_INSUFFICIENCY',
});

const TECHNICAL_CODES = new Set([
  AI_ERROR_CODES.AI_SCHEMA_INVALID,
  AI_ERROR_CODES.AI_BAD_REQUEST,
  AI_ERROR_CODES.AI_PROVIDER_NOT_CONFIGURED,
  AI_ERROR_CODES.AI_OPERATION_UNSUPPORTED,
  AI_ERROR_CODES.AI_INPUT_TOO_LARGE,
  'AI_PROVIDER_UNAVAILABLE_CONFIG',
  'GENERATION_RUN_NOT_FOUND',
  'GENERATION_CREATOR_UNAVAILABLE',
  'INVALID_PAYLOAD',
  // Already-classified structured codes (re-classification must be stable).
  'GENERATION_PROVIDER_SCHEMA_ERROR',
  'GENERATION_PROVIDER_PARAMETER_ERROR',
  'GENERATION_TECHNICAL_ERROR',
]);

const TRANSIENT_CODES = new Set([
  AI_ERROR_CODES.AI_RATE_LIMITED,
  AI_ERROR_CODES.AI_TIMEOUT,
  'GENERATION_TEMPORARY_ERROR',
]);

const SOURCE_CODES = new Set([
  'INSUFFICIENT_SOURCE_MATERIAL',
  'INSUFFICIENT_CONTEXT',
  'INSUFFICIENT_SOURCE_CONTEXT',
  'SOURCE_GROUNDED_SLOT_SHORTFALL',
  'GENERATION_SOURCE_INSUFFICIENT',
]);

const NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE']);

/**
 * @param {Error|any} error
 * @returns {'TECHNICAL'|'TRANSIENT'|'SOURCE_INSUFFICIENCY'}
 */
export const classifyGenerationError = (error) => {
  // An upstream layer may have already classified this failure.
  if (error?.classification && Object.values(GENERATION_FAILURE_CLASS).includes(error.classification)) {
    return error.classification;
  }
  const code = String(error?.code || '');
  const name = String(error?.name || '');
  const message = String(error?.message || '');

  // "not configured" is a deployment/config problem even when a legacy path
  // wraps it in InsufficientSourceMaterialError.
  if (/not configured|no api key|missing .*key/i.test(message)) return GENERATION_FAILURE_CLASS.TECHNICAL;

  if (TECHNICAL_CODES.has(code)) return GENERATION_FAILURE_CLASS.TECHNICAL;
  if (isNonRetryableProviderError(error)) return GENERATION_FAILURE_CLASS.TECHNICAL;

  if (SOURCE_CODES.has(code)) return GENERATION_FAILURE_CLASS.SOURCE_INSUFFICIENCY;
  if (name === 'InsufficientSourceMaterialError' || name === 'InsufficientContextError') {
    return GENERATION_FAILURE_CLASS.SOURCE_INSUFFICIENCY;
  }

  if (TRANSIENT_CODES.has(code)) return GENERATION_FAILURE_CLASS.TRANSIENT;
  if (NETWORK_CODES.has(code)) return GENERATION_FAILURE_CLASS.TRANSIENT;

  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  if (Number.isFinite(status)) {
    if (status === 429 || status >= 500) return GENERATION_FAILURE_CLASS.TRANSIENT;
    if (status >= 400) return GENERATION_FAILURE_CLASS.TECHNICAL;
  }

  // AI_PROVIDER_UNAVAILABLE with no status is treated as transient (a 5xx /
  // network blip is the common cause); a genuine bug should surface a code.
  if (code === AI_ERROR_CODES.AI_PROVIDER_UNAVAILABLE) return GENERATION_FAILURE_CLASS.TRANSIENT;

  // Unknown: default to TRANSIENT so we do not silently swallow a real gap by
  // charging zero — but never auto-supplement on it either (callers only
  // supplement on SOURCE_INSUFFICIENCY).
  return GENERATION_FAILURE_CLASS.TRANSIENT;
};

/** Structured, safe error code for the API/frontend. */
export const generationErrorCodeFor = (classification, error) => {
  if (classification === GENERATION_FAILURE_CLASS.TECHNICAL) {
    if (error?.code === AI_ERROR_CODES.AI_SCHEMA_INVALID) return 'GENERATION_PROVIDER_SCHEMA_ERROR';
    const detail = `${error?.message || ''} ${error?.error?.message || ''} ${error?.providerCode || ''}`.toLowerCase();
    if (/unrecognized request argument|unknown parameter|unsupported parameter|reasoning_effort|invalid.*parameter|max_tokens|max_completion_tokens|output limit was reached|model output limit/.test(detail)) {
      return 'GENERATION_PROVIDER_PARAMETER_ERROR';
    }
    return 'GENERATION_TECHNICAL_ERROR';
  }
  if (classification === GENERATION_FAILURE_CLASS.TRANSIENT) return 'GENERATION_TEMPORARY_ERROR';
  return 'GENERATION_SOURCE_INSUFFICIENT';
};

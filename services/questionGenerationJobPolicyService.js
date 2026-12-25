import crypto from 'crypto';

const SET_LIKE_GENERATION_ARRAY_FIELDS = new Set([
  'contextSourceIds',
  'libraryResourceIds',
  'questionTypes',
  'scenarioQuestionTypes',
  'existingQuestions',
]);

// An idempotency key describes a logical request, not incidental UI ordering.
// Source/resource selections are sets; ordered question-sort patterns remain
// ordered because their field name is deliberately not in this set.
export const stableGenerationValue = (value, key = '') => {
  if (Array.isArray(value)) {
    const normalized = value.map((item) => stableGenerationValue(item));
    if (!SET_LIKE_GENERATION_ARRAY_FIELDS.has(key)) return normalized;
    const unique = new Map();
    normalized.forEach((item) => unique.set(JSON.stringify(item), item));
    return [...unique.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, item]) => item);
  }
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, childKey) => {
      if (value[childKey] !== undefined) out[childKey] = stableGenerationValue(value[childKey], childKey);
      return out;
    }, {});
  }
  return value;
};

export const buildGenerationRequestHash = ({ tenantId, userId, body }) => crypto
  .createHash('sha256')
  .update(JSON.stringify(stableGenerationValue({ tenantId: String(tenantId), userId: String(userId), body })))
  .digest('hex');

export const ACTIVE_QUESTION_GENERATION_STATUSES = Object.freeze([
  'QUEUED', 'PREPARING_CONTEXT', 'RETRIEVING_SOURCES', 'GENERATING', 'VALIDATING', 'SAVING', 'RUNNING',
]);

// Best-effort worker fairness only: this must never become an admission
// limit. Capacity is represented by a durable QUEUED run.
export const questionGenerationQueuePriority = (outstandingForTenant = 0) =>
  Math.min(100, Math.max(1, Number(outstandingForTenant || 0) + 1));

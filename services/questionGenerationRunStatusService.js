// One compatibility policy for durable question-generation terminal states.
// `PARTIAL` was written by earlier releases; new writes use the clearer
// `PARTIAL_SUCCESS` contract. Keep readers compatible until historical rows
// have naturally aged out — no migration or silent data rewrite is required.

export const QUESTION_GENERATION_RUN_STATUS = Object.freeze({
  QUEUED: 'QUEUED',
  COMPLETED: 'COMPLETED',
  PARTIAL_SUCCESS: 'PARTIAL_SUCCESS',
  LEGACY_PARTIAL: 'PARTIAL',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});

export const isPartialSuccessStatus = (status) =>
  [
    QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS,
    QUESTION_GENERATION_RUN_STATUS.LEGACY_PARTIAL,
  ].includes(String(status || '').toUpperCase());

export const isTerminalQuestionGenerationRunStatus = (status) =>
  [
    QUESTION_GENERATION_RUN_STATUS.COMPLETED,
    QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS,
    QUESTION_GENERATION_RUN_STATUS.LEGACY_PARTIAL,
    QUESTION_GENERATION_RUN_STATUS.FAILED,
    QUESTION_GENERATION_RUN_STATUS.CANCELLED,
  ].includes(String(status || '').toUpperCase());


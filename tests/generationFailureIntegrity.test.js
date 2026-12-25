import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyGenerationError,
  generationErrorCodeFor,
  GENERATION_FAILURE_CLASS,
} from '../services/jobs/generationFailureClassification.js';
import { resolveQuotaCommit } from '../services/questionQuotaLedgerService.js';
import { AIEngineError, AI_ERROR_CODES, isNonRetryableProviderError } from '../services/aiEngine/aiOperations.js';
import {
  classifyValidationResponse,
  buildPartialSuccessFromCheckpoint,
  resolveTerminalQuestionGenerationContract,
} from '../services/jobs/questionGenerationJobHandler.js';
import { buildGenerationCountTelemetry, buildGenerationTimingBreakdown } from '../services/generationRunTelemetryService.js';

// Zero-credit. No provider, no DB. Proves the failure→classification→quota
// chain that the live run exposed.

describe('generation error classification', () => {
  test('an invalid strict-schema 400 is TECHNICAL (never topic fallback, never retried)', () => {
    const err = new AIEngineError(AI_ERROR_CODES.AI_SCHEMA_INVALID, "Invalid schema for response_format 'xamigo_generation_shard': Missing 'title'.", { status: 400 });
    assert.equal(classifyGenerationError(err), GENERATION_FAILURE_CLASS.TECHNICAL);
    assert.equal(generationErrorCodeFor(GENERATION_FAILURE_CLASS.TECHNICAL, err), 'GENERATION_PROVIDER_SCHEMA_ERROR');
    assert.equal(isNonRetryableProviderError(err), true);
  });

  test('the live grounding-batch failure — reasoning_effort 400 — is TECHNICAL with a PARAMETER code', () => {
    const err = new AIEngineError(AI_ERROR_CODES.AI_BAD_REQUEST, 'Unrecognized request argument supplied: reasoning_effort', { status: 400 });
    assert.equal(classifyGenerationError(err), GENERATION_FAILURE_CLASS.TECHNICAL);
    assert.equal(generationErrorCodeFor(GENERATION_FAILURE_CLASS.TECHNICAL, err), 'GENERATION_PROVIDER_PARAMETER_ERROR');
    assert.equal(isNonRetryableProviderError(err), true);
    // A TECHNICAL grounding failure must abort the run — the scalable
    // generator rethrows on this classification instead of letting the
    // while(pending) loop start another full generation round.
    assert.equal(classifyGenerationError({ code: 'GENERATION_PROVIDER_PARAMETER_ERROR' }), GENERATION_FAILURE_CLASS.TECHNICAL);
  });

  test('a raw provider 400/401/403/422 is TECHNICAL', () => {
    for (const status of [400, 401, 403, 404, 422]) {
      assert.equal(classifyGenerationError({ status, message: 'bad request' }), GENERATION_FAILURE_CLASS.TECHNICAL, `status ${status}`);
    }
  });

  test('"not configured" is TECHNICAL even wrapped in InsufficientSourceMaterialError', () => {
    const err = new Error('AI generation is not configured on this deployment.');
    err.name = 'InsufficientSourceMaterialError';
    assert.equal(classifyGenerationError(err), GENERATION_FAILURE_CLASS.TECHNICAL);
  });

  test('rate limit / timeout / 5xx are TRANSIENT', () => {
    assert.equal(classifyGenerationError(new AIEngineError(AI_ERROR_CODES.AI_RATE_LIMITED, 'rate limited', { status: 429 })), GENERATION_FAILURE_CLASS.TRANSIENT);
    assert.equal(classifyGenerationError(new AIEngineError(AI_ERROR_CODES.AI_TIMEOUT, 'timed out')), GENERATION_FAILURE_CLASS.TRANSIENT);
    assert.equal(classifyGenerationError({ status: 503, message: 'upstream' }), GENERATION_FAILURE_CLASS.TRANSIENT);
    assert.equal(classifyGenerationError({ code: 'ECONNRESET' }), GENERATION_FAILURE_CLASS.TRANSIENT);
  });

  test('genuine evidence shortfall is SOURCE_INSUFFICIENCY', () => {
    const err = new Error('Not enough grounded evidence for all slots.');
    err.name = 'InsufficientSourceMaterialError';
    assert.equal(classifyGenerationError(err), GENERATION_FAILURE_CLASS.SOURCE_INSUFFICIENCY);
    assert.equal(classifyGenerationError({ code: 'SOURCE_GROUNDED_SLOT_SHORTFALL' }), GENERATION_FAILURE_CLASS.SOURCE_INSUFFICIENCY);
  });

  test('an already-classified error round-trips', () => {
    assert.equal(classifyGenerationError({ classification: GENERATION_FAILURE_CLASS.TECHNICAL, code: 'GENERATION_PROVIDER_SCHEMA_ERROR' }), GENERATION_FAILURE_CLASS.TECHNICAL);
    assert.equal(classifyGenerationError({ code: 'GENERATION_TECHNICAL_ERROR' }), GENERATION_FAILURE_CLASS.TECHNICAL);
    assert.equal(classifyGenerationError({ code: 'GENERATION_SOURCE_INSUFFICIENT' }), GENERATION_FAILURE_CLASS.SOURCE_INSUFFICIENCY);
  });
});

describe('a plain application-validation 400 is never mislabeled as an AI technical failure', () => {
  // Regression: an ordinary res.status(400).json({ error: '...' }) reply from
  // generateQuestionsController (e.g. "At most 10 context sources may be
  // selected") was being run through the provider-oriented classifier, which
  // treats any HTTP 400 as a non-retryable AI request and produced "the AI
  // generation service is misconfigured" for a plain business-rule rejection.
  test('"at most 10 sources" validation response is NOT classified TECHNICAL', () => {
    const result = classifyValidationResponse({ error: 'At most 10 context sources may be selected for Source-Grounded generation.' });
    assert.equal(result.classification, null);
    assert.equal(result.errorCode, 'GENERATION_REQUEST_INVALID');
  });

  test('other plain validation responses (no code) are also left unclassified', () => {
    for (const payload of [
      { error: 'At least one content library resource or source must be selected for Source-Grounded generation.' },
      { error: 'Select at least one question type' },
      { error: 'Topic is required' },
    ]) {
      const result = classifyValidationResponse(payload);
      assert.equal(result.classification, null, JSON.stringify(payload));
      assert.equal(result.errorCode, 'GENERATION_REQUEST_INVALID');
    }
  });

  test('a response that DOES carry a known technical code is still classified TECHNICAL', () => {
    const result = classifyValidationResponse({ error: 'boom', code: 'GENERATION_PROVIDER_SCHEMA_ERROR' });
    assert.equal(result.classification, GENERATION_FAILURE_CLASS.TECHNICAL);
    assert.equal(result.errorCode, 'GENERATION_PROVIDER_SCHEMA_ERROR');
  });

  test('a response carrying an unrelated application error code passes it through, still non-technical', () => {
    const result = classifyValidationResponse({ error: 'Scope not authorized', code: 'SCOPE_NOT_AUTHORIZED' });
    assert.equal(result.classification, null);
    assert.equal(result.errorCode, 'SCOPE_NOT_AUTHORIZED');
  });
});

describe('question quota commit decision (exactly-once, delivered-count)', () => {
  test('requested 6, accepted 6 → charge 6', () => {
    assert.deepEqual(resolveQuotaCommit({ acceptedCount: 6 }), { status: 'CHARGED', chargedCount: 6 });
  });
  test('requested 6, accepted 4 (PARTIAL_SUCCESS) → charge 4', () => {
    assert.deepEqual(resolveQuotaCommit({ acceptedCount: 4 }), { status: 'CHARGED', chargedCount: 4 });
  });
  test('requested 6, accepted 0 → charge 0', () => {
    assert.deepEqual(resolveQuotaCommit({ acceptedCount: 0 }), { status: 'SKIPPED_ZERO', chargedCount: 0 });
  });
  test('provider schema error → charge 0 (SKIPPED_TECHNICAL), regardless of any partial count', () => {
    assert.deepEqual(
      resolveQuotaCommit({ acceptedCount: 3, classification: GENERATION_FAILURE_CLASS.TECHNICAL }),
      { status: 'SKIPPED_TECHNICAL', chargedCount: 0 },
    );
  });
  test('idempotently reused run → REUSED, charge 0', () => {
    assert.deepEqual(resolveQuotaCommit({ acceptedCount: 6, reused: true }), { status: 'REUSED', chargedCount: 0 });
  });
  test('a transient failure that still delivered questions charges the delivered count', () => {
    assert.deepEqual(
      resolveQuotaCommit({ acceptedCount: 5, classification: GENERATION_FAILURE_CLASS.TRANSIENT }),
      { status: 'CHARGED', chargedCount: 5 },
    );
  });
});

describe('durable exact-count result contract', () => {
  test('an exact 8-question result completes', () => {
    const result = resolveTerminalQuestionGenerationContract({
      run: { requestedCount: 8, generationMode: 'STANDARD' },
      payload: { questions: Array.from({ length: 8 }, () => ({})) },
    });
    assert.equal(result.status, 'COMPLETED');
  });

  test('an exact AUTO_CONTEXT 8-question result completes', () => {
    const result = resolveTerminalQuestionGenerationContract({
      run: { requestedCount: 8, generationMode: 'SOURCE_GROUNDED', requestPayload: { contextMode: 'AUTO_CONTEXT' } },
      payload: { questions: Array.from({ length: 8 }, () => ({})), sourceGrounded: { fulfilled: true } },
    });
    assert.equal(result.status, 'COMPLETED');
  });

  test('a strict-source 5-of-8 result is PARTIAL_SUCCESS with its original missing-slot plan', () => {
    const result = resolveTerminalQuestionGenerationContract({
      run: { requestedCount: 8, generationMode: 'SOURCE_GROUNDED', requestPayload: { contextMode: 'STRICT_SOURCE' } },
      payload: {
        questions: Array.from({ length: 5 }, () => ({})),
        sourceGrounded: { fulfilled: false, missingSlotIds: ['slot-006', 'slot-007', 'slot-008'] },
      },
    });
    assert.equal(result.status, 'PARTIAL_SUCCESS');
    assert.equal(result.errorCode, 'GENERATION_SOURCE_INSUFFICIENT');
  });

  test('a strict-source zero-result shortfall is an explicit insufficiency, not a completed empty paper', () => {
    const result = resolveTerminalQuestionGenerationContract({
      run: { requestedCount: 8, generationMode: 'SOURCE_GROUNDED', requestPayload: { contextMode: 'STRICT_SOURCE' } },
      payload: { questions: [], sourceGrounded: { fulfilled: false, missingSlotIds: ['slot-001'] } },
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.errorCode, 'GENERATION_SOURCE_INSUFFICIENT');
  });

  test('a non-strict source 6-of-8 result is reviewable PARTIAL_SUCCESS and charges exactly six', () => {
    const result = resolveTerminalQuestionGenerationContract({
      run: { requestedCount: 8, generationMode: 'SOURCE_GROUNDED', requestPayload: { contextMode: 'SELECTED_CONTEXT' } },
      payload: {
        questions: Array.from({ length: 6 }, () => ({})),
        sourceGrounded: { fulfilled: false, missingSlotIds: ['slot-007', 'slot-008'] },
      },
    });
    assert.equal(result.status, 'PARTIAL_SUCCESS');
    assert.equal(result.classification, null);
    assert.deepEqual(resolveQuotaCommit({ acceptedCount: result.deliveredCount, classification: result.classification }), { status: 'CHARGED', chargedCount: 6 });
  });

  test('a standard under-count remains failed instead of becoming a partial paper', () => {
    const result = resolveTerminalQuestionGenerationContract({
      run: { requestedCount: 8, generationMode: 'STANDARD' },
      payload: { questions: Array.from({ length: 7 }, () => ({})) },
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.errorCode, 'GENERATION_COUNT_CONTRACT_FAILED');
  });
});

test('a technical interruption after a verified checkpoint preserves only the accepted slots for retry', () => {
  const result = buildPartialSuccessFromCheckpoint({
    run: {
      requestedCount: 8,
      generationMode: 'SOURCE_GROUNDED',
      requestPayload: { count: 8, questionTypes: ['MULTIPLE_CHOICE'], difficulty: 'hard' },
      partialResultPayload: {
        questions: Array.from({ length: 6 }, (_, index) => ({
          questionText: `Verified ${index + 1}`,
          generationSlotId: `slot-00${index + 1}`,
        })),
      },
    },
    errorCode: 'GENERATION_PROVIDER_PARAMETER_ERROR',
  });
  assert.equal(result.questions.length, 6);
  assert.deepEqual(result.sourceGrounded.missingSlotIds, ['slot-007', 'slot-008']);
  assert.equal(result.sourceGrounded.failedSlots.length, 2);
  assert.deepEqual(resolveQuotaCommit({ acceptedCount: result.questions.length }), { status: 'CHARGED', chargedCount: 6 });
});

test('count telemetry preserves unavailable stages as null and records the durable API result', () => {
  assert.deepEqual(
    buildGenerationCountTelemetry({
      requestedCount: 8,
      generationMode: 'SOURCE_GROUNDED',
      performance: { generatedCandidateCount: 11, parsedCount: 9, schemaValidCount: 8, deduplicatedCount: 7, groundingValidCount: 6 },
      resultPayload: { questions: Array.from({ length: 5 }, () => ({})) },
    }),
    {
      requestedCount: 8,
      modelReturnedCount: 11,
      parsedCount: 9,
      schemaValidCount: 8,
      candidatesBeforeDedup: null,
      duplicateRejectedCount: null,
      candidatesAfterDedup: null,
      deduplicatedCount: 7,
      groundingValidCount: 6,
      persistedCount: 5,
      apiReturnedCount: 5,
      frontendReceivedCount: null,
      frontendDisplayedCount: null,
    },
  );
});

test('timing diagnostics report remaining overhead explicitly instead of hiding it', () => {
  assert.deepEqual(
    buildGenerationTimingBreakdown({ totalMs: 100, providerGenerationMs: 30, groundingDeterministicMs: 10, persistenceMs: 5 }),
    { accountedStageMs: 45, unaccountedMs: 55 },
  );
});

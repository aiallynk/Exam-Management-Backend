import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateRequestCost, lifecycleRoleForOperation, mergeQuestionAllocation } from '../services/aiCost/pricingEngine.js';
import { priceProviderAttempts } from '../services/aiCost/attemptAccounting.js';
import { buildPricingCoverage } from '../services/aiCost/pricingCoverage.js';
import { DEFAULT_RATE_CARDS } from '../services/aiCost/rateCardDefaults.js';
import { AI_OPERATIONS } from '../services/aiEngine/aiOperations.js';
import { describeImageInputs } from '../services/aiEngine/aiEngineClient.js';
import { findForeignTenantRecords, assertSafetyBackupReady } from '../services/backup/backupExportService.js';

const mini = DEFAULT_RATE_CARDS.find((card) => card.model === 'gpt-4o-mini');

const priced = (attempts) => priceProviderAttempts({
  attempts,
  cards: DEFAULT_RATE_CARDS,
  provider: 'openai',
  fallbackModel: 'gpt-4o-mini',
  fxRate: 97,
});

test('failure before provider usage records the attempt and does not invent a charge', () => {
  const result = priced([{ attemptNumber: 1, status: 'FAILED', model: 'gpt-4o-mini', latencyMs: 12, error: 'socket hang up' }]);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].status, 'FAILED');
  assert.equal(result.pricingSource, 'no_usage');
  assert.equal(result.estimatedCostUsdScaled, 0n);
});

test('failure after measurable usage keeps the provider-returned cost', () => {
  const result = priced([{
    attemptNumber: 1,
    status: 'FAILED',
    model: 'gpt-4o-mini',
    latencyMs: 400,
    providerRequestId: 'req_failed_usage',
    usage: { input_tokens: 1000, output_tokens: 50 },
    error: 'response truncated',
  }]);
  assert.equal(result.pricingSource, 'rate_card');
  assert.equal(result.totals.input, 1000);
  assert.ok(result.estimatedCostUsdScaled > 0n);
  assert.equal(result.attempts[0].providerRequestId, 'req_failed_usage');
});

test('failure then success sums both measurable attempts once', () => {
  const result = priced([
    { attemptNumber: 1, status: 'FAILED', usage: { input_tokens: 100, output_tokens: 10 }, providerRequestId: 'req_1' },
    { attemptNumber: 2, status: 'SUCCESS', usage: { input_tokens: 100, output_tokens: 20 }, providerRequestId: 'req_2' },
  ]);
  const failed = calculateRequestCost({ inputTokens: 100, outputTokens: 10, rateCard: mini, fxRate: 97 });
  const success = calculateRequestCost({ inputTokens: 100, outputTokens: 20, rateCard: mini, fxRate: 97 });
  assert.equal(result.estimatedCostUsdScaled, failed.estimatedCostUsdScaled + success.estimatedCostUsdScaled);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.totals.output, 30);
});

test('rate-limit then success keeps the rate-limited attempt', () => {
  const result = priced([
    { attemptNumber: 1, status: 'RATE_LIMITED', error: 'rate limit', latencyMs: 80 },
    { attemptNumber: 2, status: 'SUCCESS', usage: { input_tokens: 20, output_tokens: 5 }, providerRequestId: 'req_ok' },
  ]);
  assert.equal(result.attempts[0].status, 'RATE_LIMITED');
  assert.equal(result.attempts[0].pricingSource, 'no_usage');
  assert.equal(result.pricingSource, 'rate_card');
  assert.equal(result.totals.input, 20);
});

test('timeout then success keeps the timed-out attempt', () => {
  const result = priced([
    { attemptNumber: 1, status: 'TIMEOUT', error: 'AI request timed out.', latencyMs: 60000 },
    { attemptNumber: 2, status: 'SUCCESS', usage: { input_tokens: 8, output_tokens: 2 } },
  ]);
  assert.equal(result.attempts[0].status, 'TIMEOUT');
  assert.equal(result.attempts[1].status, 'SUCCESS');
  assert.ok(result.estimatedCostUsdScaled > 0n);
});

test('unknown model usage is PRICING_UNAVAILABLE instead of zero', () => {
  const missing = calculateRequestCost({ inputTokens: 10, outputTokens: 5, rateCard: null, fxRate: 97 });
  assert.equal(missing.pricingSource, 'PRICING_UNAVAILABLE');
  assert.equal(missing.estimatedCostUsdScaled, null);
  const cachedGap = calculateRequestCost({
    inputTokens: 100,
    cachedInputTokens: 40,
    outputTokens: 10,
    rateCard: DEFAULT_RATE_CARDS.find((card) => card.model === 'gpt-4.1'),
    fxRate: 97,
  });
  assert.equal(cachedGap.pricingSource, 'PRICING_UNAVAILABLE');
  assert.equal(cachedGap.pricingUnavailableReason, 'cached_input_rate_missing');
});

test('active model coverage reports a rate card or an explicit gap', () => {
  const coverage = buildPricingCoverage({
    cards: DEFAULT_RATE_CARDS,
    routes: [
      { provider: 'openai', model: 'gpt-4o-mini', operation: AI_OPERATIONS.QUESTION_GENERATION },
      { provider: 'openai', model: 'gpt-5.6-luna', operation: AI_OPERATIONS.QUESTION_GENERATION },
      { provider: 'openai', model: 'text-embedding-3-small', operation: AI_OPERATIONS.EMBEDDING },
      { provider: 'gemini', model: 'gemini-2.5-flash', operation: AI_OPERATIONS.HANDWRITING_EXTRACTION },
      { provider: 'gemini', model: 'gemini-2.5-flash-image', operation: AI_OPERATIONS.QUESTION_IMAGE_GENERATION },
    ],
  });
  const luna = coverage.find((row) => row.model === 'gpt-5.6-luna');
  const miniRow = coverage.find((row) => row.model === 'gpt-4o-mini');
  assert.equal(miniRow.pricingSource, 'rate_card');
  assert.equal(luna.pricingSource, process.env.OPENAI_GPT_56_LUNA_INPUT_USD_PER_1M ? 'rate_card' : 'PRICING_UNAVAILABLE');
  assert.ok(coverage.every((row) => row.pricingSource === 'rate_card' || row.pricingSource === 'PRICING_UNAVAILABLE'));
});

test('question lifecycle allocation is labelled and split without changing the parent cost', () => {
  assert.equal(lifecycleRoleForOperation(AI_OPERATIONS.QUESTION_GENERATION), 'initial_generation');
  assert.equal(lifecycleRoleForOperation(AI_OPERATIONS.QUESTION_REGENERATION), 'regeneration');
  assert.equal(lifecycleRoleForOperation(AI_OPERATIONS.QUESTION_REPAIR), 'quality_review');
  assert.equal(lifecycleRoleForOperation(AI_OPERATIONS.QUESTION_IMAGE_GENERATION), 'image_generation');
  const allocation = mergeQuestionAllocation({ parentUsdScaled: 1000n, parentInrScaled: 97000n, questionIds: ['q1', 'q2'] });
  assert.equal(allocation.allocationLabel, 'Allocated Cost / Question');
  assert.equal(allocation.allocationMethod, 'equal_split');
  assert.equal(allocation.allocatedUsdScaled, 500n);
});

test('image metadata records modality facts and not image bytes', () => {
  const described = describeImageInputs({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Read this' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' }, width: 32, height: 16 },
      ],
    }],
  });
  assert.equal(described.inputImageCount, 1);
  assert.equal(described.inputs[0].mime, 'image/png');
  assert.equal(described.inputs[0].source, 'inline');
  assert.equal(described.inputs[0].detail, 'high');
  assert.equal(described.inputs[0].width, 32);
  assert.equal(described.inputs[0].height, 16);
  assert.equal(JSON.stringify(described).includes('AAAA'), false);
});

test('a tenant backup containing another tenant record is an integrity violation', () => {
  const violations = findForeignTenantRecords([
    { _id: 'q1', tenantId: 'tenant-a' },
    { _id: 'q2', tenant_id: 'tenant-b' },
    { _id: 'q3' },
  ], 'tenant-a', 'questions');
  assert.equal(violations.length, 1);
  assert.equal(violations[0].id, 'q2');
  assert.equal(violations[0].ownerTenantId, 'tenant-b');
  const tenantDoc = findForeignTenantRecords([{ _id: 'tenant-b' }], 'tenant-a', 'tenants');
  assert.equal(tenantDoc.length, 1);
});

test('a safety backup that is not confirmed stops the restore', () => {
  assert.throws(() => assertSafetyBackupReady({ status: 'FAILED', s3ObjectKey: 'backups/safety.enc' }), /not confirmed/);
  assert.throws(() => assertSafetyBackupReady({ status: 'COMPLETED', s3ObjectKey: '' }), /not confirmed/);
  assert.equal(assertSafetyBackupReady({ status: 'COMPLETED', s3ObjectKey: 'backups/safety.enc' }).s3ObjectKey, 'backups/safety.enc');
});

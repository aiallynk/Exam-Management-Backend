import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateRequestCost, publicUsageDto, selectRateCard } from '../services/aiCost/pricingEngine.js';
import { DEFAULT_RATE_CARDS } from '../services/aiCost/rateCardDefaults.js';
import { inrFromUsdScaled, USD_SCALE } from '../utils/money.js';
import { assertTenantRestoreTarget, buildBackupObjectKey, sanitizeTenantSlug } from '../services/backup/backupObjectKey.js';
import { buildUsageMatch, resolveUsageWindow } from '../services/aiCost/usageQueryService.js';
import { parseProviderBuckets } from '../services/aiCost/openaiAdminSyncService.js';

test('1 USD converts to 97 INR and 0.01 USD converts to 0.97 INR', () => {
  assert.equal(inrFromUsdScaled(USD_SCALE, 97), 97_000_000n);
  assert.equal(inrFromUsdScaled(1_000_000n, 97), 970_000n);
});

test('cached and uncached tokens are priced separately and historical cards win', () => {
  const cards = [
    { ...DEFAULT_RATE_CARDS.find((card) => card.model === 'gpt-4o-mini'), effectiveFrom: new Date('2024-01-01'), effectiveTo: new Date('2026-01-01') },
    { provider: 'openai', model: 'gpt-4o-mini', inputUsdPerMillionTokens: 9, cachedInputUsdPerMillionTokens: 9, outputUsdPerMillionTokens: 9, active: true, effectiveFrom: new Date('2026-01-01'), effectiveTo: null },
  ];
  const historical = selectRateCard(cards, { provider: 'openai', model: 'gpt-4o-mini-2024-07-18', at: new Date('2025-06-01') });
  const current = selectRateCard(cards, { provider: 'openai', model: 'gpt-4o-mini', at: new Date('2026-06-01') });
  assert.equal(historical.inputUsdPerMillionTokens, 0.15);
  assert.equal(current.inputUsdPerMillionTokens, 9);
  const priced = calculateRequestCost({
    inputTokens: 1_000_000,
    cachedInputTokens: 250_000,
    outputTokens: 1_000,
    rateCard: historical,
    fxRate: 97,
    questionCount: 10,
  });
  const uncached = (750_000n * 15_000_000n) / 1_000_000n;
  const cached = (250_000n * 7_500_000n) / 1_000_000n;
  const output = (1_000n * 60_000_000n) / 1_000_000n;
  assert.equal(priced.uncachedInputTokens, 750_000);
  assert.equal(priced.estimatedCostUsdScaled, uncached + cached + output);
  assert.equal(priced.allocationMethod, 'equal_split');
  assert.equal(priced.allocatedCostUsdScaled, priced.estimatedCostUsdScaled / 10n);
  assert.equal(priced.label, 'Estimated Request Cost');
});

test('usage responses drop secret-shaped fields', () => {
  const dto = publicUsageDto({ model: 'gpt-4o-mini', apiKey: 'sk-secret', nested: { authorization: 'Bearer abc' }, cost: 1 });
  assert.equal(dto.model, 'gpt-4o-mini');
  assert.equal('apiKey' in dto, false);
  assert.equal('authorization' in dto.nested, false);
});

test('tenant backup keys stay inside the tenant prefix and reject traversal', () => {
  assert.equal(sanitizeTenantSlug('../tenantA'), '');
  assert.equal(sanitizeTenantSlug('Tenant A!'), 'tenanta');
  const full = buildBackupObjectKey({ backup: { scopeType: 'PLATFORM', backupType: 'FULL_PLATFORM', uniqueId: 'full1' }, now: new Date('2026-09-24T10:30:00.000Z') });
  const tenantA = buildBackupObjectKey({ backup: { scopeType: 'TENANT', backupType: 'TENANT', uniqueId: 'a1', tenantId: 'abc' }, tenantSlug: 'tenantA', now: new Date('2026-09-24T10:30:00.000Z') });
  const tenantB = buildBackupObjectKey({ backup: { scopeType: 'TENANT', backupType: 'TENANT', uniqueId: 'b1', tenantId: 'def' }, tenantSlug: 'tenantB', now: new Date('2026-09-24T10:30:00.000Z') });
  assert.equal(full, 'backups/xamigo-full-2026-09-24T103000Z-full1.enc');
  assert.equal(tenantA, 'backups/tenanta/xamigo-tenant-tenanta-2026-09-24T103000Z-a1.enc');
  assert.equal(tenantB.startsWith('backups/tenantb/'), true);
  assert.equal(tenantA.includes('tenantb'), false);
  assert.equal(assertTenantRestoreTarget({ backup: { scopeType: 'TENANT', tenantId: 'a' }, targetTenantId: 'b' }).ok, false);
  assert.equal(assertTenantRestoreTarget({ backup: { scopeType: 'TENANT', tenantId: 'a' }, targetTenantId: 'a' }).ok, true);
});

test('usage filters do not leak a selected tenant into another tenant match', () => {
  const window = resolveUsageWindow({ start: '2026-09-01', end: '2026-09-24' });
  const match = buildUsageMatch({ tenantId: '64b000000000000000000001', modality: 'text_image', status: 'FAILED' }, window);
  assert.equal(String(match.tenant_id.$in[0]), '64b000000000000000000001');
  assert.equal(match.modality, 'text_image');
  assert.equal(match.request_status, 'FAILED');
});

test('provider sync pages collapse to idempotent bucket keys', () => {
  const first = parseProviderBuckets('completions', { data: [{ start_time: 1700000000, results: [{ model: 'gpt-4o-mini', input_tokens: 10, output_tokens: 2 }] }] });
  const second = parseProviderBuckets('completions', { data: [{ start_time: 1700000000, results: [{ model: 'gpt-4o-mini', input_tokens: 10, output_tokens: 2 }] }] });
  assert.equal(first[0].idempotencyKey, second[0].idempotencyKey);
  assert.equal(first[0].inputTokens, 10);
});

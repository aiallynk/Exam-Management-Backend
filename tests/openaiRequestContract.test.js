import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  modelSupportsReasoningEffort,
  modelRestrictsSampling,
  buildReasoningParam,
  normalizeReasoningEffort,
  resolveMaxCompletionTokens,
  OPENAI_ENDPOINTS,
  OPENAI_ACTIVE_ENDPOINT,
} from '../services/aiEngine/providers/openaiModelCapabilities.js';
import { openAiProviderInternals } from '../services/aiEngine/providers/openaiProvider.js';
import { generationShardResponseSchema } from '../services/groundedGenerationService.js';

const { adaptRequestForModel, stripRejectedParam } = openAiProviderInternals;

// Zero-credit guard for the OpenAI Chat Completions parameter contract. The
// live failure was `400 Unrecognized request argument supplied: reasoning_effort`
// because a `reasoning_effort` reached gpt-4o-mini (grounding batch model).

describe('OpenAI model capabilities', () => {
  test('reasoning models accept reasoning_effort', () => {
    for (const model of ['gpt-5.6-luna', 'gpt-5', 'gpt-5.1-mini', 'o1', 'o1-mini', 'o3', 'o4-mini']) {
      assert.equal(modelSupportsReasoningEffort(model), true, model);
    }
  });
  test('non-reasoning models do NOT accept reasoning_effort', () => {
    for (const model of ['gpt-4o-mini', 'gpt-4o', 'gpt-4-turbo', 'gpt-4', 'gpt-3.5-turbo', 'text-embedding-3-small', '']) {
      assert.equal(modelSupportsReasoningEffort(model), false, model);
    }
  });
  test('sampling restriction tracks the same reasoning family', () => {
    assert.equal(modelRestrictsSampling('gpt-5.6-luna'), true);
    assert.equal(modelRestrictsSampling('gpt-4o-mini'), false);
  });
  test('normalizeReasoningEffort validates against the allow-list', () => {
    assert.equal(normalizeReasoningEffort('LOW'), 'low');
    assert.equal(normalizeReasoningEffort('banana', 'medium'), 'medium');
    assert.equal(normalizeReasoningEffort('', 'low'), 'low');
  });
});

describe('buildReasoningParam is endpoint-shaped and never dual', () => {
  test('chat.completions → reasoning_effort, no reasoning object', () => {
    const out = buildReasoningParam({ endpoint: OPENAI_ENDPOINTS.CHAT_COMPLETIONS, model: 'gpt-5.6-luna', effort: 'medium' });
    assert.deepEqual(out, { reasoning_effort: 'medium' });
    assert.ok(!('reasoning' in out));
  });
  test('responses → reasoning.effort, no reasoning_effort', () => {
    const out = buildReasoningParam({ endpoint: OPENAI_ENDPOINTS.RESPONSES, model: 'gpt-5.6-luna', effort: 'high' });
    assert.deepEqual(out, { reasoning: { effort: 'high' } });
    assert.ok(!('reasoning_effort' in out));
  });
  test('non-reasoning model → empty (caller omits it entirely)', () => {
    assert.deepEqual(buildReasoningParam({ model: 'gpt-4o-mini', effort: 'low' }), {});
  });
  test('the only active endpoint is chat.completions', () => {
    assert.equal(OPENAI_ACTIVE_ENDPOINT, OPENAI_ENDPOINTS.CHAT_COMPLETIONS);
  });
});

describe('adaptRequestForModel drops params the model cannot use', () => {
  test('gpt-4o-mini grounding request: reasoning_effort is stripped', () => {
    const groundingLikeRequest = {
      model: 'gpt-4o-mini',
      response_format: { type: 'json_schema', json_schema: { name: 'xamigo_grounding_batch', strict: true } },
      messages: [{ role: 'user', content: '[]' }],
      reasoning_effort: 'low',
    };
    const out = adaptRequestForModel('gpt-4o-mini', groundingLikeRequest);
    assert.ok(!('reasoning_effort' in out), 'reasoning_effort must be removed for gpt-4o-mini');
    assert.ok(!('reasoning' in out));
    assert.deepEqual(out.response_format, groundingLikeRequest.response_format, 'structured output untouched');
  });

  test('gpt-5.6-luna generation shard: reasoning_effort + json_schema kept, sampling stripped', () => {
    const shardLikeRequest = {
      model: 'gpt-5.6-luna',
      response_format: { type: 'json_schema', json_schema: generationShardResponseSchema },
      messages: [{ role: 'user', content: '...' }],
      reasoning_effort: 'medium',
      temperature: 0.7,
      max_tokens: 2600,
    };
    const out = adaptRequestForModel('gpt-5.6-luna', shardLikeRequest);
    assert.equal(out.reasoning_effort, 'medium');
    assert.equal(out.response_format.type, 'json_schema');
    assert.equal(out.response_format.json_schema.name, 'xamigo_generation_shard');
    assert.ok(!('temperature' in out), 'temperature stripped for a reasoning model');
    assert.ok(!('max_tokens' in out) && out.max_completion_tokens === 2600, 'max_tokens renamed');
  });
});

describe('resolveMaxCompletionTokens reserves reasoning headroom', () => {
  test('non-reasoning model: budget == visible estimate (clamped to cap)', () => {
    assert.equal(resolveMaxCompletionTokens({ model: 'gpt-4o-mini', effort: 'low', visibleOutputTokens: 900 }), 900);
    assert.equal(resolveMaxCompletionTokens({ model: 'gpt-4o-mini', visibleOutputTokens: 5000, hardCap: 4000 }), 4000);
  });

  test('reasoning model: visible estimate + effort-scaled reasoning allowance', () => {
    const visible = 900;
    const low = resolveMaxCompletionTokens({ model: 'gpt-5.6-luna', effort: 'low', visibleOutputTokens: visible });
    const medium = resolveMaxCompletionTokens({ model: 'gpt-5.6-luna', effort: 'medium', visibleOutputTokens: visible });
    const high = resolveMaxCompletionTokens({ model: 'gpt-5.6-luna', effort: 'high', visibleOutputTokens: visible });
    assert.ok(low > visible + 3000, 'low adds real headroom');
    assert.ok(medium > low && high > medium, 'headroom scales with effort');
  });

  test('the live 4-question shard budget is now large enough for medium reasoning', () => {
    // Before the fix: max_completion_tokens ≈ ceil(4*180*1.25) = 900 → the
    // reasoning model burned it all reasoning → 400 max_tokens reached.
    const budget = resolveMaxCompletionTokens({
      model: 'gpt-5.6-luna', effort: 'medium', visibleOutputTokens: 900, hardCap: 32000,
    });
    assert.ok(budget >= 12000, `budget ${budget} must cover medium-effort reasoning + output`);
    assert.ok(budget <= 32000, 'still respects the hard cap');
  });

  test('hard cap is always respected even at max effort', () => {
    assert.equal(
      resolveMaxCompletionTokens({ model: 'gpt-5.6-luna', effort: 'max', visibleOutputTokens: 3000, hardCap: 32000 }),
      32000,
    );
  });
});

describe('stripRejectedParam recovers a reasoning_effort 400', () => {
  test('a 400 naming reasoning_effort removes it', () => {
    const payload = { model: 'weird-future-model', reasoning_effort: 'low', messages: [] };
    const err = { status: 400, error: { message: 'Unrecognized request argument supplied: reasoning_effort', param: 'reasoning_effort' } };
    const next = stripRejectedParam(payload, err);
    assert.ok(next && !('reasoning_effort' in next));
  });
  test('a non-400 is not recovered', () => {
    assert.equal(stripRejectedParam({ reasoning_effort: 'low' }, { status: 500 }), null);
  });
});

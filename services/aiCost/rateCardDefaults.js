/**
 * Seed rate cards copied from the historical in-code table in utils/aiPricing.js.
 * Cached-input rates are stored only when an explicit source rate exists.
 * A missing cached rate stays null so usage is marked PRICING_UNAVAILABLE.
 * gpt-5.6-luna stays unpriced unless OPENAI_GPT_56_LUNA_* env rates are set,
 * matching the previous explicit-unavailable behavior.
 */

const chat = (model, input, output, extras = {}) => ({
  provider: extras.provider || 'openai',
  model,
  displayName: extras.displayName || model,
  inputUsdPerMillionTokens: input,
  cachedInputUsdPerMillionTokens: extras.cachedInputUsdPerMillionTokens ?? null,
  outputUsdPerMillionTokens: output,
  reasoningUsdPerMillionTokens: extras.reasoningUsdPerMillionTokens ?? null,
  imageGenerationUsdPerImage: extras.imageGenerationUsdPerImage ?? null,
  embeddingUsdPerMillionTokens: extras.embeddingUsdPerMillionTokens ?? null,
  source: 'seeded-from-aiPricing',
});

const lunaInput = Number(process.env.OPENAI_GPT_56_LUNA_INPUT_USD_PER_1M || 0);
const lunaOutput = Number(process.env.OPENAI_GPT_56_LUNA_OUTPUT_USD_PER_1M || 0);
const lunaCachedRaw = process.env.OPENAI_GPT_56_LUNA_CACHED_INPUT_USD_PER_1M;
const lunaCached = lunaCachedRaw == null || lunaCachedRaw === '' ? null : Number(lunaCachedRaw);

export const DEFAULT_RATE_CARDS = [
  chat('gpt-4o-mini', 0.15, 0.6, { cachedInputUsdPerMillionTokens: 0.075 }),
  chat('gpt-4o', 5, 15, { cachedInputUsdPerMillionTokens: 2.5 }),
  chat('gpt-4.1', 2, 8),
  chat('gpt-4.1-mini', 0.4, 1.6),
  chat('gpt-4.1-nano', 0.1, 0.4),
  chat('text-embedding-3-small', 0.02, 0.02, { cachedInputUsdPerMillionTokens: 0.02, embeddingUsdPerMillionTokens: 0.02 }),
  chat('text-embedding-3-large', 0.13, 0.13, { cachedInputUsdPerMillionTokens: 0.13, embeddingUsdPerMillionTokens: 0.13 }),
  chat('gemini-3.1-flash-lite', 0.125, 0.75, { provider: 'gemini', cachedInputUsdPerMillionTokens: 0.125 }),
  chat('gemini-3.6-flash', 0.15, 0.6, { provider: 'gemini', cachedInputUsdPerMillionTokens: 0.15 }),
  chat('gemini-3.5-flash-lite', 0.075, 0.3, { provider: 'gemini', cachedInputUsdPerMillionTokens: 0.075 }),
  chat('gemini-2.5-flash', 0.15, 0.6, { provider: 'gemini', cachedInputUsdPerMillionTokens: 0.15 }),
  chat('gemini-2.5-flash-image', 0.15, 0.6, { provider: 'gemini', cachedInputUsdPerMillionTokens: 0.15, imageGenerationUsdPerImage: 0.039 }),
  chat('gemini-2.0-flash', 0.1, 0.4, { provider: 'gemini', cachedInputUsdPerMillionTokens: 0.1 }),
  chat('gemini-3.1-flash', 0.15, 0.6, { provider: 'gemini', cachedInputUsdPerMillionTokens: 0.15 }),
  chat('gpt-image-1', 0, 0, { imageGenerationUsdPerImage: 0.08, cachedInputUsdPerMillionTokens: 0 }),
  chat('dall-e-3', 0, 0, { imageGenerationUsdPerImage: 0.04, cachedInputUsdPerMillionTokens: 0 }),
  ...(lunaInput > 0 || lunaOutput > 0
    ? [chat('gpt-5.6-luna', lunaInput, lunaOutput, { cachedInputUsdPerMillionTokens: Number.isFinite(lunaCached) ? lunaCached : null })]
    : []),
].map((card) => ({
  ...card,
  effectiveFrom: new Date('2020-01-01T00:00:00.000Z'),
  effectiveTo: null,
  active: true,
  longContextThreshold: null,
  longContextInputMultiplier: 1,
  longContextOutputMultiplier: 1,
}));

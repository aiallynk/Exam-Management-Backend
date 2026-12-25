import { calculateRequestCost, selectRateCard } from './pricingEngine.js';
import { inrFromUsdScaled, toSafeNumber } from '../../utils/money.js';

const tokensOf = (usage) => {
  const source = usage && typeof usage === 'object' ? usage : {};
  const input = Math.max(0, Math.floor(Number(source.prompt_tokens ?? source.input_tokens ?? source.inputTokens ?? 0) || 0));
  const output = Math.max(0, Math.floor(Number(source.completion_tokens ?? source.output_tokens ?? source.outputTokens ?? 0) || 0));
  const cached = Math.min(input, Math.max(0, Math.floor(Number(source.cached_input_tokens ?? source.cachedInputTokens ?? source.prompt_tokens_details?.cached_tokens ?? 0) || 0)));
  const reasoning = Math.max(0, Math.floor(Number(source.reasoning_tokens ?? source.reasoningTokens ?? source.completion_tokens_details?.reasoning_tokens ?? 0) || 0));
  const generatedImages = Math.max(0, Math.floor(Number(source.imageCount ?? source.generatedImageCount ?? 0) || 0));
  return { input, output, cached, reasoning, generatedImages };
};

export const attemptHasMeasurableUsage = (attempt) => {
  const tokens = tokensOf(attempt?.usage);
  return tokens.input + tokens.output + tokens.reasoning + tokens.generatedImages > 0;
};

export const sumAttemptUsage = (attempts = []) => attempts.reduce((total, attempt) => {
  const tokens = tokensOf(attempt?.usage);
  total.input += tokens.input;
  total.output += tokens.output;
  total.cached += tokens.cached;
  total.reasoning += tokens.reasoning;
  total.generatedImages += tokens.generatedImages;
  return total;
}, { input: 0, output: 0, cached: 0, reasoning: 0, generatedImages: 0 });

/**
 * One ledger row for the logical operation. Each provider attempt keeps its own
 * usage and cost. The parent estimated cost is the sum of measurable attempts,
 * so a failed call that returned usage is counted and a later success is not
 * a substitute for that earlier charge.
 */
export const priceProviderAttempts = ({
  attempts = [],
  cards = [],
  provider = '',
  fallbackModel = '',
  fxRate = 97,
  questionCount = 0,
  at = new Date(),
} = {}) => {
  const pricedAttempts = attempts.map((attempt, index) => {
    const tokens = tokensOf(attempt?.usage);
    const model = attempt?.model || fallbackModel;
    const rateCard = selectRateCard(cards, { provider, model, at });
    const measurableTokens = tokens.input + tokens.output + tokens.reasoning + tokens.generatedImages;
    const priced = measurableTokens ? calculateRequestCost({
      inputTokens: tokens.input,
      cachedInputTokens: tokens.cached,
      outputTokens: tokens.output,
      reasoningTokens: tokens.reasoning,
      generatedImageCount: tokens.generatedImages,
      rateCard,
      fxRate,
      questionCount: 0,
    }) : {
      pricingSource: 'no_usage',
      pricingUnavailableReason: '',
      estimatedCostUsdScaled: 0n,
      estimatedCostInrScaled: 0n,
    };
    return {
      attemptNumber: attempt.attemptNumber || index + 1,
      status: attempt.status || 'FAILED',
      model,
      latencyMs: Math.max(0, Math.floor(Number(attempt.latencyMs) || 0)),
      providerRequestId: String(attempt.providerRequestId || ''),
      providerResponseId: String(attempt.providerResponseId || ''),
      error: String(attempt.error || '').slice(0, 300),
      usage: tokens,
      pricingSource: priced.pricingSource,
      pricingUnavailableReason: priced.pricingUnavailableReason || '',
      estimatedCostUsdScaled: priced.estimatedCostUsdScaled,
      estimatedCostInrScaled: priced.estimatedCostInrScaled,
    };
  });
  const measurable = pricedAttempts.filter((attempt) => (attempt.usage.input + attempt.usage.output + attempt.usage.reasoning + attempt.usage.generatedImages) > 0);
  const unavailable = measurable.some((attempt) => attempt.pricingSource === 'PRICING_UNAVAILABLE');
  const usd = unavailable ? null : measurable.reduce((sum, attempt) => sum + (attempt.estimatedCostUsdScaled || 0n), 0n);
  const totals = sumAttemptUsage(attempts);
  const questions = Math.max(0, Math.floor(Number(questionCount) || 0));
  return {
    attempts: pricedAttempts.map((attempt) => ({
      ...attempt,
      estimatedCostUsdScaled: attempt.estimatedCostUsdScaled == null ? null : toSafeNumber(attempt.estimatedCostUsdScaled),
      estimatedCostInrScaled: attempt.estimatedCostInrScaled == null ? null : toSafeNumber(attempt.estimatedCostInrScaled),
    })),
    totals,
    pricingSource: unavailable ? 'PRICING_UNAVAILABLE' : (measurable.length ? 'rate_card' : 'no_usage'),
    estimatedCostUsdScaled: usd,
    estimatedCostInrScaled: usd == null ? null : inrFromUsdScaled(usd, fxRate),
    allocationMethod: questions > 0 ? 'equal_split' : '',
    allocatedCostUsdScaled: usd == null || !questions ? null : usd / BigInt(questions),
    fxRateUsed: fxRate,
  };
};

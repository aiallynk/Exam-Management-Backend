import { AI_OPERATIONS } from '../aiEngine/aiOperations.js';
import {
  DEFAULT_USD_TO_INR_RATE,
  inrFromUsdScaled,
  tokenCostUsdScaled,
  toSafeNumber,
} from '../../utils/money.js';

const VISION_OPERATIONS = new Set([
  AI_OPERATIONS.HANDWRITING_EXTRACTION,
  AI_OPERATIONS.ANSWER_SCRIPT_IDENTITY_EXTRACTION,
  AI_OPERATIONS.ANSWER_SCRIPT_VISION,
  AI_OPERATIONS.ANSWER_IMAGE_EVALUATION,
  AI_OPERATIONS.DIAGRAM_RESPONSE_EVALUATION,
  AI_OPERATIONS.VISUAL_RESPONSE_EVALUATION,
  AI_OPERATIONS.QUESTION_IMPORT_ASSISTANCE,
]);

const IMAGE_GENERATION_OPERATIONS = new Set([
  AI_OPERATIONS.QUESTION_IMAGE_GENERATION,
]);

const OPERATION_MODULE = {
  [AI_OPERATIONS.QUESTION_GENERATION]: 'exam-generation',
  [AI_OPERATIONS.CONTENT_GROUNDED_QUESTION_GENERATION]: 'exam-generation',
  [AI_OPERATIONS.QUESTION_REGENERATION]: 'question-bank',
  [AI_OPERATIONS.QUESTION_REPAIR]: 'question-bank',
  [AI_OPERATIONS.QUESTION_IMPORT_ASSISTANCE]: 'question-bank',
  [AI_OPERATIONS.QUESTION_CLASSIFICATION]: 'question-bank',
  [AI_OPERATIONS.COGNITIVE_CLASSIFICATION]: 'question-bank',
  [AI_OPERATIONS.BLOOM_CLASSIFICATION]: 'question-bank',
  [AI_OPERATIONS.QUESTION_EXPLANATION_GENERATION]: 'exam-generation',
  [AI_OPERATIONS.QUESTION_IMAGE_GENERATION]: 'image-question',
  [AI_OPERATIONS.EMBEDDING]: 'content-library',
  [AI_OPERATIONS.HANDWRITING_EXTRACTION]: 'answer-evaluation',
  [AI_OPERATIONS.ANSWER_SCRIPT_IDENTITY_EXTRACTION]: 'answer-evaluation',
  [AI_OPERATIONS.ANSWER_SCRIPT_VISION]: 'answer-evaluation',
  [AI_OPERATIONS.ANSWER_TEXT_EVALUATION]: 'answer-evaluation',
  [AI_OPERATIONS.ANSWER_RUBRIC_EVALUATION]: 'answer-evaluation',
  [AI_OPERATIONS.ANSWER_IMAGE_EVALUATION]: 'answer-evaluation',
  [AI_OPERATIONS.DIAGRAM_RESPONSE_EVALUATION]: 'answer-evaluation',
  [AI_OPERATIONS.VISUAL_RESPONSE_EVALUATION]: 'answer-evaluation',
  [AI_OPERATIONS.FORMATIVE_ANSWER_FEEDBACK]: 'student-assistant',
  [AI_OPERATIONS.MISCONCEPTION_ANALYSIS]: 'student-assistant',
  [AI_OPERATIONS.EVALUATION_EXPLANATION]: 'answer-evaluation',
  [AI_OPERATIONS.GUIDELINE_INTERPRETATION]: 'admin',
  [AI_OPERATIONS.CONTENT_METADATA_ENRICHMENT]: 'content-library',
};

export const classifyAiOperation = (operation = '', extras = {}) => {
  const op = String(operation || '');
  const generatedImages = IMAGE_GENERATION_OPERATIONS.has(op) || Number(extras.generatedImageCount) > 0;
  const vision = VISION_OPERATIONS.has(op) || Number(extras.imageInputCount) > 0 || extras.hasImage === true;
  let modality = 'text';
  if (generatedImages && vision) modality = 'text_image';
  else if (generatedImages) modality = 'image';
  else if (vision) modality = 'text_image';
  else if (op === AI_OPERATIONS.EMBEDDING) modality = 'other';
  return {
    module: extras.module || OPERATION_MODULE[op] || 'analytics',
    feature: extras.feature || op.toLowerCase() || 'unknown',
    operation: op || extras.operation || 'unknown',
    requestType: extras.requestType || op.toLowerCase() || 'other',
    modality,
    hasImage: vision || generatedImages,
    imageInput: vision && !generatedImages,
    imageGeneration: generatedImages,
    lifecycleRole: lifecycleRoleForOperation(op),
  };
};

export const lifecycleRoleForOperation = (operation = '') => {
  const op = String(operation || '');
  if (op === AI_OPERATIONS.QUESTION_GENERATION || op === AI_OPERATIONS.CONTENT_GROUNDED_QUESTION_GENERATION) return 'initial_generation';
  if (op === AI_OPERATIONS.QUESTION_REGENERATION) return 'regeneration';
  if ([AI_OPERATIONS.QUESTION_REPAIR, AI_OPERATIONS.QUESTION_CLASSIFICATION, AI_OPERATIONS.COGNITIVE_CLASSIFICATION, AI_OPERATIONS.BLOOM_CLASSIFICATION].includes(op) || /GROUNDING|QUALITY/.test(op)) return 'quality_review';
  if (op === AI_OPERATIONS.QUESTION_IMAGE_GENERATION) return 'image_generation';
  return 'other';
};

export const mergeQuestionAllocation = ({ parentUsdScaled = 0, parentInrScaled = 0, existingIds = [], questionIds = [] } = {}) => {
  const merged = [...new Set([...existingIds, ...questionIds].map((id) => String(id || '')).filter(Boolean))];
  const count = merged.length;
  const parentUsd = parentUsdScaled == null ? null : BigInt(parentUsdScaled);
  const parentInr = parentInrScaled == null ? null : BigInt(parentInrScaled);
  return {
    questionIds: merged,
    allocationMethod: count ? 'equal_split' : '',
    allocationLabel: count ? 'Allocated Cost / Question' : '',
    allocatedUsdScaled: parentUsd == null || !count ? null : parentUsd / BigInt(count),
    allocatedInrScaled: parentInr == null || !count ? null : parentInr / BigInt(count),
  };
};

export const selectRateCard = (cards, { provider, model, at = new Date() } = {}) => {
  const when = at instanceof Date ? at.getTime() : new Date(at).getTime();
  const providerName = String(provider || '').toLowerCase();
  const modelName = String(model || '').toLowerCase();
  const matches = (cards || []).filter((card) => {
    if (card.active === false) return false;
    const from = new Date(card.effectiveFrom || 0).getTime();
    const to = card.effectiveTo ? new Date(card.effectiveTo).getTime() : Number.POSITIVE_INFINITY;
    if (Number.isNaN(from) || when < from || when >= to) return false;
    const cardProvider = String(card.provider || '').toLowerCase();
    const cardModel = String(card.model || '').toLowerCase();
    const providerOk = !providerName || cardProvider === providerName || providerName.startsWith('mock');
    return providerOk && (modelName === cardModel || modelName.startsWith(`${cardModel}-`) || modelName.startsWith(`${cardModel}.`));
  });
  matches.sort((left, right) => String(right.model).length - String(left.model).length || new Date(right.effectiveFrom) - new Date(left.effectiveFrom));
  return matches[0] || null;
};

const component = (tokens, rate) => ({
  tokens: Math.max(0, Math.floor(Number(tokens) || 0)),
  usdScaled: tokenCostUsdScaled(tokens, rate),
});

export const calculateRequestCost = ({
  inputTokens = 0,
  cachedInputTokens = 0,
  outputTokens = 0,
  reasoningTokens = 0,
  imageInputCount = 0,
  generatedImageCount = 0,
  rateCard = null,
  fxRate = DEFAULT_USD_TO_INR_RATE,
  questionCount = 0,
} = {}) => {
  const input = Math.max(0, Math.floor(Number(inputTokens) || 0));
  const cached = Math.min(input, Math.max(0, Math.floor(Number(cachedInputTokens) || 0)));
  const uncached = Math.max(input - cached, 0);
  const output = Math.max(0, Math.floor(Number(outputTokens) || 0));
  const reasoning = Math.max(0, Math.floor(Number(reasoningTokens) || 0));
  if (!rateCard) {
    const hadUsage = input + output + cached + reasoning + Number(generatedImageCount || 0) + Number(imageInputCount || 0) > 0;
    return {
      pricingSource: hadUsage ? 'PRICING_UNAVAILABLE' : 'no_usage',
      pricingUnavailableReason: hadUsage ? 'no_rate_card' : '',
      reconciliationStatus: 'unavailable',
      uncachedInputTokens: uncached,
      cachedInputTokens: cached,
      estimatedCostUsdScaled: hadUsage ? null : 0n,
      estimatedCostInrScaled: hadUsage ? null : 0n,
      fxRateUsed: fxRate,
      components: {},
      allocationMethod: questionCount > 0 ? 'equal_split' : null,
      allocatedCostUsdScaled: hadUsage ? null : 0n,
      questionCount,
      label: 'Estimated Request Cost',
    };
  }
  if (cached > 0 && (rateCard.cachedInputUsdPerMillionTokens == null)) {
    return {
      pricingSource: 'PRICING_UNAVAILABLE',
      pricingUnavailableReason: 'cached_input_rate_missing',
      reconciliationStatus: 'unavailable',
      uncachedInputTokens: uncached,
      cachedInputTokens: cached,
      estimatedCostUsdScaled: null,
      estimatedCostInrScaled: null,
      fxRateUsed: fxRate,
      components: {},
      allocationMethod: null,
      allocatedCostUsdScaled: null,
      questionCount,
      label: 'Estimated Request Cost',
    };
  }
  if (Number(generatedImageCount) > 0 && rateCard.imageGenerationUsdPerImage == null) {
    return {
      pricingSource: 'PRICING_UNAVAILABLE',
      pricingUnavailableReason: 'image_generation_rate_missing',
      reconciliationStatus: 'unavailable',
      uncachedInputTokens: uncached,
      cachedInputTokens: cached,
      estimatedCostUsdScaled: null,
      estimatedCostInrScaled: null,
      fxRateUsed: fxRate,
      components: {},
      allocationMethod: null,
      allocatedCostUsdScaled: null,
      questionCount,
      label: 'Estimated Request Cost',
    };
  }

  const uncachedCost = component(uncached, rateCard.inputUsdPerMillionTokens);
  const cachedCost = component(cached, rateCard.cachedInputUsdPerMillionTokens ?? 0);
  const outputCost = component(output, rateCard.outputUsdPerMillionTokens);
  const reasoningIndependent = rateCard.reasoningUsdPerMillionTokens != null && Number(rateCard.reasoningUsdPerMillionTokens) > 0;
  const reasoningCost = reasoningIndependent ? component(reasoning, rateCard.reasoningUsdPerMillionTokens) : { tokens: reasoning, usdScaled: 0n };
  const imageGen = BigInt(Math.max(0, Math.floor(Number(generatedImageCount) || 0))) * tokenCostUsdScaled(1_000_000, rateCard.imageGenerationUsdPerImage || 0);
  const imageIn = BigInt(Math.max(0, Math.floor(Number(imageInputCount) || 0))) * tokenCostUsdScaled(1_000_000, rateCard.imageInputUsdPerImage || 0);
  const embedding = rateCard.embeddingUsdPerMillionTokens != null && String(rateCard.model || '').includes('embedding')
    ? component(input, rateCard.embeddingUsdPerMillionTokens)
    : { tokens: 0, usdScaled: 0n };
  const tokenUsd = embedding.usdScaled > 0n
    ? embedding.usdScaled
    : uncachedCost.usdScaled + cachedCost.usdScaled + outputCost.usdScaled + reasoningCost.usdScaled;
  const estimatedCostUsdScaled = tokenUsd + imageGen + imageIn;
  const questions = Math.max(0, Math.floor(Number(questionCount) || 0));
  const allocated = questions > 0 ? estimatedCostUsdScaled / BigInt(questions) : 0n;
  return {
    pricingSource: 'rate_card',
    rateCardModel: rateCard.model,
    reconciliationStatus: 'locally_calculated',
    uncachedInputTokens: uncached,
    cachedInputTokens: cached,
    estimatedCostUsdScaled,
    estimatedCostInrScaled: inrFromUsdScaled(estimatedCostUsdScaled, fxRate),
    fxRateUsed: Number(fxRate) || DEFAULT_USD_TO_INR_RATE,
    components: {
      uncachedInputUsdScaled: toSafeNumber(uncachedCost.usdScaled),
      cachedInputUsdScaled: toSafeNumber(cachedCost.usdScaled),
      outputUsdScaled: toSafeNumber(outputCost.usdScaled),
      reasoningUsdScaled: toSafeNumber(reasoningCost.usdScaled),
      imageGenerationUsdScaled: toSafeNumber(imageGen),
      imageInputUsdScaled: toSafeNumber(imageIn),
      embeddingUsdScaled: toSafeNumber(embedding.usdScaled),
    },
    allocationMethod: questions > 0 ? 'equal_split' : null,
    allocatedCostUsdScaled: allocated,
    allocatedCostInrScaled: questions > 0 ? inrFromUsdScaled(allocated, fxRate) : 0n,
    questionCount: questions,
    label: 'Estimated Request Cost',
    allocationLabel: questions > 0 ? 'Allocated Cost / Question' : null,
  };
};

export const publicUsageDto = (record) => {
  const source = record?.toObject ? record.toObject() : { ...record };
  const blocked = /api[_-]?key|secret|authorization|password|bearer|sk-|AIza/i;
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
      if (blocked.test(key) || (typeof child === 'string' && blocked.test(child) && child.length > 20)) return [];
      return [[key, walk(child)]];
    }));
  };
  return walk(source);
};

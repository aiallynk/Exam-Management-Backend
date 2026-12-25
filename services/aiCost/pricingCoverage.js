import { AI_OPERATIONS } from '../aiEngine/aiOperations.js';
import { selectRateCard } from './pricingEngine.js';

const modalityFor = (model, operation) => {
  if (String(model).includes('embedding') || operation === AI_OPERATIONS.EMBEDDING) return ['embeddings'];
  if (operation === AI_OPERATIONS.QUESTION_IMAGE_GENERATION || String(model).includes('image') || String(model).startsWith('dall-e') || String(model).startsWith('gpt-image')) {
    return ['image_generation'];
  }
  if ([
    AI_OPERATIONS.HANDWRITING_EXTRACTION,
    AI_OPERATIONS.ANSWER_SCRIPT_VISION,
    AI_OPERATIONS.ANSWER_IMAGE_EVALUATION,
    AI_OPERATIONS.QUESTION_IMPORT_ASSISTANCE,
  ].includes(operation)) return ['text_input', 'output', 'vision_input'];
  return ['text_input', 'cached_input', 'output'];
};

const gapFor = (card, modality) => {
  if (!card) return 'no_rate_card';
  if (modality === 'text_input' && !(Number(card.inputUsdPerMillionTokens) > 0)) return 'text_input';
  if (modality === 'cached_input' && card.cachedInputUsdPerMillionTokens == null) return 'cached_input';
  if (modality === 'output' && !(Number(card.outputUsdPerMillionTokens) > 0) && modality !== 'image_generation') return 'output';
  if (modality === 'embeddings' && card.embeddingUsdPerMillionTokens == null && !(Number(card.inputUsdPerMillionTokens) > 0)) return 'embeddings';
  if (modality === 'image_generation' && card.imageGenerationUsdPerImage == null) return 'image_generation';
  if (modality === 'vision_input' && !(Number(card.inputUsdPerMillionTokens) > 0)) return 'vision_input';
  return '';
};

export const activeModelRoutes = (runtime = {}) => {
  const rows = [
    ['openai', runtime.openaiQuestionModel, AI_OPERATIONS.QUESTION_GENERATION, 'text'],
    ['openai', runtime.openaiModel, AI_OPERATIONS.QUESTION_GENERATION, 'text'],
    ['openai', runtime.openaiClassificationModel, AI_OPERATIONS.QUESTION_CLASSIFICATION, 'text'],
    ['openai', runtime.openaiEmbeddingModel, AI_OPERATIONS.EMBEDDING, 'embeddings'],
    ['gemini', runtime.geminiEvaluationModel, AI_OPERATIONS.ANSWER_RUBRIC_EVALUATION, 'evaluation'],
    ['gemini', runtime.geminiVisionModel, AI_OPERATIONS.HANDWRITING_EXTRACTION, 'vision'],
    ['gemini', runtime.geminiHandwritingModel, AI_OPERATIONS.HANDWRITING_EXTRACTION, 'vision'],
    ['gemini', runtime.geminiImageModel, AI_OPERATIONS.QUESTION_IMAGE_GENERATION, 'image generation'],
  ];
  const seen = new Set();
  return rows.flatMap(([provider, model, operation, usage]) => {
    const name = String(model || '').trim();
    if (!name) return [];
    const key = `${provider}|${name}|${operation}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ provider, model: name, operation, usage }];
  });
};
export const buildPricingCoverage = ({ routes = [], cards = [], at = new Date() } = {}) => routes.map((route) => {
  const modalities = modalityFor(route.model, route.operation);
  const card = selectRateCard(cards, { provider: route.provider, model: route.model, at });
  const gaps = modalities.map((modality) => gapFor(card, modality)).filter(Boolean);
  return {
    provider: route.provider,
    model: route.model,
    operation: route.operation,
    usage: route.usage || modalities[0],
    modalities,
    pricingSource: gaps.length ? 'PRICING_UNAVAILABLE' : 'rate_card',
    gaps,
    rateCardModel: card?.model || '',
  };
});

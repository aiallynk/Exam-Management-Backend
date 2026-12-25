import { assessGroundingConfidence } from './groundingValidatorService.js';

const materialFields = [
  'questionText', 'questionType', 'questionFormat', 'options', 'matchingPairs',
  'correctAnswer', 'passage', 'paragraphGroupId', 'imageUrl', 'imageBase64', 'generatedImage',
];

const comparable = (value) => JSON.stringify(value ?? null);

export const hasMaterialSourceQuestionEdit = (before = {}, after = {}) =>
  materialFields.some((field) => comparable(before[field]) !== comparable(after[field]));

export const applySourceRevalidationResult = ({ provenance = {}, result = {}, evidenceChunks = [] } = {}) => {
  const verdict = result.verdict || (result.grounded ? 'SUPPORTED' : 'UNSUPPORTED');
  const confidence = assessGroundingConfidence({
    score: result.score,
    verdict,
    groundingMode: provenance.groundingMode,
    evidenceChunks,
  });
  return {
    ...provenance,
    groundingVerdict: verdict,
    groundingConfidence: confidence.confidence,
    groundingBand: confidence.band,
    revalidationState: result.grounded ? 'CURRENT' : 'SOURCE_REFERENCE_NEEDS_REVALIDATION',
  };
};


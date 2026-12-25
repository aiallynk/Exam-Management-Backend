import { normalizeQuestionType } from '../utils/questionTypeRegistry.js';

// A stimulus is deliberately separate from Question.questionType. A passage
// can support normal MCQ/FIB/short-answer/essay response types without
// inventing combined enums such as PASSAGE_MCQ or PASSAGE_FIB.
export const SOURCE_STIMULUS_TYPES = Object.freeze(['PASSAGE']);

export const SOURCE_STIMULUS_RESPONSE_TYPES = Object.freeze([
  'MULTIPLE_CHOICE',
  'MULTIPLE_OPTIONS',
  'TRUE_FALSE',
  'FILL_IN_THE_BLANK',
  'SHORT_ANSWER',
  'PARAGRAPH',
  'ESSAY',
  'ESSAY_LETTER',
  'ESSAY_STORY',
]);

export class SourceStimulusPlanError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SourceStimulusPlanError';
    this.statusCode = 400;
    this.code = 'SOURCE_STIMULUS_PLAN_INVALID';
  }
}

const positiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const normalizeSourceStimulusPlan = ({ sourceStimulus, targetCount = 0 } = {}) => {
  const raw = sourceStimulus && typeof sourceStimulus === 'object' && !Array.isArray(sourceStimulus)
    ? sourceStimulus
    : {};
  const enabled = raw.enabled === true;
  if (!enabled) return { enabled: false };

  const requestedCount = Math.max(0, Number.parseInt(targetCount, 10) || 0);
  const stimulusType = String(raw.stimulusType || 'PASSAGE').trim().toUpperCase();
  if (!SOURCE_STIMULUS_TYPES.includes(stimulusType)) {
    throw new SourceStimulusPlanError('Only the supported PASSAGE source stimulus is available for this generation request.');
  }
  const questionsPerStimulus = positiveInt(raw.questionsPerStimulus, 4);
  if (questionsPerStimulus < 2 || questionsPerStimulus > 14) {
    throw new SourceStimulusPlanError('Questions per shared passage must be between 2 and 14.');
  }
  if (requestedCount < 2) {
    throw new SourceStimulusPlanError('A shared source passage requires at least two requested questions.');
  }
  return {
    enabled: true,
    stimulusType,
    questionsPerStimulus: Math.min(questionsPerStimulus, requestedCount),
  };
};

export const assertSourceStimulusResponseTypes = (questionTypes = []) => {
  const unsupported = [...new Set((Array.isArray(questionTypes) ? questionTypes : [])
    .map(normalizeQuestionType)
    .filter(Boolean)
    .filter((type) => !SOURCE_STIMULUS_RESPONSE_TYPES.includes(type)))];
  if (unsupported.length) {
    throw new SourceStimulusPlanError(
      `Shared source passages do not support: ${unsupported.join(', ')}. Choose a current response type such as MCQ, fill in the blank, short answer, or essay.`,
    );
  }
};

export const sourceStimulusInternals = Object.freeze({ positiveInt });

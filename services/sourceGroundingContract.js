import { normalizeQuestionType } from '../utils/questionTypeRegistry.js';

// The source-grounding requirement is deliberately centralised here instead
// of being inferred from an LLM prompt or scattered through validators.  A
// requested pedagogical form determines the evidence it needs; it never
// turns a broad subject word into source support.
export const SOURCE_GROUNDING_CLASSES = Object.freeze({
  DIRECT_FACT: 'DIRECT_FACT',
  PASSAGE_ANCHORED: 'PASSAGE_ANCHORED',
  CONTEXT_CREATIVE: 'CONTEXT_CREATIVE',
  STRUCTURED_APPLICATION: 'STRUCTURED_APPLICATION',
});

const DIRECT = Object.freeze({ kind: SOURCE_GROUNDING_CLASSES.DIRECT_FACT, groundingMode: 'DIRECT' });
const APPLICATION = Object.freeze({ kind: SOURCE_GROUNDING_CLASSES.STRUCTURED_APPLICATION, groundingMode: 'DIRECT' });
const CREATIVE = Object.freeze({
  kind: SOURCE_GROUNDING_CLASSES.CONTEXT_CREATIVE,
  groundingMode: 'CONTEXT_DERIVED',
  minMeaningfulAnchors: 2,
  requiresStimulus: true,
});

export const SOURCE_GROUNDING_REQUIREMENTS = Object.freeze({
  PARAGRAPH: Object.freeze({
    kind: SOURCE_GROUNDING_CLASSES.PASSAGE_ANCHORED,
    groundingMode: 'PASSAGE_ANCHORED',
    requiresStimulus: true,
    requiresPassage: true,
    minPassageCharacters: 240,
    minMeaningfulAnchors: 2,
  }),
  ESSAY: CREATIVE,
  ESSAY_STORY: CREATIVE,
  ESSAY_LETTER: CREATIVE,
  MULTIPLE_CHOICE: DIRECT,
  MULTIPLE_OPTIONS: DIRECT,
  TRUE_FALSE: DIRECT,
  FILL_IN_THE_BLANK: DIRECT,
  SHORT_ANSWER: DIRECT,
  NUMBER: DIRECT,
  MATCHING: DIRECT,
  CODING: APPLICATION,
});

export const getSourceGroundingRequirement = (questionType) =>
  SOURCE_GROUNDING_REQUIREMENTS[normalizeQuestionType(questionType)] || DIRECT;

const STOPWORDS = new Set(
  'the a an and or but of to in on for from by with without at as is are was were be been being this that these those it its they their them we you your our can could should would will may might must do does did have has had what which who whom when where why how write compose create explain discuss describe analyse analyze read use using based source passage text question answer response task student learner following about related topic focus'.split(' ')
);

// Broad school-subject labels alone never identify a source-specific
// pedagogical dependency. They are intentionally ignored when judging a
// creative/contextual prompt, while they remain usable as retrieval hints.
const BROAD_SUBJECT_TERMS = new Set([
  'english', 'science', 'history', 'geography', 'mathematics', 'maths', 'math',
  'biology', 'chemistry', 'physics', 'social', 'studies', 'language', 'literature',
  'general', 'knowledge', 'environment', 'education', 'subject',
]);

const CREATIVE_FRAMING_TERMS = new Set([
  ...STOPWORDS,
  'essay', 'story', 'letter', 'paragraph', 'formal', 'informal', 'creative',
  'inspired', 'imagine', 'scenario', 'case', 'study', 'authority', 'municipal',
]);

const tokenise = (value, { removeFraming = false } = {}) =>
  String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !STOPWORDS.has(word) && !(removeFraming && CREATIVE_FRAMING_TERMS.has(word)));

const normaliseWhitespace = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();

const unique = (values) => [...new Set(values)];

const meaningfulTerms = (value) =>
  unique(tokenise(value, { removeFraming: true }).filter((word) => !BROAD_SUBJECT_TERMS.has(word)));

const meaningfulPhraseMatches = (questionText, sourceText) => {
  const terms = meaningfulTerms(questionText);
  const source = normaliseWhitespace(sourceText);
  for (let index = 0; index < terms.length - 1; index += 1) {
    const phrase = `${terms[index]} ${terms[index + 1]}`;
    if (source.includes(phrase)) return phrase;
  }
  return null;
};

export const isUsableSourcePassage = (text, minimumCharacters = 240) => {
  const trimmed = String(text || '').trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  return trimmed.length >= minimumCharacters && words.length >= 40 && meaningfulTerms(trimmed).length >= 6;
};

export const sourceRoleForResourceType = (resourceType) => {
  const type = String(resourceType || '').toUpperCase();
  if (['PAST_PAPER', 'MODEL_PAPER', 'QUESTION_MATERIAL'].includes(type)) return 'STYLE_PATTERN';
  if (['TEXTBOOK', 'BOOK', 'CHAPTER', 'SYLLABUS', 'CURRICULUM_DOCUMENT', 'TEACHER_NOTES', 'STUDY_MATERIAL', 'LESSON_MATERIAL', 'REFERENCE', 'REFERENCE_MATERIAL', 'NOTES'].includes(type)) return 'KNOWLEDGE_STIMULUS';
  return 'GENERAL_SOURCE';
};

export const buildTypeAwareRetrievalIntent = ({ topic = '', instructions = '', questionType } = {}) => {
  const type = normalizeQuestionType(questionType) || 'MULTIPLE_CHOICE';
  const requirement = getSourceGroundingRequirement(type);
  const typeIntent = requirement.kind === SOURCE_GROUNDING_CLASSES.PASSAGE_ANCHORED
    ? 'Find a coherent explanatory or narrative prose passage that can be shown verbatim to a student as the stimulus.'
    : requirement.kind === SOURCE_GROUNDING_CLASSES.CONTEXT_CREATIVE
      ? type === 'ESSAY_STORY'
        ? 'Find a concrete narrative event, people, setting, conflict, or theme that can anchor a story-writing task.'
        : type === 'ESSAY_LETTER'
          ? 'Find a concrete issue, affected people or entity, and action situation suitable for a real communication task.'
          : 'Find a concrete issue, claim, event, theme, or argument suitable for an analytical essay task.'
      : requirement.kind === SOURCE_GROUNDING_CLASSES.STRUCTURED_APPLICATION
        ? 'Find source-backed rules, constraints, examples, or procedures suitable for an application task.'
        : 'Find answer-bearing facts, definitions, relationships, and explicit evidence needed to answer an objective question.';
  return [
    `Requested question type: ${type}.`,
    typeIntent,
    topic ? `Topic/focus: ${topic}.` : '',
    instructions ? `Creator instructions: ${instructions}.` : '',
  ].filter(Boolean).join(' ');
};

export const assessSourceDependency = ({ questionType, questionText, passage = '', evidenceChunks = [], requiresStimulus = false } = {}) => {
  const requirement = getSourceGroundingRequirement(questionType);
  const sourceText = (Array.isArray(evidenceChunks) ? evidenceChunks : [])
    .map((chunk) => String(chunk?.text || ''))
    .filter(Boolean)
    .join('\n');
  const questionTerms = meaningfulTerms(questionText);
  const sourceTerms = new Set(meaningfulTerms(sourceText));
  const matchedAnchors = questionTerms.filter((term) => sourceTerms.has(term));
  const matchingPhrase = meaningfulPhraseMatches(questionText, sourceText);
  const genericTopicOnly = questionTerms.length < 2 && !matchingPhrase;
  const anchorScore = questionTerms.length
    ? Math.min(1, matchedAnchors.length / Math.min(2, questionTerms.length))
    : 0;

  if (requirement.kind === SOURCE_GROUNDING_CLASSES.PASSAGE_ANCHORED || requiresStimulus) {
    const usablePassage = isUsableSourcePassage(passage, requirement.minPassageCharacters);
    const passageTerms = meaningfulTerms(passage);
    // A candidate-facing source stimulus may have presentation-only lines
    // (page number, file name, duplicate header) removed. Its raw chunk is
    // still the provenance authority, so accept that deterministic derivative
    // only when all meaningful displayed terms remain in the raw evidence.
    const passageIsAuthoritative = usablePassage && (
      normaliseWhitespace(sourceText).includes(normaliseWhitespace(passage))
      || (requiresStimulus && passageTerms.length >= 6 && passageTerms.every((term) => sourceTerms.has(term)))
    );
    const hasTaskAnchor = matchedAnchors.length >= (requirement.minMeaningfulAnchors || 2) || Boolean(matchingPhrase);
    return {
      valid: passageIsAuthoritative && hasTaskAnchor && !genericTopicOnly,
      score: Number(((passageIsAuthoritative ? 0.6 : 0) + (anchorScore * 0.4)).toFixed(3)),
      reason: !usablePassage
        ? 'PASSAGE_REQUIRED'
        : !passageIsAuthoritative
          ? 'PASSAGE_NOT_FROM_EVIDENCE'
          : !hasTaskAnchor || genericTopicOnly
            ? 'WEAK_SOURCE_ANCHORS'
            : null,
      matchedAnchors: unique(matchedAnchors),
      matchingPhrase,
    };
  }

  if (requirement.kind === SOURCE_GROUNDING_CLASSES.CONTEXT_CREATIVE) {
    const hasConcreteAnchor = matchedAnchors.length >= requirement.minMeaningfulAnchors || Boolean(matchingPhrase);
    return {
      valid: hasConcreteAnchor && !genericTopicOnly,
      score: Number(anchorScore.toFixed(3)),
      reason: hasConcreteAnchor && !genericTopicOnly ? null : 'WEAK_SOURCE_ANCHORS',
      matchedAnchors: unique(matchedAnchors),
      matchingPhrase,
    };
  }

  // Objective questions have a separate proposition-and-answer grounding
  // verifier. This score is an additional source-dependency quality signal:
  // it helps reject a medium/hard prompt that is only loosely related to the
  // retrieved material without pretending lexical overlap alone proves truth.
  return {
    valid: true,
    score: Number(anchorScore.toFixed(3)),
    reason: null,
    matchedAnchors: unique(matchedAnchors),
    matchingPhrase,
  };
};

export const isGenericPedagogicalFiller = ({ questionType, questionText } = {}) => {
  const type = normalizeQuestionType(questionType);
  if (!['PARAGRAPH', 'ESSAY', 'ESSAY_STORY', 'ESSAY_LETTER'].includes(type)) return false;
  const terms = meaningfulTerms(questionText);
  const text = normaliseWhitespace(questionText);
  const genericShape = /^(?:write|compose|create|respond|answer)\b/.test(text)
    && /\b(?:essay|story|letter|paragraph)\b/.test(text);
  // Structural rather than literal-only: "Sample paragraph question about
  // English?" and a reworded topic-only equivalent both have fewer than two
  // non-generic content terms. A real supplement still needs a concrete task,
  // while source-grounded forms additionally pass the evidence-anchor check.
  return terms.length < 2 || (genericShape && terms.length < 3);
};

// The preflight uses the same type contract, not a global chunk count. It
// indicates only whether type-specific *candidates* exist; final generation
// still owns exact count, grounding and novelty decisions.
export const countTypeSpecificEvidenceCandidates = ({ questionType, chunks = [] } = {}) => {
  const requirement = getSourceGroundingRequirement(questionType);
  const usable = (Array.isArray(chunks) ? chunks : []).filter((chunk) => {
    const text = String(chunk?.text || '');
    if (requirement.kind === SOURCE_GROUNDING_CLASSES.PASSAGE_ANCHORED) {
      return isUsableSourcePassage(text, requirement.minPassageCharacters);
    }
    if (requirement.kind === SOURCE_GROUNDING_CLASSES.CONTEXT_CREATIVE) {
      return text.trim().length >= 120 && meaningfulTerms(text).length >= 6;
    }
    return text.trim().length >= 30 && meaningfulTerms(text).length >= 2;
  });
  return usable.length;
};

export const sourceGroundingInternals = Object.freeze({ meaningfulTerms, normaliseWhitespace, BROAD_SUBJECT_TERMS });

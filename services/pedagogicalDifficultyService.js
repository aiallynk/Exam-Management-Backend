// A small deterministic floor for the meaning of "hard". It does not try to
// grade every question; it rejects the unmistakably trivial, direct-recall
// shapes that otherwise slip through a source-grounding check unchanged.

const HIGHER_ORDER_TERMS = /\b(?:analyse|analyze|compare|contrast|infer|deduce|predict|evaluate|justify|assess|synthesi[sz]e|explain\s+(?:how|why|the\s+(?:effect|relationship|result))|reason(?:ing)?|conclusion|best\s+explains|most\s+likely|evidence)\b/i;
const DIRECT_RECALL_START = /^\s*(?:what\s+(?:is|are|was|were|does|did)|who\s+(?:is|are|was|were|did)|when\b|where\b|which\s+(?:term|word|fact|year|person)|name\b|identify\b|define\b|list\b|state\b|recall\b)/i;
const SIMPLE_BLANK = /(?:^|\s)(?:_{3,}|\[\s*blank\s*\]|fill\s+in\s+the\s+blank)(?:\s|$)/i;

export const assessPedagogicalDifficulty = ({ questionType, questionText, difficulty = 'medium' } = {}) => {
  const requested = String(difficulty || 'medium').toLowerCase();
  if (!['hard', 'ultra_hard'].includes(requested)) return { valid: true, reason: null };

  const text = String(questionText || '').trim();
  const higherOrder = HIGHER_ORDER_TERMS.test(text);
  const directRecall = DIRECT_RECALL_START.test(text);
  const type = String(questionType || '').toUpperCase();

  if (!text || (directRecall && !higherOrder)) {
    return { valid: false, reason: 'DIFFICULTY_MISMATCH', detail: 'Hard questions cannot be a direct fact lookup.' };
  }
  if (type === 'FILL_IN_THE_BLANK' && SIMPLE_BLANK.test(text) && !higherOrder) {
    return { valid: false, reason: 'DIFFICULTY_MISMATCH', detail: 'A hard fill-in-the-blank needs contextual reasoning, not an isolated missing word.' };
  }
  if (['SHORT_ANSWER', 'ESSAY', 'ESSAY_LETTER', 'ESSAY_STORY', 'PARAGRAPH'].includes(type) && !higherOrder) {
    return { valid: false, reason: 'DIFFICULTY_MISMATCH', detail: 'A hard written response needs an explicit analytical or evaluative operation.' };
  }
  return { valid: true, reason: null };
};

export const pedagogicalDifficultyInternals = Object.freeze({ HIGHER_ORDER_TERMS, DIRECT_RECALL_START, SIMPLE_BLANK });

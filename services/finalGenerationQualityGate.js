import { canonicalizeQuestionText } from './noveltyService.js';
import { evaluateQuestionRepeatPolicy, REPEAT_POLICIES, classifyRepeatRelationship } from './questionMemoryService.js';
import { probeNovelty, reserveNovelty } from './noveltyService.js';
import { isGenericPedagogicalFiller } from './sourceGroundingContract.js';

const tokenSet = (text) => new Set(canonicalizeQuestionText(text).split(' ').filter((word) => word.length > 2));

const isNearDuplicate = (left, right) => {
  const a = tokenSet(left?.questionText);
  const b = tokenSet(right?.questionText);
  if (!a.size || !b.size) return canonicalizeQuestionText(left?.questionText) === canonicalizeQuestionText(right?.questionText);
  let shared = 0;
  a.forEach((term) => { if (b.has(term)) shared += 1; });
  const lexicalOverlap = shared / Math.max(a.size, b.size);
  const numbers = (value) => canonicalizeQuestionText(value).match(/\d+(?:\.\d+)?/g) || [];
  const sameNumbers = JSON.stringify(numbers(left?.questionText)) === JSON.stringify(numbers(right?.questionText));
  const answer = (question) => canonicalizeQuestionText(
    typeof question?.correctAnswer === 'string'
      ? question.correctAnswer
      : JSON.stringify(question?.correctAnswer ?? ''),
  );
  const sameAnswer = answer(left) === answer(right);
  // Semantic/topic overlap alone is not duplicate proof. A final rejection
  // needs a near-verbatim stem plus the same data and answer artifact.
  return lexicalOverlap >= 0.92 && sameNumbers && sameAnswer;
};

const sameExactText = (left, right) => canonicalizeQuestionText(left?.questionText) === canonicalizeQuestionText(right?.questionText);

const baseBlueprint = ({ question, topic, difficulty }) => ({
  topic,
  concept: question?.category || question?.title || topic,
  answerFingerprint: question?.correctAnswer,
  questionType: question?.questionType,
  difficulty,
});

// Final defense-in-depth gate. Candidate pools already reserve novelty for
// grounded questions; this gate catches mistakes introduced by retries,
// supplementation or a later merge, and gives previously-unreserved
// supplements the same tenant/history checks before they can leave the API.
export const applyFinalGenerationQualityGate = async ({
  tenantId,
  userId,
  generationRunId,
  questions = [],
  topic = '',
  difficulty = 'medium',
  memoryPolicy = null,
  repeatPolicyFn = evaluateQuestionRepeatPolicy,
  noveltyProbeFn = probeNovelty,
  noveltyReserveFn = reserveNovelty,
} = {}) => {
  const accepted = [];
  const rejected = [];
  const resolvedPolicy = memoryPolicy || {
    exact: REPEAT_POLICIES.BLOCK,
    semantic: REPEAT_POLICIES.WARN,
    recentUsage: REPEAT_POLICIES.REGENERATE,
  };

  for (const question of Array.isArray(questions) ? questions : []) {
    if (!question?.questionText || !question?.questionType) {
      rejected.push({ reason: 'INVALID_SHAPE', question });
      continue;
    }
    if (isGenericPedagogicalFiller(question)) {
      rejected.push({ reason: 'GENERIC_FILLER', question });
      continue;
    }
    const duplicate = accepted.find((prior) => sameExactText(prior, question) || isNearDuplicate(prior, question));
    if (duplicate) {
      rejected.push({ reason: sameExactText(duplicate, question) ? 'DUPLICATE_BATCH_EXACT' : 'DUPLICATE_BATCH_NEAR', question });
      continue;
    }

    // Grounded candidates were atomically reserved by the candidate pool.
    // Supplements were not, so apply the same history/novelty sequence here.
    const alreadyReserved = Boolean(question?.provenance?.noveltySignatures?.exact);
    if (!alreadyReserved) {
      const blueprint = baseBlueprint({ question, topic, difficulty });
      // eslint-disable-next-line no-await-in-loop
      const memory = await repeatPolicyFn({ tenantId, userId, question, blueprint, policy: resolvedPolicy });
      if ([REPEAT_POLICIES.BLOCK, REPEAT_POLICIES.REGENERATE].includes(memory?.decision)) {
        rejected.push({ reason: memory.decision === REPEAT_POLICIES.BLOCK ? 'MEMORY_BLOCKED' : 'MEMORY_REGENERATE', question });
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const probe = await noveltyProbeFn({ tenantId, question, blueprint });
      if (probe?.likelyDuplicate) {
        rejected.push({ reason: 'DUPLICATE_NOVELTY', question });
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const reservation = await noveltyReserveFn({ tenantId, question, blueprint, generationRunId });
      if (!reservation?.novel) {
        rejected.push({ reason: 'DUPLICATE_NOVELTY', question });
        continue;
      }
      question.previousQuestionCheck = classifyRepeatRelationship({ questionText: question.questionText, repeatResult: memory });
      question.provenance = {
        ...(question.provenance || {}),
        noveltySignatures: {
          exact: reservation.exactSignature,
          near: reservation.nearSignature,
          blueprint: reservation.blueprintSignature,
        },
      };
    }
    accepted.push(question);
  }

  const rejectionReasons = rejected.reduce((result, item) => {
    result[item.reason] = (result[item.reason] || 0) + 1;
    return result;
  }, {});
  return { questions: accepted, rejected, rejectionReasons };
};

export const finalGenerationQualityInternals = Object.freeze({ isNearDuplicate, sameExactText });

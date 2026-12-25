import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFinalGenerationQualityGate, finalGenerationQualityInternals } from '../services/finalGenerationQualityGate.js';
import { resolveTerminalQuestionGenerationContract } from '../services/jobs/questionGenerationJobHandler.js';

test('same Mathematics concept with different operands is not a final duplicate', () => {
  assert.equal(
    finalGenerationQualityInternals.isNearDuplicate(
      { questionText: 'Calculate 15% of 240 in a school budget.', correctAnswer: '36' },
      { questionText: 'Calculate 15% of 360 in a travel budget.', correctAnswer: '54' },
    ),
    false,
  );
});

test('near-verbatim question with the same data and answer remains a duplicate', () => {
  assert.equal(
    finalGenerationQualityInternals.isNearDuplicate(
      { questionText: 'Calculate 15 percent of 240 in a school budget.', correctAnswer: '36' },
      { questionText: 'Calculate 15 percent of 240 in a school budget!', correctAnswer: '36' },
    ),
    true,
  );
});

test('AUTO_CONTEXT final collection keeps 3 grounded plus 5 validated supplements as an exact 8-question success', async () => {
  const questions = Array.from({ length: 8 }, (_, index) => ({
    questionType: 'MULTIPLE_CHOICE',
    questionText: `According to the authorized source, what result followed from measure ${index + 1}?`,
    correctAnswer: `Result ${index + 1}`,
    ...(index < 3 ? { provenance: { noveltySignatures: { exact: `grounded-${index}` } } } : {}),
  }));
  const result = await applyFinalGenerationQualityGate({
    tenantId: 'tenant-1',
    questions,
    topic: 'Mathematics',
    repeatPolicyFn: async () => ({ decision: 'ALLOW', outcomes: [] }),
    noveltyProbeFn: async () => ({ likelyDuplicate: false }),
    noveltyReserveFn: async ({ question }) => ({ novel: true, exactSignature: question.questionText, nearSignature: 'near', blueprintSignature: 'blueprint' }),
  });

  assert.equal(result.questions.length, 8);
  assert.equal(result.questions.filter((question) => question.provenance?.noveltySignatures?.exact?.startsWith('grounded-')).length, 3);
  assert.equal(
    resolveTerminalQuestionGenerationContract({
      run: { requestedCount: 8, generationMode: 'SOURCE_GROUNDED', requestPayload: { contextMode: 'AUTO_CONTEXT' } },
      payload: { questions: result.questions, sourceGrounded: { fulfilled: true } },
    }).status,
    'COMPLETED',
  );
});

test('SELECTED_CONTEXT final collection keeps 6 grounded plus 2 validated supplements as an exact 8-question success', async () => {
  const questions = Array.from({ length: 8 }, (_, index) => ({
    questionType: 'SHORT_ANSWER',
    questionText: `Using the selected content, explain the consequence of evidence ${index + 1}.`,
    correctAnswer: `Expected reasoning ${index + 1}`,
    ...(index < 6 ? { provenance: { noveltySignatures: { exact: `grounded-${index}` } } } : {}),
  }));
  const result = await applyFinalGenerationQualityGate({
    tenantId: 'tenant-1', questions, topic: 'Mathematics',
    repeatPolicyFn: async () => ({ decision: 'ALLOW', outcomes: [] }),
    noveltyProbeFn: async () => ({ likelyDuplicate: false }),
    noveltyReserveFn: async ({ question }) => ({ novel: true, exactSignature: question.questionText, nearSignature: 'near', blueprintSignature: 'blueprint' }),
  });

  assert.equal(result.questions.length, 8);
  assert.equal(
    resolveTerminalQuestionGenerationContract({
      run: { requestedCount: 8, generationMode: 'SOURCE_GROUNDED', requestPayload: { contextMode: 'SELECTED_CONTEXT' } },
      payload: { questions: result.questions, sourceGrounded: { fulfilled: true } },
    }).status,
    'COMPLETED',
  );
});

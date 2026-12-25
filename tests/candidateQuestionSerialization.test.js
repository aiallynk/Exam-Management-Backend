import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serializeCandidateQuestion } from '../routes/questions.js';

test('candidate question serialization keeps generated answer artifacts private before submission', () => {
  const candidateQuestion = serializeCandidateQuestion({
    questionText: 'Solve the source-supported problem.',
    questionType: 'CODING',
    correctAnswer: 'Hidden reference answer',
    correct_answer: 'Hidden compatibility answer',
    evaluationConfig: { rubric: ['hidden criterion'] },
    provenance: { sourceReferences: [{ internal: 'hidden' }] },
    codingFields: {
      testCases: [
        { input: '1', expectedOutput: '2', isSample: true },
        { input: '2', expectedOutput: '4', hidden: true },
      ],
    },
  });

  assert.equal('correctAnswer' in candidateQuestion, false);
  assert.equal('correct_answer' in candidateQuestion, false);
  assert.equal('evaluationConfig' in candidateQuestion, false);
  assert.equal('provenance' in candidateQuestion, false);
  assert.deepEqual(candidateQuestion.codingFields.testCases, [{ input: '1', expectedOutput: '2', isSample: true }]);
});

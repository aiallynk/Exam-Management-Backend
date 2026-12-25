import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  deriveAssessmentPublicationTransition,
  resolveLearningInsightIntent,
  validateAssessmentAuthoringStructure,
} from '../services/assessmentFinalizationService.js';

const paper = { _id: 'paper-a', setName: 'Set A', isActive: true };
const section = {
  _id: 'section-a',
  questionPaperId: 'paper-a',
  name: 'Section A',
  expectedQuestions: 1,
  isActive: true,
};
const question = {
  _id: 'question-a',
  questionPaperId: 'paper-a',
  sectionId: 'section-a',
  isIncludedInExam: true,
  points: 4,
};

describe('assessment authoring finalization', () => {
  test('persists learning-insight intent for OF without changing FOR policy intent', () => {
    assert.equal(resolveLearningInsightIntent({ purpose: 'OF', requested: true }), true);
    assert.equal(resolveLearningInsightIntent({ purpose: 'FOR', requested: true }), false);
  });

  test('keeps a failed/partial question persistence result as an inactive draft', () => {
    const validation = validateAssessmentAuthoringStructure({
      exam: { timingMode: 'section_based' },
      questionPapers: [paper],
      sections: [section],
      questions: [],
    });

    assert.equal(validation.valid, false);
    assert.ok(validation.issues.some((item) => item.code === 'EMPTY_QUESTION_PAPER'));
    assert.deepEqual(deriveAssessmentPublicationTransition(validation), {
      publicationState: 'DRAFT',
      isActive: false,
    });
  });

  test('allows an explicit final publish only after a complete persisted structure validates', () => {
    const validation = validateAssessmentAuthoringStructure({
      exam: { timingMode: 'section_based' },
      questionPapers: [paper],
      sections: [section],
      questions: [question],
    });

    assert.equal(validation.valid, true);
    assert.deepEqual(validation.summary, {
      questionPaperCount: 1,
      sectionCount: 1,
      questionCount: 1,
      totalMarks: 4,
    });
    assert.deepEqual(deriveAssessmentPublicationTransition(validation), {
      publicationState: 'PUBLISHED',
      isActive: true,
    });
  });

  test('does not require lifecycle metadata to read a legacy active paper structure', () => {
    const validation = validateAssessmentAuthoringStructure({
      exam: { timingMode: 'overall' },
      questionPapers: [paper],
      questions: [{ ...question, sectionId: undefined }],
    });

    assert.equal(validation.valid, true);
    assert.equal(validation.summary.questionCount, 1);
  });
});

const idOf = (value) => String(value?._id || value || '');

const toNonNegativeNumber = (value, fallback = 0) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
};

const active = (record) => record?.isActive !== false;

const issue = (code, message, details = {}) => ({ code, message, ...details });

/**
 * Validates persisted authoring records, rather than the browser's transient
 * generation request. This is intentionally small and model-agnostic so the
 * route can use it after querying the canonical Exam -> Paper -> Section ->
 * Question spine and tests can cover lifecycle safety without MongoDB.
 */
export const validateAssessmentAuthoringStructure = ({
  exam = {},
  questionPapers = [],
  sections = [],
  questions = [],
} = {}) => {
  const issues = [];
  const papers = (Array.isArray(questionPapers) ? questionPapers : []).filter(active);
  const paperIds = new Set(papers.map((paper) => idOf(paper)));
  const activeSections = (Array.isArray(sections) ? sections : []).filter(
    (section) => active(section) && paperIds.has(idOf(section.questionPaperId))
  );
  const sectionsById = new Map(activeSections.map((section) => [idOf(section), section]));
  const includedQuestions = (Array.isArray(questions) ? questions : []).filter(
    (question) => active(question) &&
      question?.isIncludedInExam !== false &&
      paperIds.has(idOf(question.questionPaperId))
  );

  if (!papers.length) {
    issues.push(issue('MISSING_QUESTION_PAPERS', 'Create at least one active question paper before finalization.'));
  }

  papers.forEach((paper) => {
    const paperId = idOf(paper);
    const paperQuestions = includedQuestions.filter(
      (question) => idOf(question.questionPaperId) === paperId
    );
    if (!paperQuestions.length) {
      issues.push(issue(
        'EMPTY_QUESTION_PAPER',
        `Question paper "${paper.setName || paperId}" has no included questions.`,
        { questionPaperId: paperId }
      ));
    }
  });

  if (exam?.timingMode === 'section_based') {
    papers.forEach((paper) => {
      const paperId = idOf(paper);
      const paperSections = activeSections.filter(
        (section) => idOf(section.questionPaperId) === paperId
      );
      if (!paperSections.length) {
        issues.push(issue(
          'MISSING_SECTIONS',
          `Question paper "${paper.setName || paperId}" requires at least one active section.`,
          { questionPaperId: paperId }
        ));
      }
    });

    includedQuestions.forEach((question, index) => {
      const section = sectionsById.get(idOf(question.sectionId));
      if (!section || idOf(section.questionPaperId) !== idOf(question.questionPaperId)) {
        issues.push(issue(
          'UNASSIGNED_INCLUDED_QUESTION',
          `Included question ${index + 1} is not assigned to an active section.`,
          { questionId: idOf(question), questionPaperId: idOf(question.questionPaperId) }
        ));
      }
    });

    activeSections.forEach((section) => {
      const sectionId = idOf(section);
      const expected = toNonNegativeNumber(section.expectedQuestions, 0);
      const current = includedQuestions.filter((question) => idOf(question.sectionId) === sectionId).length;
      if (current !== expected) {
        issues.push(issue(
          'SECTION_QUESTION_MISMATCH',
          `Section "${section.name || sectionId}" requires ${expected} question${expected === 1 ? '' : 's'}; ${current} ${current === 1 ? 'is' : 'are'} included.`,
          { sectionId, expectedQuestions: expected, actualQuestions: current }
        ));
      }
    });
  }

  if (!includedQuestions.length && papers.length) {
    issues.push(issue('MISSING_INCLUDED_QUESTIONS', 'Add at least one included question before finalization.'));
  }

  const totalMarks = includedQuestions.reduce(
    (sum, question) => sum + toNonNegativeNumber(question.points, 0),
    0
  );

  return {
    valid: issues.length === 0,
    issues,
    summary: {
      questionPaperCount: papers.length,
      sectionCount: activeSections.length,
      questionCount: includedQuestions.length,
      totalMarks,
    },
  };
};

/** A failed validation must never leave a partial AI assessment active. */
export const deriveAssessmentPublicationTransition = ({ valid }) =>
  valid
    ? { publicationState: 'PUBLISHED', isActive: true }
    : { publicationState: 'DRAFT', isActive: false };

// This is an assessment-level intent flag, not a replacement policy engine.
// FOR policy is still entirely determined by the resolved specification.
export const resolveLearningInsightIntent = ({ purpose, requested }) =>
  String(purpose || '').trim().toUpperCase() === 'OF' && Boolean(requested);

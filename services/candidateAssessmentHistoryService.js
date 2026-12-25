import ExamAttempt from '../models/ExamAttempt.js';
import Exam from '../models/Exam.js';
import AnswerScript from '../models/AnswerScript.js';
import Answer from '../models/Answer.js';
import Question from '../models/Question.js';
import Enrollment from '../models/academic/Enrollment.js';
import { buildAcademicListFilter, canOperateExam } from './academicAccessService.js';
import { hasRole } from '../utils/userRoles.js';
import { isExamResultsReleased } from '../utils/resultVisibility.js';

const WEAK_AREA_GROUP_FIELDS = ['category', 'bloomLevel', 'difficulty'];

// Staff must be authorized for THIS specific candidate, not merely hold a
// role that resolves to *some* non-empty academic scope — resolveAcademicVisibility()
// always returns a truthy object (or throws), so a bare Boolean(visibility)
// check was a full tenant-wide bypass for every ACADEMIC_ADMIN/TEACHER/EXAM_CREATOR.
export const canReadCandidateHistory = async (actor, candidateId) => {
  if (!actor || !candidateId) return false;
  if (String(actor._id) === String(candidateId)) return true;
  if (hasRole(actor, 'TENANT_ADMIN')) return true;
  if (hasRole(actor, 'ACADEMIC_ADMIN') || hasRole(actor, 'TEACHER') || hasRole(actor, 'EXAM_CREATOR')) {
    const enrollmentFilter = await buildAcademicListFilter(actor, 'enrollments');
    const hasScopedEnrollment = await Enrollment.exists({ ...enrollmentFilter, userId: candidateId, status: 'ACTIVE' });
    if (hasScopedEnrollment) return true;

    // Quick Assessment candidates may have no Enrollment at all — fall back to
    // whether the actor legitimately owns/operates at least one exam this
    // candidate has actually attempted (covers hierarchy-free rosters).
    const attemptExamIds = await ExamAttempt.distinct('examId', { tenantId: actor.tenantId, userId: candidateId });
    if (attemptExamIds.length) {
      const exams = await Exam.find({ _id: { $in: attemptExamIds }, tenantId: actor.tenantId }).lean();
      for (const exam of exams) {
        if (await canOperateExam(actor, exam)) return true;
      }
    }
    return false;
  }
  return false;
};

export const getCandidateAssessmentHistory = async (actor, candidateId, {
  academicSessionId = null,
  courseId = null,
  deliveryMode = null,
  limit = 100,
} = {}) => {
  if (!(await canReadCandidateHistory(actor, candidateId))) {
    const error = new Error('You are not authorized to view this candidate history.');
    error.statusCode = 403;
    throw error;
  }

  const tenantId = actor.tenantId;
  const attemptFilter = { tenantId, userId: candidateId };
  const attempts = await ExamAttempt.find(attemptFilter)
    .sort({ createdAt: -1 })
    .limit(Math.min(limit, 200))
    .lean();

  const examIds = [...new Set(attempts.map((a) => String(a.examId)))];
  const exams = await Exam.find({ _id: { $in: examIds }, tenantId }).lean();
  const examById = new Map(exams.map((exam) => [String(exam._id), exam]));

  const scripts = await AnswerScript.find({ tenantId, candidateId, examId: { $in: examIds } })
    .select('_id examId status evaluationSummary materializedAttemptId finalizedAt evaluatedDerivative')
    .lean();
  const scriptByExamAttempt = new Map(
    scripts
      .filter((script) => script.materializedAttemptId)
      .map((script) => [String(script.materializedAttemptId), script])
  );

  const isSelf = String(actor._id) === String(candidateId);

  const items = [];
  for (const attempt of attempts) {
    const exam = examById.get(String(attempt.examId));
    if (!exam) continue;
    if (academicSessionId && String(exam.academicContext?.academicSessionId || '') !== String(academicSessionId)) continue;
    if (courseId && String(exam.academicContext?.courseId || '') !== String(courseId)) continue;
    if (deliveryMode && String(exam.deliveryMode || '') !== String(deliveryMode)) continue;

    const released = isExamResultsReleased(exam);
    if (isSelf && !released) continue;

    const script = scriptByExamAttempt.get(String(attempt._id)) || scripts.find((s) => String(s.examId) === String(exam._id));
    items.push({
      examId: exam._id,
      attemptId: attempt._id,
      answerScriptId: script?._id || null,
      title: exam.title,
      subject: exam.subject || exam.academicContext?.subject || '',
      assessmentPurpose: exam.assessmentPurpose || null,
      deliveryMode: exam.deliveryMode || 'ONLINE',
      attemptedAt: attempt.submittedAt || attempt.createdAt,
      score: attempt.scoreSummary?.totalScore ?? script?.evaluationSummary?.totalScore ?? null,
      maxScore: attempt.scoreSummary?.maxScore ?? script?.evaluationSummary?.maxScore ?? null,
      percentage: attempt.scoreSummary?.percentage ?? null,
      resultStatus: released ? 'RELEASED' : 'PENDING',
      evaluationStatus: script?.status || attempt.status || 'UNKNOWN',
      hasAnswerBook: Boolean(script?._id),
      hasEvaluatedReport: Boolean(script?.evaluatedDerivative?.key),
    });
  }

  return { candidateId, items, total: items.length };
};

// A student's score trend plus a weakest-first breakdown by an existing
// Question tagging dimension (category/bloomLevel/difficulty). Bounded to
// data already reliably stored (Answer.isCorrect/pointsEarned/finalScore
// against Question.points) — never guesses a score, and never persists or
// aggregates the AI grader's free-text strengths/weaknesses commentary
// (not stored anywhere queryable today).
export const getCandidateWeakAreas = async (actor, candidateId, { groupBy = 'category' } = {}) => {
  if (!(await canReadCandidateHistory(actor, candidateId))) {
    const error = new Error('You are not authorized to view this candidate history.');
    error.statusCode = 403;
    throw error;
  }
  const resolvedGroupBy = WEAK_AREA_GROUP_FIELDS.includes(groupBy) ? groupBy : 'category';
  const tenantId = actor.tenantId;
  const isSelf = String(actor._id) === String(candidateId);

  const attempts = await ExamAttempt.find({ tenantId, userId: candidateId, isCompleted: true })
    .select('_id examId scoreSummary.percentage submittedAt createdAt')
    .sort({ createdAt: 1 })
    .lean();

  const examIds = [...new Set(attempts.map((attempt) => String(attempt.examId)))];
  const exams = await Exam.find({ _id: { $in: examIds }, tenantId }).lean();
  const examById = new Map(exams.map((exam) => [String(exam._id), exam]));

  // Self-view respects the same results-release gate as the existing
  // assessment-history endpoint; staff (teacher/admin/creator) views are not
  // gated by release since they are reviewing progress, not receiving a result.
  const visibleAttempts = attempts.filter((attempt) => {
    const exam = examById.get(String(attempt.examId));
    if (!exam) return false;
    return !isSelf || isExamResultsReleased(exam);
  });

  const scoreTrend = visibleAttempts.map((attempt) => {
    const exam = examById.get(String(attempt.examId));
    return {
      attemptId: attempt._id,
      examId: attempt.examId,
      examTitle: exam?.title || '',
      percentage: attempt.scoreSummary?.percentage ?? null,
      attemptedAt: attempt.submittedAt || attempt.createdAt,
    };
  });

  const attemptIds = visibleAttempts.map((attempt) => attempt._id);
  const answers = attemptIds.length
    ? await Answer.find({ attemptId: { $in: attemptIds } })
      .select('questionId isCorrect pointsEarned finalScore')
      .lean()
    : [];
  const questionIds = [...new Set(answers.map((answer) => String(answer.questionId)))];
  const questions = questionIds.length
    ? await Question.find({ _id: { $in: questionIds } }).select(`${resolvedGroupBy} points`).lean()
    : [];
  const questionById = new Map(questions.map((question) => [String(question._id), question]));

  const buckets = new Map();
  for (const answer of answers) {
    const question = questionById.get(String(answer.questionId));
    if (!question || !question.points) continue;
    const resolvedScore = answer.finalScore ?? answer.pointsEarned
      ?? (typeof answer.isCorrect === 'boolean' ? (answer.isCorrect ? question.points : 0) : null);
    if (resolvedScore == null) continue;
    const key = String(question[resolvedGroupBy] || '').trim() || 'Uncategorized';
    const bucket = buckets.get(key) || { key, answeredCount: 0, sumPercent: 0 };
    bucket.answeredCount += 1;
    bucket.sumPercent += Math.min(100, (resolvedScore / question.points) * 100);
    buckets.set(key, bucket);
  }

  const weakAreas = [...buckets.values()]
    .map((bucket) => ({
      key: bucket.key,
      answeredCount: bucket.answeredCount,
      avgPercent: Math.round(bucket.sumPercent / bucket.answeredCount),
    }))
    .sort((a, b) => a.avgPercent - b.avgPercent);

  return { candidateId, groupBy: resolvedGroupBy, totalAttempts: visibleAttempts.length, scoreTrend, weakAreas };
};

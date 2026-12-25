import { test, expect } from '@playwright/test';
import { credentialsFor } from './fixtures.js';

test('no-section draft persists included questions before finalization', async ({ request }, testInfo) => {
  test.skip(process.env.PHASE5_E2E_MANAGED !== 'true', 'Disposable managed environment required.');
  const login = await request.post('/api/auth/login', { headers: { 'X-Requested-With': 'XMLHttpRequest' }, data: credentialsFor('EXAM_CREATOR') });
  expect(login.ok(), await login.text()).toBeTruthy();
  const auth = await login.json();
  const headers = { 'X-Requested-With': 'XMLHttpRequest', Authorization: `Bearer ${auth.accessToken || auth.token}` };
  const post = async (path, data) => {
    const response = await request.post(`/api${path}`, { headers, data });
    expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
    return response.json();
  };
  const { exam } = await post('/exams', {
    title: `No-section finalization ${testInfo.project.name}`, duration: 30, creationMode: 'QUICK',
    assessmentPurpose: 'OF', publicationState: 'DRAFT', timingMode: 'overall',
  });
  const { questionPaper } = await post(`/exams/${exam._id}/question-papers/create`, { setName: 'Set A' });
  const { question } = await post(`/exams/${exam._id}/questions`, {
    questionPaperId: questionPaper._id, questionText: 'What is two plus two?',
    questionType: 'SHORT_ANSWER', correctAnswer: '4', points: 2, order: 0,
  });
  expect(question.isIncludedInExam).toBe(true);
  const validated = await post(`/exams/${exam._id}/authoring/validate`, {});
  expect(validated.validation.summary.questionCount).toBe(1);
  const finalized = await post(`/exams/${exam._id}/authoring/finalize`, {});
  expect(finalized.exam.publicationState).toBe('PUBLISHED');
  expect(finalized.exam.isActive).toBe(true);
});

for (const recovering of [false, true]) {
test(`creator wizard ${recovering ? 'recovers an empty saved draft' : 'finalizes a no-section draft on first save'}`, async ({ page }, testInfo) => {
  test.skip(process.env.PHASE5_E2E_MANAGED !== 'true', 'Disposable managed environment required.');
  const { loginAs, callApiAs } = await import('./fixtures.js');
  await loginAs(page, credentialsFor('EXAM_CREATOR'));
  let examId = null;
  if (recovering) {
    const created = await callApiAs(page, 'POST', '/exams', {
      title: `Recovery no-section ${testInfo.project.name}`, duration: 30, creationMode: 'QUICK',
      assessmentPurpose: 'OF', publicationState: 'DRAFT', timingMode: 'overall',
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    examId = (await created.json()).exam._id;
    const paper = await callApiAs(page, 'POST', `/exams/${examId}/question-papers/create`, { setName: 'Set A' });
    expect(paper.ok(), await paper.text()).toBeTruthy();
  }
  await page.evaluate(({ examId, title }) => localStorage.setItem('exam_creation_draft', JSON.stringify({
    currentStep: 4, timestamp: Date.now(), setNames: ['Set A'],
    draftRecovery: examId ? { examId, failedQuestionPayloads: [] } : null,
    formData: {
      creationMode: 'QUICK', title, assessmentPurpose: 'OF',
      duration: 30, isNoSectionExam: true, useSections: false,
      questionCount: 1, questionTypes: ['MULTIPLE_CHOICE'], questionTypeDistribution: { MULTIPLE_CHOICE: 1 },
    },
    generatedQuestions: [{ questionText: 'What is two plus two?', questionType: 'MULTIPLE_CHOICE',
      options: ['3', '4', '5', '6'], correctAnswer: '4', points: 1, assignedSetName: 'Set A' }],
  })), { examId, title: `Wizard no-section ${testInfo.project.name}` });
  await page.goto('/dashboard/create-exam-enhanced');
  await page.waitForTimeout(12000); // Allow the existing initial connection cooldown to expire.
  const result = page.waitForResponse(response => response.url().includes('/authoring/validate'));
  const action = page.getByRole('button', { name: recovering ? 'Retry Finalization' : 'Create & Finalize', exact: true });
  await expect(action).toBeEnabled();
  await action.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('final-review.png'), fullPage: true });
  await action.click();
  const validation = await result;
  expect(validation.ok(), await validation.text()).toBeTruthy();
  await expect(page).toHaveURL(/\/dashboard\/sessions\/create/, { timeout: 15000 });
});

}

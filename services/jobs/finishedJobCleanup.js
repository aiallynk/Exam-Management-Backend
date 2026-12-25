// BullMQ silently ignores add() when a job with the same id still exists,
// including a retained completed or failed one. Callers that deliberately run
// the same work again clear that finished record first. Waiting, delayed and
// active jobs are never touched, so concurrent submissions still deduplicate.
export const removeFinishedJob = async (queue, jobId, { includeCompleted = false } = {}) => {
  const job = await queue.getJob(jobId);
  if (!job) return false;
  const state = await job.getState();
  if (state !== 'failed' && !(includeCompleted && state === 'completed')) return false;
  try {
    await job.remove();
    return true;
  } catch {
    // Another request removed or re-queued it first; add() then deduplicates.
    return false;
  }
};

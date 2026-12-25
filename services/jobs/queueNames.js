// Queue names live here, free of imports, so the worker supervisor can watch
// them without loading models, AI providers, or job handlers.
export const QUEUE_NAME = 'xamigo-knowledge-jobs';

export const ANSWER_SCRIPT_QUEUE = Object.freeze({
  DOCUMENT: 'xamigo-answer-script-document',
  AI: 'xamigo-answer-script-ai',
  RENDER: 'xamigo-answer-script-render',
});

export const WORKER_SUPERVISOR_KEY_SUFFIX = 'worker-supervisor:heartbeat';

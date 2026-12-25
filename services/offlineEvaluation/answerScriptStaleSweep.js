import AnswerScript from '../../models/AnswerScript.js';
import offlineEvaluationConfig from '../../config/offlineEvaluationConfig.js';
import { logError } from '../../utils/logger.js';

const ACTIVE_STAGES = ['NORMALIZING', 'IDENTIFYING_CANDIDATE', 'EXTRACTING', 'SEGMENTING', 'EVALUATING', 'FINALIZING'];

export const sweepStaleAnswerScripts = () => AnswerScript.updateMany(
  {
    status: { $in: ACTIVE_STAGES },
    'processingMeta.heartbeatAt': { $lt: new Date(Date.now() - offlineEvaluationConfig.STALE_AFTER_MS) },
  },
  { $set: { status: 'STALE', statusReason: 'Worker heartbeat expired. Retry resumes from the persisted stage checkpoint.' } },
);

export const startAnswerScriptStaleSweep = () => setInterval(() => {
  void sweepStaleAnswerScripts().catch((error) => logError(error, { context: 'answerScript.staleSweep' }));
}, 60_000);

import sourceGroundedConfig from '../config/sourceGroundedConfig.js';
import { generateQuestions } from './aiService.js';
import { planQuestionSlots, buildGenerationShards } from './generationSlotPlannerService.js';
import { withBoundedWorkloadConcurrency } from './aiGenerationConcurrencyService.js';

const mapBounded = async (items, concurrency, fn) => {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      // eslint-disable-next-line no-await-in-loop
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
};

const distributionForSlots = (slots) => {
  const counts = new Map();
  slots.forEach((slot) => counts.set(slot.questionType, (counts.get(slot.questionType) || 0) + 1));
  return [...counts].map(([type, count]) => ({ type, count }));
};

// Ordinary AI generation uses the identical one-to-fifty slot/shard
// discipline as source-grounded work, minus EvidencePlan retrieval. This
// prevents an otherwise valid 50-question ordinary request from becoming one
// giant provider payload, while retaining aiService's mature type-shape and
// distribution validation contract.
export const generateStandardQuestionsInShards = async ({
  targetCount,
  questionTypes,
  questionTypeDistribution,
  difficulty,
  ...params
}) => {
  const slotPlan = planQuestionSlots({
    targetCount,
    questionTypes,
    questionTypeDistribution,
    difficulty,
  });
  const shards = buildGenerationShards({ slots: slotPlan.slots });
  const calls = [];
  const startedAt = Date.now();
  const results = await mapBounded(
    shards,
    sourceGroundedConfig.GENERATION_SHARD_CONCURRENCY_PER_JOB,
    async (shard) => {
      const distribution = distributionForSlots(shard.slots);
      const started = Date.now();
      const questions = await withBoundedWorkloadConcurrency({
        workload: 'GENERATION',
        fn: () => generateQuestions({
          ...params,
          count: shard.slots.length,
          difficulty,
          questionTypes: distribution.map((entry) => entry.type),
          questionTypeDistribution: distribution,
          // Each shard is an exact mini-blueprint. aiService may repair only
          // a missing type within that shard, never the whole paper.
          requireProviderExactDistribution: true,
        }),
      });
      calls.push({ shardId: shard.shardId, questionCount: shard.slots.length, durationMs: Date.now() - started });
      return { shard, questions: Array.isArray(questions) ? questions : [] };
    },
  );

  const questionsByType = new Map();
  const modelReturnedCount = results.reduce((total, { questions }) => total + questions.length, 0);
  results.forEach(({ questions }) => questions.forEach((question) => {
    const type = String(question?.questionType || '').toUpperCase();
    if (!questionsByType.has(type)) questionsByType.set(type, []);
    questionsByType.get(type).push(question);
  }));
  const ordered = slotPlan.slots.map((slot) => {
    const bucket = questionsByType.get(slot.questionType) || [];
    const question = bucket.shift();
    if (!question) {
      const error = new Error(`Provider returned no valid question for planned ${slot.questionType} slot ${slot.slotId}.`);
      error.code = 'STANDARD_SLOT_SHORTFALL';
      throw error;
    }
    // Server slot controls paper order and type; provider content is not
    // allowed to rewrite either. aiService already validates the type shape.
    return { ...question, questionType: slot.questionType, order: slot.ordinal };
  });

  return {
    questions: ordered,
    slotPlan,
    metrics: {
      providerGenerationCalls: calls.length,
      generatedCandidateCount: ordered.length,
      modelReturnedCount,
      // aiService returns only parser/schema-validated question objects to
      // this sharder. There is no source-grounding stage in standard mode.
      parsedCount: modelReturnedCount,
      schemaValidCount: modelReturnedCount,
      deduplicatedCount: null,
      groundingValidCount: null,
      acceptedCount: ordered.length,
      candidateEfficiency: 1,
      totalMs: Date.now() - startedAt,
      millisecondsPerAcceptedQuestion: ordered.length ? Number(((Date.now() - startedAt) / ordered.length).toFixed(2)) : null,
      shards: calls,
    },
  };
};

export const standardGenerationShardingInternals = Object.freeze({ mapBounded, distributionForSlots });

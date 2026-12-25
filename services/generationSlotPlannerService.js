import sourceGroundedConfig from '../config/sourceGroundedConfig.js';
import { normalizeQuestionType } from '../utils/questionTypeRegistry.js';
import { getSourceGroundingRequirement, SOURCE_GROUNDING_CLASSES } from './sourceGroundingContract.js';
import { normalizeSourceStimulusPlan } from './sourceStimulusService.js';

// The paper plan belongs to Xamigo, not to a model response.  A provider is
// given immutable slots and may fill their pedagogical content only.
const typeFamily = (questionType) => {
  const kind = getSourceGroundingRequirement(questionType).kind;
  if (kind === SOURCE_GROUNDING_CLASSES.PASSAGE_ANCHORED) return 'PASSAGE_ANCHORED';
  if (kind === SOURCE_GROUNDING_CLASSES.CONTEXT_CREATIVE) return 'CONTEXT_CREATIVE';
  if (kind === SOURCE_GROUNDING_CLASSES.STRUCTURED_APPLICATION) return 'STRUCTURED_APPLICATION';
  return 'DIRECT_FACT';
};

const expectedOutputTokens = (questionType) => {
  const family = typeFamily(questionType);
  if (family === 'CONTEXT_CREATIVE') return 280;
  if (family === 'PASSAGE_ANCHORED') return 230;
  if (family === 'STRUCTURED_APPLICATION') return 250;
  if (['MULTIPLE_CHOICE', 'MULTIPLE_OPTIONS'].includes(questionType)) return 150;
  return 180;
};

const normalizedDistribution = ({ questionTypes = [], questionTypeDistribution = [], targetCount = 0 }) => {
  const exact = (Array.isArray(questionTypeDistribution) ? questionTypeDistribution : [])
    .map((entry) => ({
      questionType: normalizeQuestionType(entry?.type),
      count: Math.max(0, Number.parseInt(entry?.count, 10) || 0),
    }))
    .filter((entry) => entry.questionType && entry.count > 0);
  if (exact.length) return exact;

  const types = [...new Set((Array.isArray(questionTypes) ? questionTypes : [])
    .map(normalizeQuestionType)
    .filter(Boolean))];
  if (!types.length || targetCount < 1) return [];
  const base = Math.floor(targetCount / types.length);
  const remainder = targetCount % types.length;
  return types.map((questionType, index) => ({
    questionType,
    count: base + (index < remainder ? 1 : 0),
  })).filter((entry) => entry.count > 0);
};

export const planQuestionSlots = ({
  targetCount,
  questionTypes = [],
  questionTypeDistribution = [],
  difficulty = 'medium',
  sectionByQuestionType = {},
  bloomTargetsByQuestionType = {},
  cognitiveTargetsByQuestionType = {},
  sourceStimulus = null,
} = {}) => {
  const requestedCount = Math.max(0, Number.parseInt(targetCount, 10) || 0);
  const distribution = normalizedDistribution({ questionTypes, questionTypeDistribution, targetCount: requestedCount });
  const plannedStimulus = normalizeSourceStimulusPlan({ sourceStimulus, targetCount: requestedCount });
  const slots = [];
  distribution.forEach(({ questionType, count }) => {
    for (let typeIndex = 0; typeIndex < count; typeIndex += 1) {
      slots.push({
        slotId: `slot-${String(slots.length + 1).padStart(3, '0')}`,
        ordinal: slots.length + 1,
        questionType,
        typeOrdinal: typeIndex + 1,
        difficulty,
        evidenceFamily: typeFamily(questionType),
        section: sectionByQuestionType?.[questionType] || null,
        bloomTarget: bloomTargetsByQuestionType?.[questionType] || null,
        cognitiveDemandTarget: cognitiveTargetsByQuestionType?.[questionType] || null,
        evidenceBundleId: null,
      });
    }
  });
  // Standard generation retains its historic type-grouped order. Shared
  // stimuli intentionally interleave types before grouping so a creator who
  // asks for MCQ + FIB + short answer gets those response forms against the
  // same passage instead of a first passage containing only MCQs.
  const orderedSlots = plannedStimulus.enabled
    ? (() => {
      const byType = new Map();
      slots.forEach((slot) => {
        if (!byType.has(slot.questionType)) byType.set(slot.questionType, []);
        byType.get(slot.questionType).push(slot);
      });
      const interleaved = [];
      while ([...byType.values()].some((items) => items.length)) {
        for (const items of byType.values()) if (items.length) interleaved.push(items.shift());
      }
      return interleaved;
    })()
    : slots;
  orderedSlots.forEach((slot, index) => {
    slot.ordinal = index + 1;
    slot.slotId = `slot-${String(index + 1).padStart(3, '0')}`;
    if (!plannedStimulus.enabled) return;
    const groupOrdinal = Math.floor(index / plannedStimulus.questionsPerStimulus) + 1;
    slot.stimulusGroupId = `stimulus-${plannedStimulus.stimulusType.toLowerCase()}-${String(groupOrdinal).padStart(3, '0')}`;
    slot.stimulusType = plannedStimulus.stimulusType;
    slot.stimulusGroupOrdinal = groupOrdinal;
    // This controls evidence planning only; questionType remains the normal
    // candidate response type all the way through grading and export.
    slot.evidenceFamily = 'PASSAGE_ANCHORED';
  });
  // Route validation already requires exact totals. Keep this guard in the
  // planner so an internal caller cannot produce an elastic paper.
  if (slots.length !== requestedCount) {
    throw new Error(`Question-slot plan mismatch: expected ${requestedCount}, planned ${slots.length}.`);
  }
  return { requestedCount, distribution, sourceStimulus: plannedStimulus, slots: orderedSlots };
};

const estimateEvidenceTokens = (chunkIds, chunksById) => [...new Set(chunkIds || [])]
  .reduce((total, id) => total + Math.ceil(String(chunksById.get(String(id))?.text || '').length / 4), 0);

// Shards are deterministic: given the same slots and evidence bundles, the
// provider sees the same partitioning. Grouping by evidence family prevents
// e.g. an essay/stimulus budget from shrinking an objective batch.
export const buildGenerationShards = ({ slots = [], evidenceBundlesById = new Map(), chunksById = new Map() } = {}) => {
  const byFamily = new Map();
  const groupedStimulusSlots = new Map();
  (slots || []).forEach((slot) => {
    const groupId = String(slot?.stimulusGroupId || '');
    if (groupId) {
      if (!groupedStimulusSlots.has(groupId)) groupedStimulusSlots.set(groupId, []);
      groupedStimulusSlots.get(groupId).push(slot);
      return;
    }
    const family = slot.evidenceFamily || typeFamily(slot.questionType);
    if (!byFamily.has(family)) byFamily.set(family, []);
    byFamily.get(family).push([slot]);
  });
  groupedStimulusSlots.forEach((groupSlots) => {
    const family = 'PASSAGE_ANCHORED';
    if (!byFamily.has(family)) byFamily.set(family, []);
    byFamily.get(family).push(groupSlots);
  });

  const shards = [];
  for (const [family, familyUnits] of byFamily) {
    let current = [];
    let currentChunkIds = new Set();
    let currentOutput = 0;
    const flush = () => {
      if (!current.length) return;
      const chunkIds = [...currentChunkIds];
      shards.push({
        shardId: `generation-shard-${String(shards.length + 1).padStart(3, '0')}`,
        family,
        slots: current,
        evidenceChunkIds: chunkIds,
        expectedInputTokens: 1100 + estimateEvidenceTokens(chunkIds, chunksById),
        expectedOutputTokens: currentOutput,
      });
      current = [];
      currentChunkIds = new Set();
      currentOutput = 0;
    };

    for (const unit of familyUnits) {
      const unitSlots = Array.isArray(unit) ? unit : [unit];
      const unitBundles = unitSlots.map((slot) => evidenceBundlesById.get(slot.evidenceBundleId) || { chunkIds: [] });
      const unitChunkIds = unitBundles.flatMap((bundle) => bundle.chunkIds || []).map(String);
      const nextChunkIds = new Set([...currentChunkIds, ...unitChunkIds]);
      const nextOutput = currentOutput + unitSlots.reduce((total, slot) => total + expectedOutputTokens(slot.questionType), 0);
      const nextInput = 1100 + estimateEvidenceTokens([...nextChunkIds], chunksById);
      const exceeds = current.length > 0 && (
        current.length + unitSlots.length > sourceGroundedConfig.MAX_QUESTIONS_PER_GENERATION_SHARD
        || nextOutput > sourceGroundedConfig.TARGET_GENERATION_SHARD_OUTPUT_TOKENS
        || nextInput > sourceGroundedConfig.MAX_GENERATION_SHARD_INPUT_TOKENS
      );
      if (exceeds) flush();
      current.push(...unitSlots);
      unitChunkIds.forEach((id) => currentChunkIds.add(String(id)));
      currentOutput += unitSlots.reduce((total, slot) => total + expectedOutputTokens(slot.questionType), 0);
    }
    flush();
  }
  return shards;
};

export const generationSlotPlannerInternals = Object.freeze({ typeFamily, expectedOutputTokens, normalizedDistribution });

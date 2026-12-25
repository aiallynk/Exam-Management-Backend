import crypto from 'crypto';
import IORedis from 'ioredis';
import { getRedisUrl, isRedisConfigured } from '../config/redisConnection.js';
import { logDebug } from '../utils/logger.js';
import ContextChunk from '../models/ContextChunk.js';
import ContextSource from '../models/ContextSource.js';
import LibraryResource from '../models/LibraryResource.js';
import sourceGroundedConfig from '../config/sourceGroundedConfig.js';
import { embedTexts } from './contextIngestionService.js';
import { buildGenerationEvidencePlan } from './sourceDiscoveryService.js';
import { buildQueryText } from './groundedGenerationService.js';
import { rankAndBalanceChunks } from './contextRetrievalService.js';
import {
  buildTypeAwareRetrievalIntent,
  getSourceGroundingRequirement,
  isUsableSourcePassage,
  sourceRoleForResourceType,
  SOURCE_GROUNDING_CLASSES,
} from './sourceGroundingContract.js';
import { cleanSourceStimulusText } from './sourceStimulusPresentationService.js';

const CACHE_PREFIX = 'xamigo:evidence-plan:v1:';
const localCache = new Map();
const LOCAL_CACHE_MAX_ENTRIES = 100;

const rememberLocally = (key, plan, ttlSeconds) => {
  if (!localCache.has(key) && localCache.size >= LOCAL_CACHE_MAX_ENTRIES) {
    localCache.delete(localCache.keys().next().value);
  }
  localCache.set(key, { plan, expiresAt: Date.now() + ttlSeconds * 1000 });
};
let redis = null;

// A READY/AI_READY source has already completed these ingestion stages. This
// explicit metric contract makes any accidental generation-time document work
// visible in every run report and test, rather than hiding it in totalMs.
export const readySourceFastPathMetrics = () => ({
  sourceFetchMs: 0,
  fileDownloadMs: 0,
  extractionMs: 0,
  ocrMs: 0,
  chunkingMs: 0,
  documentEmbeddingMs: 0,
});

const unique = (values = []) => [...new Set((values || []).map(String).filter(Boolean))];
const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

const stable = (value) => {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => {
      if (value[key] !== undefined) out[key] = stable(value[key]);
      return out;
    }, {});
  }
  return value;
};

// A short-lived, tenant/version-fingerprinted cache. It MUST be Redis when
// Redis is configured: the API process (preflight) and the BullMQ worker
// (generation) are separate processes, so an in-process Map can never be the
// shared plan cache between them. The Map is only a same-process convenience /
// dev fallback when Redis is genuinely unavailable.
let redisWarnedAt = 0;
const getRedis = () => {
  if (redis) return redis;
  if (!isRedisConfigured()) return null;
  // Purpose-built for a cache: 1 retry per request and a bounded reconnect so
  // a Redis hiccup degrades to LOCAL_FALLBACK quickly instead of stalling a
  // generation run. The offline queue stays enabled so the very first command
  // after process start waits ~1ms for the socket rather than throwing.
  redis = new IORedis(getRedisUrl(), {
    maxRetriesPerRequest: 1,
    enableReadyCheck: false,
    connectTimeout: 3000,
    retryStrategy: (times) => (times > 3 ? null : Math.min(times * 200, 800)),
  });
  redis.on('error', (error) => {
    const now = Date.now();
    if (now - redisWarnedAt > 60_000) {
      redisWarnedAt = now;
      console.warn('[evidence-plan-cache] Redis unavailable, using in-process fallback:', error?.code || error?.message);
    }
  });
  // retryStrategy gives up after a few attempts; drop the dead client so the
  // next call reconnects once Redis is back.
  redis.on('end', () => { redis = null; });
  return redis;
};

const cacheRead = async (key) => {
  const now = Date.now();
  const client = getRedis();
  // Redis first — it is the cross-process source of truth.
  if (client) {
    try {
      const raw = await client.get(key);
      if (raw) {
        const plan = JSON.parse(raw);
        rememberLocally(key, plan, sourceGroundedConfig.EVIDENCE_PLAN_CACHE_TTL_SECONDS);
        return { plan, cache: 'REDIS_HIT' };
      }
      return { plan: null, cache: 'MISS' };
    } catch {
      // fall through to the in-process fallback
    }
  }
  const local = localCache.get(key);
  if (local && local.expiresAt > now) return { plan: local.plan, cache: 'LOCAL_FALLBACK' };
  if (local) localCache.delete(key);
  return { plan: null, cache: 'MISS' };
};

const cacheWrite = async (key, plan) => {
  // Up to 10% early expiry so plans written together do not lapse together.
  const ttl = Math.round(sourceGroundedConfig.EVIDENCE_PLAN_CACHE_TTL_SECONDS * (1 - Math.random() * 0.1));
  // The cache payload deliberately has only source/chunk IDs, fingerprints
  // and bundle topology. It never contains source text, prompts, PDFs or
  // model output.
  rememberLocally(key, plan, ttl);
  const client = getRedis();
  if (!client) return 'LOCAL_FALLBACK';
  try {
    await client.set(key, JSON.stringify(plan), 'EX', ttl);
    return 'REDIS_WRITE';
  } catch {
    return 'LOCAL_FALLBACK';
  }
};

export const sourceVersionFingerprint = async ({ tenantId, sourceIds = [] }) => {
  const ids = unique(sourceIds).sort();
  const sources = ids.length
    ? await ContextSource.find({ tenantId, _id: { $in: ids }, status: 'READY' })
      .select('_id snapshotHash fileContentHash indexVersion chunkCount processedAt updatedAt libraryResourceId contentType')
      .lean()
    : [];
  if (sources.length !== ids.length) throw new Error('A selected source is no longer AI-ready.');
  const parts = sources.map((source) => ({
    id: String(source._id),
    version: source.snapshotHash || source.fileContentHash || `${source.indexVersion || 1}:${source.chunkCount || 0}:${new Date(source.processedAt || source.updatedAt || 0).toISOString()}`,
    libraryResourceId: source.libraryResourceId ? String(source.libraryResourceId) : null,
    contentType: source.contentType || '',
  })).sort((left, right) => left.id.localeCompare(right.id));
  return { fingerprint: hash(parts), sources: parts };
};

const retrievalFamily = (slot) => {
  if (slot?.stimulusGroupId && String(slot?.stimulusType || '').toUpperCase() === 'PASSAGE') {
    return 'PASSAGE_ANCHORED';
  }
  const kind = getSourceGroundingRequirement(slot.questionType).kind;
  if (kind === SOURCE_GROUNDING_CLASSES.PASSAGE_ANCHORED) return 'PASSAGE_ANCHORED';
  if (kind === SOURCE_GROUNDING_CLASSES.CONTEXT_CREATIVE) return 'CONTEXT_CREATIVE';
  if (kind === SOURCE_GROUNDING_CLASSES.STRUCTURED_APPLICATION) return 'STRUCTURED_APPLICATION';
  return 'DIRECT_FACT';
};

const familyRepresentativeType = (slots, family) =>
  family === 'PASSAGE_ANCHORED' && slots.some((slot) => slot?.stimulusGroupId)
    ? 'PARAGRAPH'
    : slots.find((slot) => retrievalFamily(slot) === family)?.questionType || 'MULTIPLE_CHOICE';

const loadPlanChunks = async ({ tenantId, sourceIds }) => ContextChunk.find({
  tenantId,
  sourceId: { $in: sourceIds },
})
  .select('_id sourceId chunkIndex text sectionTitle pageStart pageEnd embedding')
  .sort({ sourceId: 1, chunkIndex: 1 })
  .limit(sourceGroundedConfig.MAX_EVIDENCE_PLAN_CHUNKS)
  .lean();

const enrichChunkSourceRoles = async ({ tenantId, chunks = [] }) => {
  const sourceIds = unique(chunks.map((chunk) => chunk?.sourceId));
  if (!sourceIds.length) return chunks;
  const sources = await ContextSource.find({ tenantId, _id: { $in: sourceIds } })
    .select('_id libraryResourceId contentType')
    .lean();
  const libraryIds = unique(sources.map((source) => source.libraryResourceId));
  const libraries = libraryIds.length
    ? await LibraryResource.find({ tenantId, _id: { $in: libraryIds } }).select('_id resourceType').lean()
    : [];
  const sourceById = new Map(sources.map((source) => [String(source._id), source]));
  const libraryById = new Map(libraries.map((library) => [String(library._id), library]));
  return chunks.map((chunk) => {
    const source = sourceById.get(String(chunk.sourceId));
    const resourceType = source?.libraryResourceId
      ? libraryById.get(String(source.libraryResourceId))?.resourceType
      : source?.contentType;
    return { ...chunk, sourceRole: sourceRoleForResourceType(resourceType) };
  });
};

const buildBundles = ({ slots, familyChunkIds }) => {
  const bundles = [];
  const bundleById = new Map();
  const familyUsage = new Map();
  const bundledStimulusGroups = new Set();
  for (const slot of slots) {
    const stimulusGroupId = String(slot?.stimulusGroupId || '');
    if (stimulusGroupId && bundledStimulusGroups.has(stimulusGroupId)) continue;
    const family = retrievalFamily(slot);
    const candidates = familyChunkIds.get(family) || [];
    const usage = familyUsage.get(family) || new Map();
    // Candidate order remains relevance-ranked. Among equally suitable
    // evidence, prefer chunks used by fewer earlier slots so a multi-slot
    // request does not repeatedly ask about its first source sentence.
    // It is a soft diversity rule: when the source is genuinely narrow the
    // least-used candidates cycle rather than fabricating unrelated context.
    const chunkIds = candidates
      .map((id, index) => ({ id, index, used: usage.get(String(id)) || 0 }))
      .sort((left, right) => left.used - right.used || left.index - right.index)
      .slice(0, 2)
      .map(({ id }) => id);
    chunkIds.forEach((id) => usage.set(String(id), (usage.get(String(id)) || 0) + 1));
    familyUsage.set(family, usage);
    const groupSlots = stimulusGroupId
      ? slots.filter((candidate) => String(candidate?.stimulusGroupId || '') === stimulusGroupId)
      : [slot];
    const bundle = {
      evidenceBundleId: `bundle-${String(bundles.length + 1).padStart(3, '0')}`,
      slotId: slot.slotId,
      slotIds: groupSlots.map((candidate) => candidate.slotId),
      questionType: slot.questionType,
      slotQuestionTypes: groupSlots.map((candidate) => candidate.questionType),
      evidenceFamily: family,
      chunkIds,
      ...(stimulusGroupId ? {
        stimulusGroupId,
        stimulusType: slot.stimulusType,
        // Xamigo, not the provider, chooses the raw persisted chunk that
        // becomes the shared candidate-facing passage.
        stimulusChunkId: chunkIds[0] || null,
      } : {}),
    };
    bundles.push(bundle);
    bundleById.set(bundle.evidenceBundleId, bundle);
    groupSlots.forEach((groupSlot) => { groupSlot.evidenceBundleId = bundle.evidenceBundleId; });
    if (stimulusGroupId) bundledStimulusGroups.add(stimulusGroupId);
  }
  return { bundles, bundleById };
};

const serializablePlan = ({ planId, fingerprint, sourceVersion, sourceIds, chunks, bundles, discovery, families }) => ({
  planId,
  fingerprint,
  sourceVersionFingerprint: sourceVersion.fingerprint,
  authorizedSourceIds: sourceIds,
  chunkIds: chunks.map((chunk) => String(chunk._id)),
  chunkSourceIds: Object.fromEntries(chunks.map((chunk) => [String(chunk._id), String(chunk.sourceId)])),
  bundles,
  discovery,
  families,
  createdAt: new Date().toISOString(),
});

export const materializeEvidencePlan = async ({ tenantId, plan }) => {
  const sourceIds = unique(plan?.authorizedSourceIds);
  const chunkIds = unique(plan?.chunkIds);
  const rawChunks = chunkIds.length
    ? await ContextChunk.find({ tenantId, sourceId: { $in: sourceIds }, _id: { $in: chunkIds } })
      .select('_id sourceId chunkIndex text sectionTitle pageStart pageEnd embedding')
      .lean()
    : [];
  const chunks = await enrichChunkSourceRoles({ tenantId, chunks: rawChunks });
  const chunksById = new Map(chunks.map((chunk) => [String(chunk._id), chunk]));
  const missing = chunkIds.filter((id) => !chunksById.has(id));
  return { chunks, chunksById, missingChunkIds: missing };
};

export const getOrCreateEvidencePlan = async ({
  tenantId,
  userId,
  sourceIds,
  topic = '',
  instructions = '',
  slots = [],
  academicContext = {},
  frameworkContext = {},
  // Used only for a bounded, slot-targeted recovery. It deliberately skips
  // the shared cache and does not overwrite the full-plan cache entry with a
  // subset of slots.
  forceRefresh = false,
}) => {
  const startedAt = Date.now();
  const authorizedSourceIds = unique(sourceIds).sort();
  const authStartedAt = Date.now();
  const sourceVersion = await sourceVersionFingerprint({ tenantId, sourceIds: authorizedSourceIds });
  const sourceAuthorizationMs = Date.now() - authStartedAt;
  const keyInputs = {
    tenantId: String(tenantId),
    sourceIds: authorizedSourceIds,
    sourceVersionFingerprint: sourceVersion.fingerprint,
    topic: String(topic || '').trim(),
    creatorInstructionHash: hash(String(instructions || '')),
    questionDistribution: slots.map((slot) => ({
      questionType: slot.questionType,
      evidenceFamily: slot.evidenceFamily,
      stimulusGroupId: slot.stimulusGroupId || null,
      stimulusType: slot.stimulusType || null,
    })),
    academicContext,
    frameworkContext,
  };
  const inputFingerprint = hash(stable(keyInputs));
  const cacheKey = `${CACHE_PREFIX}${inputFingerprint}`;
  // IDs / hashes / counts only — no source text. Lets a preflight-vs-worker
  // cache-key mismatch (why the worker repeats retrieval) be diagnosed.
  logDebug('evidencePlan.cacheKey: computed evidence-plan cache key', {
    fingerprint: inputFingerprint,
    tenantId: String(tenantId),
    sourceCount: authorizedSourceIds.length,
    sourceVersionFingerprint: sourceVersion.fingerprint,
    topicLen: keyInputs.topic.length,
    slotCount: slots.length,
    frameworkHash: hash(frameworkContext || {}),
    academicHash: hash(academicContext || {}),
  });
  const cached = forceRefresh ? { plan: null, cache: 'TARGETED_REFRESH' } : await cacheRead(cacheKey);
  let retrievalRefreshCount = 0;
  if (cached.plan) {
    const materialized = await materializeEvidencePlan({ tenantId, plan: cached.plan });
    if (!materialized.missingChunkIds.length) {
      return {
        plan: cached.plan,
        ...materialized,
        metrics: { evidencePlanningMs: Date.now() - startedAt, sourceAuthorizationMs, sourceDiscoveryMs: 0, queryEmbeddingMs: 0, retrievalMs: 0, embeddingCalls: 0, retrievalCalls: 0, retrievalRefreshCount: 0, cacheStatus: cached.cache, cacheHit: true, cacheKeyFingerprint: inputFingerprint },
      };
    }
    // A cache entry whose chunk IDs no longer materialize is rebuilt exactly
    // once in this request. Generation retries never reach this branch.
    retrievalRefreshCount = Math.min(1, sourceGroundedConfig.MAX_RETRIEVAL_REFRESHES);
  }

  const requestedTypes = [...new Set(slots.map((slot) => slot.questionType))];
  const families = [...new Set(slots.map(retrievalFamily))].slice(0, sourceGroundedConfig.MAX_RETRIEVAL_INTENTS_PER_RUN);
  // Discovery and all type-family intents share one array embedding call. It
  // is intentionally performed after route authorization and before any
  // chunk selection; no per-question embedding work occurs here.
  const queryTexts = [
    buildQueryText({ topic, instructions, questionTypes: requestedTypes }),
    ...families.map((family) => buildTypeAwareRetrievalIntent({
      topic,
      instructions,
      questionType: familyRepresentativeType(slots, family),
    })),
  ];
  const embeddingStartedAt = Date.now();
  const queryEmbeddings = await embedTexts(queryTexts, { tenantId, userId, feature: 'source_grounded_evidence_plan_query' });
  const queryEmbeddingMs = Date.now() - embeddingStartedAt;

  const discoveryStartedAt = Date.now();
  const discoveryPlan = await buildGenerationEvidencePlan({
    tenantId,
    contextSourceIds: authorizedSourceIds,
    topic,
    instructions,
    questionTypes: requestedTypes,
    queryEmbedding: queryEmbeddings[0] || null,
  });
  const selectedSourceIds = discoveryPlan.selectedContextSourceIds.length
    ? discoveryPlan.selectedContextSourceIds
    : [];
  const sourceDiscoveryMs = Date.now() - discoveryStartedAt;
  const rawChunks = selectedSourceIds.length
    ? await loadPlanChunks({ tenantId, sourceIds: selectedSourceIds })
    : [];
  const chunks = await enrichChunkSourceRoles({ tenantId, chunks: rawChunks });
  const chunksById = new Map(chunks.map((chunk) => [String(chunk._id), chunk]));
  const embeddings = queryEmbeddings.slice(1);
  const retrievalStartedAt = Date.now();
  const familyChunkIds = new Map();
  families.forEach((family, index) => {
    const requirement = getSourceGroundingRequirement(familyRepresentativeType(slots, family));
    // More planned slots receive a broader evidence inventory, while still
    // capping each family to the existing bounded retrieval budget. This is
    // one local selection over the already-loaded READY chunks, not a
    // retrieval/network call per question.
    const familySlotCount = slots.filter((slot) => retrievalFamily(slot) === family).length;
    const familyLimit = Math.min(
      sourceGroundedConfig.RETRIEVAL_TOP_K,
      Math.max(6, Math.ceil(familySlotCount / 2)),
    );
    const ranked = rankAndBalanceChunks(chunks, embeddings[index] || [], familyLimit);
    const suitable = ranked.filter((chunk) => {
      if (requirement.kind === SOURCE_GROUNDING_CLASSES.PASSAGE_ANCHORED) {
        // Assess the presentation form but retain the raw ContextChunk ID.
        // The cleaner never writes to Mongo and provenance always resolves
        // from that original immutable text.
        return isUsableSourcePassage(cleanSourceStimulusText(chunk.text), requirement.minPassageCharacters);
      }
      return true;
    });
    familyChunkIds.set(family, suitable.map((chunk) => String(chunk._id)));
  });
  const retrievalMs = Date.now() - retrievalStartedAt;
  const { bundles } = buildBundles({ slots, familyChunkIds });
  const discovery = {
    selectedSources: selectedSourceIds.length,
    droppedSources: discoveryPlan.droppedContextSourceIds.length,
    sourceIds: selectedSourceIds,
    conceptAnchors: discoveryPlan.conceptAnchors || [],
  };
  const plan = serializablePlan({
    planId: `ep_${inputFingerprint.slice(0, 24)}`,
    fingerprint: inputFingerprint,
    sourceVersion,
    sourceIds: selectedSourceIds,
    chunks,
    bundles,
    discovery,
    families,
  });
  const cacheStatus = forceRefresh ? 'TARGETED_REFRESH' : await cacheWrite(cacheKey, plan);
  return {
    plan,
    chunks,
    chunksById,
    missingChunkIds: [],
    metrics: {
      evidencePlanningMs: Date.now() - startedAt,
      sourceAuthorizationMs,
      sourceDiscoveryMs,
      queryEmbeddingMs,
      retrievalMs,
      // Discovery plus every type-family intent above used exactly one array
      // embedding request, never one network call per family or slot.
      embeddingCalls: queryTexts.length ? 1 : 0,
      retrievalCalls: selectedSourceIds.length ? 1 : 0,
      retrievalRefreshCount,
      cacheStatus,
      cacheHit: false,
      cacheKeyFingerprint: inputFingerprint,
    },
  };
};

export const summarizeScalableEvidencePlan = (plan = {}) => ({
  planId: plan.planId || null,
  fingerprint: plan.fingerprint || null,
  sourceVersionFingerprint: plan.sourceVersionFingerprint || null,
  sourcesAuthorized: Array.isArray(plan.authorizedSourceIds) ? plan.authorizedSourceIds.length : 0,
  sourcesRelevant: plan.discovery?.selectedSources || 0,
  sourcesDropped: plan.discovery?.droppedSources || 0,
  retrievalFamilies: plan.families || [],
  evidenceBundles: Array.isArray(plan.bundles) ? plan.bundles.length : 0,
  sourceStimulusGroups: (Array.isArray(plan.bundles) ? plan.bundles : []).filter((bundle) => bundle?.stimulusGroupId).length,
  slotCoverage: (Array.isArray(plan.bundles) ? plan.bundles : []).reduce((summary, bundle) => {
    const evidenceCount = Array.isArray(bundle?.chunkIds) ? bundle.chunkIds.length : 0;
    const band = evidenceCount >= 2 ? 'strong' : evidenceCount === 1 ? 'limited' : 'unsupported';
    const coveredSlotIds = Array.isArray(bundle?.slotIds) && bundle.slotIds.length ? bundle.slotIds : [bundle?.slotId];
    summary[band] += coveredSlotIds.length;
    const types = Array.isArray(bundle?.slotQuestionTypes) && bundle.slotQuestionTypes.length
      ? bundle.slotQuestionTypes
      : [bundle?.questionType];
    types.forEach((type) => {
      const key = String(type || 'UNKNOWN');
      if (!summary.byType[key]) summary.byType[key] = { strong: 0, limited: 0, unsupported: 0 };
      summary.byType[key][band] += 1;
    });
    return summary;
  }, { strong: 0, limited: 0, unsupported: 0, byType: {} }),
});

// Rebuild evidence for only the failed slots. The call reuses persisted READY
// chunks and embeddings; it never downloads, parses, OCRs, chunks or embeds a
// selected document again. Callers merge only the returned bundle topology
// into the existing run plan, preserving evidence already used by accepted
// slots.
export const refreshEvidenceBundlesForSlots = async ({
  tenantId,
  userId,
  sourceIds,
  topic = '',
  instructions = '',
  slots = [],
  academicContext = {},
  frameworkContext = {},
}) => getOrCreateEvidencePlan({
  tenantId,
  userId,
  sourceIds,
  topic,
  instructions,
  slots,
  academicContext,
  frameworkContext,
  forceRefresh: true,
});

export const evidencePlanInternals = Object.freeze({ stable, hash, retrievalFamily, buildBundles, localCache, enrichChunkSourceRoles });

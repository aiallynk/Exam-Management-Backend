import ContextSource from '../models/ContextSource.js';
import ContextChunk from '../models/ContextChunk.js';
import LibraryResource from '../models/LibraryResource.js';
import { runEngineChatCompletion } from './aiEngine/aiEngineClient.js';
import { AI_OPERATIONS } from './aiEngine/aiOperations.js';
import { resolveTenantFeature } from './tenantFeatureService.js';
import { logError } from '../utils/logger.js';

const METADATA_PROMPT = `Analyze this academic content excerpt and return JSON with optional suggested metadata only:
title, resourceType, subject, chapter, unit, topic, language, academicLevel, potentialAcademicScopeSuggestion, keywords.
Use UNKNOWN for fields you cannot infer. Do not return tenant IDs, user IDs, database IDs, permission fields, or any academic-scope IDs. These are suggestions for an educator to review, not authoritative metadata.`;

const normalizeSuggestion = (raw = {}) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const text = (value, max = 200) => {
    const normalized = String(value || '').trim();
    return normalized && normalized.toUpperCase() !== 'UNKNOWN' ? normalized.slice(0, max) : '';
  };
  const keywords = Array.isArray(raw.keywords)
    ? [...new Set(raw.keywords.map((value) => text(value, 80)).filter(Boolean))].slice(0, 20)
    : [];
  return {
    title: text(raw.title, 300),
    resourceType: text(raw.resourceType, 80),
    subject: text(raw.subject, 200),
    chapter: text(raw.chapter, 200),
    unit: text(raw.unit, 200),
    topic: text(raw.topic, 200),
    language: text(raw.language, 100),
    academicLevel: text(raw.academicLevel, 200),
    potentialAcademicScopeSuggestion: text(raw.potentialAcademicScopeSuggestion, 300),
    keywords,
  };
};

export const enrichContentMetadata = async ({ tenantId, userId, sourceId, resourceId = null }) => {
  const startedAt = Date.now();
  const indexing = await resolveTenantFeature(tenantId, 'AI_CONTENT_INDEXING');
  if (!indexing?.effectiveEnabled) return { enriched: false, reason: 'AI_CONTENT_INDEXING disabled' };

  const source = await ContextSource.findOne({ _id: sourceId, tenantId }).lean();
  if (!source || source.status !== 'READY') return { enriched: false, reason: 'Source not ready' };

  const chunk = await ContextChunk.findOne({ tenantId, sourceId }).select('text').lean();
  const textForModel = String(chunk?.text || '').slice(0, 6000);

  if (!textForModel.trim()) return { enriched: false, reason: 'No text for enrichment' };

  const completion = await runEngineChatCompletion({
    operation: AI_OPERATIONS.CONTENT_METADATA_ENRICHMENT,
    tenantId,
    userId,
    feature: 'content_metadata_enrichment',
    request: {
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: METADATA_PROMPT },
        { role: 'user', content: textForModel },
      ],
    },
  });

  let detected = {};
  try {
    detected = normalizeSuggestion(JSON.parse(completion?.choices?.[0]?.message?.content || '{}'));
  } catch {
    detected = {};
  }

  await ContextSource.updateOne(
    { _id: sourceId, tenantId },
    {
      $set: {
        detectedMetadata: detected,
        metadataEnrichedAt: new Date(),
        'processingPerformance.enrichmentMs': Date.now() - startedAt,
      },
    }
  );

  if (resourceId) {
    const resource = await LibraryResource.findOne({ _id: resourceId, tenantId });
    if (resource) {
      // Do not silently write inferred values into educator metadata. The
      // suggestion is retained on the logical resource for review; applying
      // it remains an explicit editor action.
      resource.metadataSuggestions = {
        detected,
        sourceId: String(sourceId),
        generatedAt: new Date(),
      };
      await resource.save();
    }
  }

  return { enriched: true, detected };
};

export { normalizeSuggestion };

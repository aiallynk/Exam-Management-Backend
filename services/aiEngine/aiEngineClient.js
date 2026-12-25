import crypto from 'node:crypto';
import { executeAIOperation } from './aiEngine.js';
import { AI_OPERATIONS } from './aiOperations.js';
import { getModelForOperation } from './aiConfigService.js';
import { getProviderForOperation } from './providerRegistry.js';

const countImageInputs = (request = {}) => describeImageInputs(request).inputImageCount;

const describeImageInputs = (request = {}) => {
  const messages = Array.isArray(request.messages) ? request.messages : [];
  const inputs = [];
  messages.forEach((message) => {
    const content = message?.content;
    if (!Array.isArray(content)) return;
    content.forEach((part) => {
      const isImage = part?.type === 'image_url' || part?.type === 'input_image' || part?.inlineData || part?.image_url;
      if (!isImage) return;
      const url = typeof part?.image_url === 'string' ? part.image_url : (part?.image_url?.url || '');
      const inline = String(part?.inlineData?.data || '');
      const dataUrl = url.startsWith('data:') ? (url.split(',')[1] || '') : '';
      const mime = part?.inlineData?.mimeType || part?.mime_type || (url.startsWith('data:') ? url.slice(5, url.indexOf(';')) : '');
      const payload = inline || dataUrl;
      inputs.push({
        role: 'input',
        mime: String(mime || ''),
        sizeBytes: payload ? Math.floor(payload.length * 0.75) : null,
        width: Number.isFinite(Number(part?.width)) ? Number(part.width) : null,
        height: Number.isFinite(Number(part?.height)) ? Number(part.height) : null,
        source: inline || dataUrl ? 'inline' : (url ? 'url' : 'unknown'),
        detail: String(part?.image_url?.detail || part?.detail || ''),
      });
    });
  });
  return { inputImageCount: inputs.length, inputs };
};

const hashPrompt = (value) => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value || '')).digest('hex');

/**
 * Canonical application entry point for AI chat/completion requests.
 * All product code should call these helpers instead of instantiating providers.
 */
export const runEngineChatCompletion = async ({
  operation = AI_OPERATIONS.QUESTION_GENERATION,
  feature,
  tenantId = null,
  userId = null,
  request = {},
  model = null,
  questionCount = null,
  // Durable generation run this provider call belongs to (for run telemetry
  // aggregation and legacy-quota exclusion). Optional; null for one-off calls.
  generationRunId = null,
  // Optional sub-operation tag for run telemetry, e.g. GROUNDED_SHARD /
  // TOPIC_SUPPLEMENT / SLOT_RETRY / GROUNDING_CHECK. No prompt/source text.
  subOperation = null,
  // Optional per-call overrides of the global AI runtime retry/timeout budget.
  maxRetries = null,
  requestTimeoutMs = null,
  attribution = {},
}) => {
  const resolvedModel = model || request.model || getModelForOperation(operation);
  const imageDescription = describeImageInputs(request);
  const result = await executeAIOperation(
    operation,
    { request: { ...request, model: resolvedModel } },
    {
      tenantId,
      userId,
      feature: feature || operation.toLowerCase(),
      model: resolvedModel,
      questionCount,
      generationRunId,
      subOperation,
      ...(Number.isFinite(maxRetries) ? { maxRetries } : {}),
      ...(Number.isFinite(requestTimeoutMs) ? { requestTimeoutMs } : {}),
      reasoningEffort: request.reasoning_effort || request.reasoning?.effort || null,
      imageInputCount: imageDescription.inputImageCount,
      hasImage: imageDescription.inputImageCount > 0,
      imageMetadata: imageDescription.inputImageCount ? {
        inputImageCount: imageDescription.inputImageCount,
        inputs: imageDescription.inputs,
        model: resolvedModel,
      } : undefined,
      promptCharacterCount: JSON.stringify(request.messages || request.input || '').length,
      promptHash: hashPrompt(request.messages || request.input || ''),
      examId: attribution.examId || null,
      examName: attribution.examName || '',
      questionId: attribution.questionId || null,
      questionIds: attribution.questionIds || [],
      questionType: attribution.questionType || '',
      subjectName: attribution.subjectName || '',
      difficulty: attribution.difficulty || '',
      attemptId: attribution.attemptId || null,
      batchId: attribution.batchId || generationRunId,
      module: attribution.module,
      requestType: attribution.requestType,
      correlationId: attribution.correlationId,
    }
  );
  if (result?.raw?.choices) {
    // Keep the legacy Chat Completions shape while making safe provider
    // telemetry available to the generation orchestrator. No prompt, source
    // contents, credentials, or raw request is attached here.
    return {
      ...result.raw,
      xamigoTelemetry: {
        provider: result.provider || null,
        model: result.model || resolvedModel,
        latencyMs: Number(result.latencyMs) || 0,
        retryCount: Number(result.retryCount) || 0,
        usage: result.usage || result.raw?.usage || null,
      },
    };
  }
  const content = result?.content || '';
  return {
    id: `engine-${operation.toLowerCase()}-${Date.now()}`,
    model: result?.model || resolvedModel,
    choices: [{ index: 0, message: { role: 'assistant', content } }],
    usage: result?.usage || null,
  };
};

export const runEngineEmbedding = async ({
  texts,
  tenantId = null,
  userId = null,
  feature = 'embedding',
}) => {
  const input = Array.isArray(texts) ? texts : [texts];
  const result = await executeAIOperation(
    AI_OPERATIONS.EMBEDDING,
    { texts: input },
    { tenantId, userId, feature, model: getModelForOperation(AI_OPERATIONS.EMBEDDING) }
  );
  const embeddings = result.embeddings || [];
  return Array.isArray(texts) ? embeddings : (embeddings[0] || null);
};

export const isEngineOperationAvailable = (operation) => {
  try {
    const { provider } = getProviderForOperation(operation);
    if (!provider.supports(operation)) return false;
    const health = typeof provider.getHealth === 'function' ? provider.getHealth() : null;
    return Boolean(health?.configured);
  } catch {
    return false;
  }
};

export const runEngineImageGeneration = async ({
  request,
  tenantId = null,
  userId = null,
  feature = 'question_image_generation',
  model = null,
}) => {
  const resolvedModel = model || request?.model || getModelForOperation(AI_OPERATIONS.QUESTION_IMAGE_GENERATION);
  const generatedImageCount = Math.max(1, Math.floor(Number(request?.n) || 1));
  const result = await executeAIOperation(
    AI_OPERATIONS.QUESTION_IMAGE_GENERATION,
    { request: { ...request, model: resolvedModel } },
    {
      tenantId,
      userId,
      feature,
      model: resolvedModel,
      generatedImageCount,
      imageMetadata: {
        role: 'generated',
        generatedImageCount,
        generationDimensions: String(request?.size || ''),
        quality: String(request?.quality || ''),
        model: resolvedModel,
        outputFormat: String(request?.output_format || request?.response_format || ''),
        source: 'generated',
      },
    }
  );
  return result.raw;
};

export const isOpenAIEngineConfigured = () => isEngineOperationAvailable(AI_OPERATIONS.QUESTION_GENERATION);

export const isEmbeddingEngineConfigured = () => isEngineOperationAvailable(AI_OPERATIONS.EMBEDDING);

export const isImageGenerationEngineConfigured = () => isEngineOperationAvailable(AI_OPERATIONS.QUESTION_IMAGE_GENERATION);

export { describeImageInputs };

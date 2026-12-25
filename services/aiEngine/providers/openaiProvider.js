import config from '../../../config/env.js';
import { AI_OPERATIONS } from '../aiOperations.js';
import { getModelForOperation } from '../aiConfigService.js';
import { getOpenAIClient } from '../openaiClient.js';
import { modelSupportsReasoningEffort, modelRestrictsSampling } from './openaiModelCapabilities.js';

const SUPPORTED = new Set([
  AI_OPERATIONS.QUESTION_GENERATION,
  AI_OPERATIONS.CONTENT_GROUNDED_QUESTION_GENERATION,
  AI_OPERATIONS.QUESTION_REGENERATION,
  AI_OPERATIONS.QUESTION_REPAIR,
  AI_OPERATIONS.QUESTION_CLASSIFICATION,
  AI_OPERATIONS.COGNITIVE_CLASSIFICATION,
  AI_OPERATIONS.BLOOM_CLASSIFICATION,
  AI_OPERATIONS.QUESTION_EXPLANATION_GENERATION,
  AI_OPERATIONS.EMBEDDING,
  AI_OPERATIONS.GUIDELINE_INTERPRETATION,
  AI_OPERATIONS.CONTENT_METADATA_ENRICHMENT,
  AI_OPERATIONS.ANSWER_TEXT_EVALUATION,
  AI_OPERATIONS.ANSWER_RUBRIC_EVALUATION,
]);

const extractUsage = (usage = {}) => {
  const promptDetails = usage.prompt_tokens_details || usage.input_tokens_details || {};
  const completionDetails = usage.completion_tokens_details || usage.output_tokens_details || {};
  const promptTokens = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? usage.output_tokens ?? 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: usage.total_tokens ?? usage.totalTokens ?? (Number(promptTokens) + Number(completionTokens)),
    // GPT-5.6 returns these only when the selected endpoint/account exposes
    // them. Preserve zero/absent honestly instead of inventing cache hits.
    cached_input_tokens: promptDetails.cached_tokens ?? usage.cached_input_tokens ?? 0,
    cache_write_tokens: promptDetails.cache_write_tokens ?? usage.cache_write_tokens ?? 0,
    reasoning_tokens: completionDetails.reasoning_tokens ?? usage.reasoning_tokens ?? 0,
  };
};

// Model/endpoint parameter-shape normalization funnels through here — the one
// place every OpenAI chat call passes — rather than special-casing ~20 call
// sites. See ./openaiModelCapabilities.js for the per-model rules.
//   - Reasoning models (gpt-5 family, o-series) reject non-default sampling
//     controls and renamed the output-token cap.
//   - Non-reasoning models (gpt-4o, gpt-4o-mini, gpt-4-turbo, gpt-3.5) reject
//     `reasoning_effort` / `reasoning` outright (a hard 400).
const SAMPLING_PARAMS = ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'logprobs', 'top_logprobs'];
const REASONING_PARAMS = ['reasoning_effort', 'reasoning'];

const renameMaxTokens = (payload) => {
  if (payload.max_tokens != null && payload.max_completion_tokens == null) {
    payload.max_completion_tokens = payload.max_tokens;
  }
  delete payload.max_tokens;
};

const adaptRequestForModel = (model, request = {}) => {
  const payload = { ...request };
  if (modelRestrictsSampling(model)) {
    SAMPLING_PARAMS.forEach((key) => delete payload[key]);
    renameMaxTokens(payload);
  }
  if (!modelSupportsReasoningEffort(model)) {
    // e.g. gpt-4o-mini used for grounding/classification — a `reasoning_effort`
    // here is a 400. Drop it silently; the call site does not need to know.
    REASONING_PARAMS.forEach((key) => delete payload[key]);
  }
  return payload;
};

// Defensive fallback for model names we can't pattern-match (custom or
// future ids). OpenAI returns a 400 naming the offending parameter; drop it
// and let the caller retry once.
const stripRejectedParam = (payload, error) => {
  if (error?.status !== 400) return null;
  const detail = `${error?.message || ''} ${error?.error?.message || ''}`.toLowerCase();
  const named = String(error?.error?.param || '').toLowerCase();
  const next = { ...payload };
  let changed = false;
  const isRejected = (key) => named === key
    || detail.includes(`'${key}'`)
    || detail.includes(`\`${key}\``)
    || detail.includes(`${key} does not support`)
    || detail.includes(`unrecognized request argument supplied: ${key}`);
  for (const key of [...SAMPLING_PARAMS, ...REASONING_PARAMS]) {
    if (key in next && isRejected(key)) { delete next[key]; changed = true; }
  }
  if (('max_tokens' in next) && (isRejected('max_tokens') || detail.includes('max_completion_tokens'))) {
    renameMaxTokens(next);
    changed = true;
  }
  return changed ? next : null;
};

const createChatCompletionResilient = async (client, payload) => {
  let current = payload;
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await client.chat.completions.create(current);
    } catch (error) {
      const next = stripRejectedParam(current, error);
      if (!next) throw error;
      current = next;
      lastError = error;
    }
  }
  throw lastError;
};

export const createOpenAIProvider = () => ({
  id: 'openai',
  supports(operation) {
    return SUPPORTED.has(operation);
  },
  getHealth() {
    const configured = Boolean(config.openaiApiKey);
    return {
      configured,
      status: configured ? 'CONFIGURED' : 'UNAVAILABLE',
      models: {
        question: getModelForOperation(AI_OPERATIONS.QUESTION_GENERATION),
        classification: getModelForOperation(AI_OPERATIONS.QUESTION_CLASSIFICATION),
        embedding: getModelForOperation(AI_OPERATIONS.EMBEDDING),
      },
    };
  },
  async generateStructured({ operation, request, context = {} }) {
    const client = getOpenAIClient();
    if (!client) throw new Error('OpenAI is not configured.');
    const model = context.model || request.model || getModelForOperation(operation);
    const completion = await createChatCompletionResilient(client, {
      model,
      ...adaptRequestForModel(model, request),
    });
    return {
      provider: 'openai',
      model: completion?.model || model,
      operation,
      raw: completion,
      content: completion?.choices?.[0]?.message?.content || '',
      usage: extractUsage(completion?.usage || {}),
      providerRequestId: completion?._request_id || '',
      providerResponseId: completion?.id || '',
    };
  },
  async generateText(params) {
    return this.generateStructured(params);
  },
  async embed({ texts, context = {} }) {
    const client = getOpenAIClient();
    if (!client) throw new Error('OpenAI is not configured.');
    const model = getModelForOperation(AI_OPERATIONS.EMBEDDING);
    const response = await client.embeddings.create({ model, input: texts });
    return {
      provider: 'openai',
      model: response?.model || model,
      embeddings: response?.data?.map((item) => item.embedding) || [],
      usage: extractUsage(response?.usage || {}),
    };
  },
});

// Test-only: the deterministic request normalizers. Not part of the provider
// interface — do not call from application code (use the adapter).
export const openAiProviderInternals = Object.freeze({
  adaptRequestForModel,
  stripRejectedParam,
  SAMPLING_PARAMS,
  REASONING_PARAMS,
});

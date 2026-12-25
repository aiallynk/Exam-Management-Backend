// ─────────────────────────────────────────────────────────────────────────────
// OpenAI request-shape capabilities, per model and per endpoint.
//
// This backend talks to OpenAI through ONE endpoint today — Chat Completions
// (`client.chat.completions.create`, openai SDK 4.x). There is no Responses
// API adapter. `reasoning_effort` is the correct Chat Completions parameter
// name for a reasoning-capable model (gpt-5 family, o-series); a
// NON-reasoning model (gpt-4o, gpt-4o-mini, gpt-4-turbo, gpt-3.5) rejects it
// with `400 Unrecognized request argument supplied: reasoning_effort`.
//
// All endpoint/model parameter-shape knowledge lives here so individual
// application services never invent provider parameter syntax. If a Responses
// API adapter is added later, extend `buildReasoningParam` — call sites keep
// passing a plain effort string.
// ─────────────────────────────────────────────────────────────────────────────

export const OPENAI_ENDPOINTS = Object.freeze({
  CHAT_COMPLETIONS: 'chat.completions',
  RESPONSES: 'responses',
});

// The only endpoint currently wired (see services/aiEngine/providers/openaiProvider.js).
export const OPENAI_ACTIVE_ENDPOINT = OPENAI_ENDPOINTS.CHAT_COMPLETIONS;

// gpt-5 family (incl. gpt-5.6-luna) and o1..o9 are reasoning models: they
// accept `reasoning_effort` and reject non-default sampling controls.
const REASONING_MODEL = /^(o[1-9](-|$)|gpt-5)/i;

export const modelSupportsReasoningEffort = (model) => REASONING_MODEL.test(String(model || '').trim());

// Same family also rejects temperature / top_p / penalties / logprobs and
// renamed the output-token cap (kept as its own predicate so the two concerns
// stay independent even though the set is identical today).
export const modelRestrictsSampling = (model) => REASONING_MODEL.test(String(model || '').trim());

const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export const normalizeReasoningEffort = (value, fallback = 'medium') => {
  const normalized = String(value || '').trim().toLowerCase();
  return REASONING_EFFORTS.has(normalized) ? normalized : fallback;
};

// A reasoning model spends `max_completion_tokens` on HIDDEN reasoning tokens
// before any visible output. A budget sized only for the visible JSON makes
// the model hit the ceiling mid-reasoning → `400 Could not finish the message
// because max_tokens or model output limit was reached`. Add an effort-scaled
// reasoning allowance on top of the visible-output estimate. Values are
// deliberately generous — OpenAI bills only tokens actually produced, and a
// too-small ceiling wastes the whole (already-paid) call.
const REASONING_HEADROOM_TOKENS = Object.freeze({
  none: 0,
  minimal: 2000,
  low: 6000,
  medium: 16000,
  high: 28000,
  xhigh: 40000,
  max: 60000,
});

/**
 * `max_completion_tokens` for a chat request, capacity-aware.
 *   - non-reasoning model: the visible-output estimate (clamped to hardCap).
 *   - reasoning model: visible estimate + an effort-scaled reasoning allowance.
 * @param {{ model?: string, effort?: string, visibleOutputTokens?: number, hardCap?: number }} input
 * @returns {number}
 */
export const resolveMaxCompletionTokens = ({ model, effort, visibleOutputTokens, hardCap = Number.MAX_SAFE_INTEGER } = {}) => {
  const visible = Math.max(256, Math.ceil(Number(visibleOutputTokens) || 0));
  if (!modelSupportsReasoningEffort(model)) return Math.min(hardCap, visible);
  const headroom = REASONING_HEADROOM_TOKENS[normalizeReasoningEffort(effort)] ?? REASONING_HEADROOM_TOKENS.medium;
  return Math.min(hardCap, visible + headroom);
};

/**
 * Endpoint-correct reasoning parameters for a request.
 *   chat.completions -> { reasoning_effort: '<effort>' }
 *   responses        -> { reasoning: { effort: '<effort>' } }
 * Never returns both. Returns `{}` when the model cannot use reasoning at all
 * (so the caller/adapter simply omits it).
 *
 * @param {{ endpoint?: string, model?: string, effort?: string }} input
 * @returns {Record<string, any>}
 */
export const buildReasoningParam = ({ endpoint = OPENAI_ACTIVE_ENDPOINT, model, effort } = {}) => {
  if (model && !modelSupportsReasoningEffort(model)) return {};
  const value = normalizeReasoningEffort(effort);
  if (endpoint === OPENAI_ENDPOINTS.RESPONSES) return { reasoning: { effort: value } };
  return { reasoning_effort: value };
};

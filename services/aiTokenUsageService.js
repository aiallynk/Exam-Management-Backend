import mongoose from 'mongoose';
import AITokenUsage from '../models/AITokenUsage.js';
import config from '../config/env.js';
import { getRequestContext } from '../middleware/requestContext.js';
import { normalizeModelName } from '../utils/aiPricing.js';
import { evaluateAiUsageAlertRules } from './systemAlertService.js';

const VALID_REQUEST_STATUSES = new Set(['SUCCESS', 'FAILED', 'TIMEOUT', 'CANCELLED', 'RATE_LIMITED', 'RETRIED', 'PARTIALLY_COMPLETED']);
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LEGACY_QUESTION_COUNT_MODEL_REGEX = new RegExp(
  `^${escapeRegex(normalizeModelName(config.openaiModel) || DEFAULT_OPENAI_MODEL)}`,
  'i'
);

const asNonNegativeInteger = (value) => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return Math.floor(numeric);
};

const toNonNegativeNumber = (value) => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return numeric;
};

const asPositiveInteger = (value, fallback = 1) => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return Math.max(1, Math.floor(fallback));
  return Math.max(1, Math.floor(numeric));
};

const normalizeRequestStatus = (value) => {
  const normalized = String(value || '')
    .trim()
    .toUpperCase();
  return VALID_REQUEST_STATUSES.has(normalized) ? normalized : 'SUCCESS';
};

const normalizeErrorMessage = (value) =>
  String(value || '')
    .trim()
    .slice(0, 500);

const resolveTenantCandidateFromRequest = (req = null, requestUser = null) => {
  if (!req || typeof req !== 'object') {
    return requestUser?.tenantId ?? requestUser?.tenant_id ?? requestUser?.tenant?._id ?? null;
  }

  return (
    requestUser?.tenantId ??
    requestUser?.tenant_id ??
    requestUser?.tenant?._id ??
    req?.tenantId ??
    req?.tenant_id ??
    req?.body?.tenantId ??
    req?.body?.tenant_id ??
    req?.params?.tenantId ??
    req?.params?.tenant_id ??
    req?.query?.tenantId ??
    req?.query?.tenant_id ??
    null
  );
};

const resolveTokenUsage = (usage) => {
  const usageObject = usage && typeof usage === 'object' ? usage : {};

  const promptTokens = asNonNegativeInteger(
    usageObject.prompt_tokens ??
      usageObject.input_tokens ??
      usageObject.promptTokens ??
      usageObject.inputTokens
  );

  const completionTokens = asNonNegativeInteger(
    usageObject.completion_tokens ??
      usageObject.output_tokens ??
      usageObject.completionTokens ??
      usageObject.outputTokens
  );

  const explicitTotalTokens = toNonNegativeNumber(
    usageObject.total_tokens ??
      usageObject.totalTokens ??
      usageObject.total ??
      usageObject.total_token_count
  );

  const totalTokens = asNonNegativeInteger(
    explicitTotalTokens > 0 ? explicitTotalTokens : promptTokens + completionTokens
  );
  const promptDetails = usageObject.prompt_tokens_details || usageObject.input_tokens_details || {};
  const completionDetails = usageObject.completion_tokens_details || usageObject.output_tokens_details || {};
  const cachedInputTokens = Math.min(promptTokens, asNonNegativeInteger(
    promptDetails.cached_tokens ?? usageObject.cached_input_tokens ?? usageObject.cachedInputTokens ?? 0
  ));
  const reasoningTokens = asNonNegativeInteger(
    completionDetails.reasoning_tokens ?? usageObject.reasoning_tokens ?? usageObject.reasoningTokens ?? 0
  );

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    cached_input_tokens: cachedInputTokens,
    uncached_input_tokens: Math.max(promptTokens - cachedInputTokens, 0),
    reasoning_tokens: reasoningTokens,
  };
};

const extractUsageFromCompletion = (completion) => {
  const usageCandidates = [
    completion?.usage,
    completion?.token_usage,
    completion?.usage_metadata,
    completion?.choices?.[0]?.usage,
    completion?.response?.usage,
    completion?.meta?.usage,
  ];

  for (const candidate of usageCandidates) {
    const resolved = resolveTokenUsage(candidate);
    if (
      resolved.prompt_tokens > 0 ||
      resolved.completion_tokens > 0 ||
      resolved.total_tokens > 0
    ) {
      return resolved;
    }
  }

  return resolveTokenUsage(usageCandidates.find(Boolean));
};

const toObjectIdOrNull = (value) => {
  if (!value) return null;

  if (value instanceof mongoose.Types.ObjectId) {
    return value;
  }

  const rawValue =
    typeof value === 'object' && value !== null && value._id
      ? value._id
      : value;

  const stringValue = String(rawValue || '').trim();
  if (!stringValue || !mongoose.Types.ObjectId.isValid(stringValue)) {
    return null;
  }

  return new mongoose.Types.ObjectId(stringValue);
};

const normalizeFeature = (feature) => {
  const normalized = String(feature || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');

  return normalized || 'unknown';
};

const inferFeatureFromPath = (path) => {
  const safePath = String(path || '').toLowerCase();
  if (!safePath) return 'unknown';

  if (safePath.includes('generate-questions')) return 'question_generation';
  if (safePath.includes('generate-answer-key')) return 'answer_key_generation';
  if (safePath.includes('import-questions')) return 'question_import';
  if (safePath.includes('evaluate')) return 'evaluation';
  if (safePath.includes('proctoring')) return 'ai_proctoring';
  return 'unknown';
};

const startOfTodayInKolkata = () => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const value = (type) => parts.find((part) => part.type === type)?.value;
  return new Date(`${value('year')}-${value('month')}-${value('day')}T00:00:00+05:30`);
};

const recordEstimatedLedgerAlerts = async ({
  record,
  resolvedTenantId,
  resolvedUserId,
  costContext,
  generatedImageCount,
  resolvedRequestStatus,
}) => {
  if (!resolvedTenantId) return;
  const thresholds = costContext?.settings?.alertThresholds || {};
  const dayStart = startOfTodayInKolkata();
  const pricedMatch = {
    tenant_id: resolvedTenantId,
    created_at: { $gte: dayStart },
    pricing_source: { $ne: 'PRICING_UNAVAILABLE' },
    pricing_status: { $ne: 'unpriced' },
  };
  const { default: AIUsageAnomaly } = await import('../models/AIUsageAnomaly.js');
  const openOnce = async (kind, message, extra = {}) => {
    const existing = await AIUsageAnomaly.findOne({
      tenantId: resolvedTenantId,
      kind,
      created_at: { $gte: dayStart },
      ...(extra.userId ? { userId: extra.userId } : {}),
    }).select('_id').lean();
    if (existing) return;
    await AIUsageAnomaly.create({
      usageId: record?._id || null,
      tenantId: resolvedTenantId,
      userId: extra.userId || resolvedUserId || null,
      kind,
      message,
      severity: 'warning',
    });
  };
  const [tenantSpend] = await AITokenUsage.aggregate([
    { $match: pricedMatch },
    { $group: { _id: null, cost: { $sum: { $ifNull: ['$estimated_cost_usd_scaled', 0] } } } },
  ]);
  const tenantLimit = Number(thresholds.dailyTenantSpendUsd || 0);
  if (tenantLimit > 0 && Number(tenantSpend?.cost || 0) >= Math.round(tenantLimit * 1e8)) {
    await openOnce(
      'estimated_tenant_daily_spend',
      `Estimated tenant daily AI spend reached $${tenantLimit}. This alert uses the Xamigo ledger, not a provider invoice.`
    );
  }
  if (resolvedUserId) {
    const [userSpend] = await AITokenUsage.aggregate([
      { $match: { ...pricedMatch, user_id: resolvedUserId } },
      { $group: { _id: null, cost: { $sum: { $ifNull: ['$estimated_cost_usd_scaled', 0] } } } },
    ]);
    const userLimit = Number(thresholds.dailyUserSpendUsd || 0);
    if (userLimit > 0 && Number(userSpend?.cost || 0) >= Math.round(userLimit * 1e8)) {
      await openOnce(
        'estimated_user_daily_spend',
        `Estimated user daily AI spend reached $${userLimit}. This alert uses the Xamigo ledger, not a provider invoice.`,
        { userId: resolvedUserId }
      );
    }
  }
  const imageLimit = Number(thresholds.imageRequestsPerDay || 0);
  if (generatedImageCount > 0 && imageLimit > 0) {
    const imageRequests = await AITokenUsage.countDocuments({
      tenant_id: resolvedTenantId,
      created_at: { $gte: dayStart },
      has_image: true,
    });
    if (imageRequests >= imageLimit) {
      await openOnce(
        'estimated_image_volume',
        `Estimated image-generation volume reached ${imageRequests} requests today. This alert uses the Xamigo ledger, not a provider invoice.`
      );
    }
  }
  if (resolvedRequestStatus && resolvedRequestStatus !== 'SUCCESS') {
    const failures = await AITokenUsage.countDocuments({
      tenant_id: resolvedTenantId,
      created_at: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
      request_status: { $in: ['FAILED', 'TIMEOUT', 'RATE_LIMITED'] },
    });
    if (failures >= 5) {
      await openOnce(
        'failure_surge',
        `Estimated AI failure surge: ${failures} failed, timed-out, or rate-limited requests in the last hour. This alert uses the Xamigo ledger, not a provider invoice.`
      );
    }
  }
};

export const trackAITokenUsage = async ({
  usage,
  feature,
  featureType,
  tenantId,
  userId,
  model,
  provider = '',
  operation = '',
  usageCount = 1,
  questionCount = 0,
  generationRunId = null,
  requestStatus = 'SUCCESS',
  errorMessage = '',
  ledger = {},
}) => {
  try {
    const resolvedUsage = resolveTokenUsage(usage);
    const promptTokens = resolvedUsage.prompt_tokens;
    const completionTokens = resolvedUsage.completion_tokens;
    const totalTokens = resolvedUsage.total_tokens;
    const imageCount = asNonNegativeInteger(usage?.imageCount ?? 0);

    const context = getRequestContext();
    const requestUser = context?.req?.user || {};
    const contextTenantCandidate = resolveTenantCandidateFromRequest(
      context?.req,
      requestUser
    );
    const resolvedTenantId = toObjectIdOrNull(tenantId ?? contextTenantCandidate);
    const resolvedUserId = toObjectIdOrNull(userId ?? requestUser._id);
    const resolvedFeature = normalizeFeature(
      featureType || feature || inferFeatureFromPath(context?.req?.path)
    );
    const resolvedModel = normalizeModelName(model) || 'unknown';
    const resolvedUsageCount = asPositiveInteger(usageCount, 1);
    const resolvedQuestionCount = asNonNegativeInteger(questionCount);
    const resolvedGenerationRunId = toObjectIdOrNull(generationRunId);
    const resolvedRequestStatus = normalizeRequestStatus(requestStatus);
    const resolvedErrorMessage = normalizeErrorMessage(errorMessage);
    const { getAiCostContext } = await import('./aiCost/aiCostContext.js');
    const { calculateRequestCost, classifyAiOperation, mergeQuestionAllocation, selectRateCard } = await import('./aiCost/pricingEngine.js');
    const { priceProviderAttempts } = await import('./aiCost/attemptAccounting.js');
    const { toSafeNumber } = await import('../utils/money.js');
    const costContext = await getAiCostContext();
    const fxRate = Number(costContext.settings?.usdToInrRate) || 97;
    const classified = classifyAiOperation(ledger.canonicalOperation || operation || resolvedFeature, {
      feature: resolvedFeature,
      module: ledger.module,
      imageInputCount: ledger.imageInputCount,
      generatedImageCount: ledger.generatedImageCount ?? imageCount,
      hasImage: ledger.hasImage,
      requestType: ledger.requestType,
    });
    const generatedImageCount = classified.imageGeneration ? asNonNegativeInteger(ledger.generatedImageCount ?? imageCount) : 0;
    const imageInputCount = classified.imageInput && ledger.imageInputCount != null
      ? asNonNegativeInteger(ledger.imageInputCount)
      : 0;
    const rateCard = selectRateCard(costContext.cards, { provider, model: resolvedModel, at: new Date() });
    const singlePriced = calculateRequestCost({
      inputTokens: promptTokens,
      cachedInputTokens: resolvedUsage.cached_input_tokens,
      outputTokens: completionTokens,
      reasoningTokens: resolvedUsage.reasoning_tokens,
      imageInputCount,
      generatedImageCount,
      rateCard,
      fxRate,
      questionCount: resolvedQuestionCount,
    });
    const attemptPriced = Array.isArray(ledger.attempts) && ledger.attempts.length
      ? priceProviderAttempts({
        attempts: ledger.attempts,
        cards: costContext.cards,
        provider,
        fallbackModel: resolvedModel,
        fxRate,
        questionCount: resolvedQuestionCount,
      })
      : null;
    const priced = attemptPriced ? {
      ...singlePriced,
      pricingSource: attemptPriced.pricingSource,
      estimatedCostUsdScaled: attemptPriced.estimatedCostUsdScaled,
      estimatedCostInrScaled: attemptPriced.estimatedCostInrScaled,
      allocatedCostUsdScaled: attemptPriced.allocatedCostUsdScaled,
      allocatedCostInrScaled: attemptPriced.estimatedCostInrScaled == null || !resolvedQuestionCount
        ? null
        : attemptPriced.estimatedCostInrScaled / BigInt(resolvedQuestionCount),
      allocationMethod: attemptPriced.allocationMethod,
      fxRateUsed: fxRate,
      uncachedInputTokens: Math.max((attemptPriced.totals?.input || 0) - (attemptPriced.totals?.cached || 0), 0),
    } : singlePriced;
    const usageForRow = attemptPriced?.totals || {
      input: promptTokens,
      cached: resolvedUsage.cached_input_tokens,
      output: completionTokens,
      reasoning: resolvedUsage.reasoning_tokens,
    };
    const pricedUnavailable = priced.pricingSource === 'PRICING_UNAVAILABLE';
    const pricingStatus = pricedUnavailable ? 'unpriced' : (priced.pricingSource === 'no_usage' ? 'no_usage' : 'calculated');
    const resolvedCostUsd = pricingStatus === 'calculated' || pricingStatus === 'no_usage'
      ? Number(priced.estimatedCostUsdScaled) / 100_000_000
      : null;
    const providerReconciliationStatus = String(process.env.OPENAI_ADMIN_KEY || '').trim() ? 'pending' : 'not_configured';
    const rateCardSnapshot = rateCard ? {
      provider: rateCard.provider,
      model: rateCard.model,
      effectiveFrom: rateCard.effectiveFrom || null,
      inputUsdPerMillionTokens: rateCard.inputUsdPerMillionTokens ?? null,
      cachedInputUsdPerMillionTokens: rateCard.cachedInputUsdPerMillionTokens ?? null,
      outputUsdPerMillionTokens: rateCard.outputUsdPerMillionTokens ?? null,
      reasoningUsdPerMillionTokens: rateCard.reasoningUsdPerMillionTokens ?? null,
      imageGenerationUsdPerImage: rateCard.imageGenerationUsdPerImage ?? null,
      embeddingUsdPerMillionTokens: rateCard.embeddingUsdPerMillionTokens ?? null,
      fxRate,
    } : null;
    const snapshotUser = requestUser || {};
    let resolvedUserName = String(ledger.userName || snapshotUser.name || '').slice(0, 200);
    let resolvedUserEmail = String(ledger.userEmail || snapshotUser.email || '').slice(0, 200);
    let resolvedUserRole = String(ledger.userRole || snapshotUser.role || '').slice(0, 80);
    let resolvedTenantName = String(ledger.tenantName || '').slice(0, 200);
    let resolvedTenantSlug = String(ledger.tenantSlug || '').slice(0, 80);
    try {
      if (resolvedUserId && !resolvedUserName) {
        const user = await mongoose.connection.collection('users').findOne(
          { _id: resolvedUserId },
          { projection: { name: 1, email: 1, role: 1 } }
        );
        resolvedUserName = String(user?.name || '').slice(0, 200);
        resolvedUserEmail = resolvedUserEmail || String(user?.email || '').slice(0, 200);
        resolvedUserRole = resolvedUserRole || String(user?.role || '').slice(0, 80);
      }
      if (resolvedTenantId && !resolvedTenantName) {
        const tenant = await mongoose.connection.collection('tenants').findOne(
          { _id: resolvedTenantId },
          { projection: { name: 1, code: 1 } }
        );
        resolvedTenantName = String(tenant?.name || '').slice(0, 200);
        resolvedTenantSlug = resolvedTenantSlug || String(tenant?.code || '').slice(0, 80);
      }
    } catch (lookupError) {
      console.error('[ai-token-usage] consumer lookup failed:', lookupError?.message || lookupError);
    }
    const storedQuestionIds = Array.isArray(ledger.questionIds) ? ledger.questionIds.map(toObjectIdOrNull).filter(Boolean) : [];
    const allocation = mergeQuestionAllocation({
      parentUsdScaled: pricedUnavailable ? null : priced.estimatedCostUsdScaled,
      parentInrScaled: pricedUnavailable ? null : priced.estimatedCostInrScaled,
      questionIds: storedQuestionIds,
    });

    const record = await AITokenUsage.create({
      tenant_id: resolvedTenantId,
      prompt_tokens: usageForRow.input,
      completion_tokens: usageForRow.output,
      total_tokens: usageForRow.input + usageForRow.output,
      tokens_used: usageForRow.input + usageForRow.output,
      input_tokens: usageForRow.input,
      output_tokens: usageForRow.output,
      cached_input_tokens: usageForRow.cached,
      uncached_input_tokens: priced.uncachedInputTokens,
      reasoning_tokens: usageForRow.reasoning,
      usage_count: resolvedUsageCount,
      question_count: resolvedQuestionCount,
      generation_run_id: resolvedGenerationRunId,
      feature: resolvedFeature,
      feature_type: resolvedFeature,
      module: classified.module,
      request_type: classified.requestType,
      modality: classified.modality,
      has_image: classified.hasImage,
      image_input_count: imageInputCount,
      generated_image_count: generatedImageCount,
      user_id: resolvedUserId,
      user_name: resolvedUserName,
      user_email: resolvedUserEmail,
      user_role: resolvedUserRole,
      tenant_name: resolvedTenantName,
      tenant_slug: resolvedTenantSlug,
      model: resolvedModel,
      model_snapshot: String(ledger.modelSnapshot || resolvedModel),
      original_model: String(ledger.originalModel || resolvedModel),
      final_model: resolvedModel,
      provider: String(provider || '').trim().toLowerCase(),
      operation: String(operation || feature || '').trim(),
      cost_usd: Number.isFinite(resolvedCostUsd) ? resolvedCostUsd : null,
      estimated_cost_usd_scaled: pricingStatus === 'unpriced' ? null : toSafeNumber(priced.estimatedCostUsdScaled),
      estimated_cost_inr_scaled: pricingStatus === 'unpriced' ? null : toSafeNumber(priced.estimatedCostInrScaled),
      fx_rate_used: priced.fxRateUsed,
      cost_components: priced.components || {},
      allocation_method: allocation.questionIds.length ? (allocation.allocationMethod || priced.allocationMethod || '') : '',
      allocated_cost_usd_scaled: allocation.allocatedUsdScaled == null ? null : toSafeNumber(allocation.allocatedUsdScaled),
      allocated_cost_inr_scaled: allocation.allocatedInrScaled == null ? null : toSafeNumber(allocation.allocatedInrScaled),
      pricing_source: priced.pricingSource,
      pricing_status: pricingStatus,
      lifecycle_role: classified.lifecycleRole || 'other',
      attempts: attemptPriced?.attempts || [],
      rate_card_model: priced.rateCardModel || rateCard?.model || '',
      rate_card_id: rateCard?._id || null,
      rate_card_effective_from: rateCard?.effectiveFrom ? new Date(rateCard.effectiveFrom) : null,
      rate_card_snapshot: rateCardSnapshot,
      reconciliation_status: providerReconciliationStatus,
      request_status: resolvedRequestStatus,
      error_message: resolvedErrorMessage,
      error_code: String(ledger.errorCode || '').slice(0, 80),
      error_type: String(ledger.errorType || '').slice(0, 80),
      http_status: Number.isFinite(Number(ledger.httpStatus)) ? Number(ledger.httpStatus) : null,
      latency_ms: asNonNegativeInteger(ledger.latencyMs),
      retry_count: asNonNegativeInteger(ledger.retryCount),
      timeout: resolvedRequestStatus === 'TIMEOUT',
      correlation_id: String(ledger.correlationId || context?.req?.id || context?.req?.headers?.['x-request-id'] || '').slice(0, 120),
      provider_request_id: String(ledger.providerRequestId || '').slice(0, 120),
      provider_response_id: String(ledger.providerResponseId || '').slice(0, 120),
      environment: String(process.env.NODE_ENV || ''),
      reasoning_effort: String(ledger.reasoningEffort || '').slice(0, 40),
      service_tier: String(ledger.serviceTier || '').slice(0, 40),
      exam_id: toObjectIdOrNull(ledger.examId),
      exam_name: String(ledger.examName || '').slice(0, 200),
      question_id: toObjectIdOrNull(ledger.questionId),
      question_ids: storedQuestionIds,
      image_metadata: ledger.imageMetadata && typeof ledger.imageMetadata === 'object' ? ledger.imageMetadata : {},
      question_type: String(ledger.questionType || '').slice(0, 80),
      subject_name: String(ledger.subjectName || '').slice(0, 200),
      difficulty: String(ledger.difficulty || '').slice(0, 40),
      attempt_id: toObjectIdOrNull(ledger.attemptId),
      batch_id: String(ledger.batchId || ledger.generationRunId || '').slice(0, 80),
      batch_request: Boolean(ledger.batchRequest),
      prompt_character_count: asNonNegativeInteger(ledger.promptCharacterCount),
      response_character_count: asNonNegativeInteger(ledger.responseCharacterCount),
      prompt_hash: String(ledger.promptHash || '').slice(0, 80),
      provider_usage: ledger.providerUsage && typeof ledger.providerUsage === 'object' ? ledger.providerUsage : {
        input_tokens: promptTokens,
        cached_input_tokens: resolvedUsage.cached_input_tokens,
        output_tokens: completionTokens,
        reasoning_tokens: resolvedUsage.reasoning_tokens,
      },
      request_started_at: ledger.requestStartedAt ? new Date(ledger.requestStartedAt) : null,
      completed_at: new Date(),
    });

    if (context && record?._id) {
      context.aiUsageEventIds = context.aiUsageEventIds || [];
      context.aiUsageEventIds.push(String(record._id));
    }

    if (resolvedRequestStatus === 'SUCCESS' && resolvedTenantId) {
      evaluateAiUsageAlertRules(resolvedTenantId).catch((ruleError) => {
        console.error(
          '[ai-token-usage] failed to evaluate AI usage alert rules:',
          ruleError?.message || ruleError
        );
      });
    }

    const requestCostLimit = Number(costContext.settings?.alertThresholds?.requestCostUsd || 0);
    const tokenLimit = Number(costContext.settings?.alertThresholds?.tokensPerRequest || 0);
    const retryCount = asNonNegativeInteger(ledger.retryCount);
    const estimatedCostAlert = !pricedUnavailable && requestCostLimit > 0 && resolvedCostUsd > requestCostLimit;
    const tokenAlert = tokenLimit > 0 && totalTokens > tokenLimit;
    const retryAlert = retryCount >= 3;
    if (estimatedCostAlert || tokenAlert || retryAlert) {
      const kind = estimatedCostAlert
        ? (generatedImageCount > 0 ? 'estimated_image_cost' : 'estimated_request_cost')
        : (tokenAlert ? 'token_volume' : 'retry_surge');
      const { default: AIUsageAnomaly } = await import('../models/AIUsageAnomaly.js');
      AIUsageAnomaly.create({
        usageId: record._id,
        tenantId: resolvedTenantId,
        userId: resolvedUserId,
        kind,
        message: `Estimated AI cost alert (${kind}). Estimated request cost ${Number.isFinite(resolvedCostUsd) ? `$${resolvedCostUsd.toFixed(6)}` : 'unavailable'}, ${totalTokens} tokens, retries ${retryCount}. This uses the Xamigo ledger, not a provider invoice.`,
        severity: 'warning',
      }).catch(() => {});
    }

    recordEstimatedLedgerAlerts({
      record,
      resolvedTenantId,
      resolvedUserId,
      costContext,
      generatedImageCount,
      resolvedRequestStatus,
    }).catch((alertError) => {
      console.error('[ai-token-usage] estimated ledger alert failed:', alertError?.message || alertError);
    });

    if (process.env.NODE_ENV === 'development') {
      const failureSuffix = resolvedRequestStatus === 'FAILED' && resolvedErrorMessage
        ? ` error="${resolvedErrorMessage}"`
        : '';
      console.info(
        `[ai-token-usage] saved feature="${resolvedFeature}" provider="${provider || 'unknown'}" tenant="${
          resolvedTenantId || 'null'
        }" total_tokens=${totalTokens} images=${imageCount} usage_count=${resolvedUsageCount} question_count=${resolvedQuestionCount} status=${resolvedRequestStatus}${failureSuffix}`
      );
    }

    return record;
  } catch (error) {
    // Token usage logging must never break primary AI workflows.
    console.warn('[ai-token-usage] failed to persist usage:', error?.message || error);
    return null;
  }
};

export const trackAIUsageEvent = async ({
  feature,
  featureType,
  tenantId,
  userId,
  model = 'unknown',
  usageCount = 1,
  questionCount = 0,
  requestStatus = 'SUCCESS',
  errorMessage = '',
  usage = null,
}) =>
  trackAITokenUsage({
    usage,
    feature,
    featureType,
    tenantId,
    userId,
    model,
    usageCount,
    questionCount,
    requestStatus,
    errorMessage,
  });

export const createTrackedChatCompletion = async ({
  client,
  request,
  feature,
  tenantId,
  userId,
  questionCount = 0,
}) => {
  if (!client?.chat?.completions?.create) {
    throw new Error('OpenAI client is not initialized');
  }

  const requestedModel = normalizeModelName(request?.model) || 'unknown';
  let completion;

  try {
    completion = await client.chat.completions.create(request);
  } catch (error) {
    await trackAITokenUsage({
      usage: null,
      feature,
      tenantId,
      userId,
      model: requestedModel,
      usageCount: 1,
      questionCount: 0,
      requestStatus: 'FAILED',
      errorMessage: error?.message || 'AI chat completion failed',
    });
    throw error;
  }

  const resolvedModel = normalizeModelName(completion?.model || requestedModel) || 'unknown';
  const resolvedUsage = extractUsageFromCompletion(completion);

  await trackAITokenUsage({
    usage: resolvedUsage,
    feature,
    tenantId,
    userId,
    model: resolvedModel,
    usageCount: 1,
    questionCount,
    requestStatus: 'SUCCESS',
  });

  return completion;
};

// Source-Grounded AI Question Generation — mirrors createTrackedChatCompletion
// above so embedding calls land in the same ai_token_usage collection/
// reporting/quota system rather than opening a third accounting path
// (generation already has its own path via createTrackedChatCompletion,
// grading has its own via aiGradingUsageService.js — this feature must not
// add a fourth).
export const createTrackedEmbedding = async ({
  client,
  request,
  model,
  input,
  feature = 'source_grounded_context_embedding',
  tenantId,
  userId,
}) => {
  if (!client?.embeddings?.create) {
    throw new Error('OpenAI client is not initialized');
  }

  const resolvedRequest = request || { model, input };
  const requestedModel = normalizeModelName(resolvedRequest?.model) || 'unknown';
  if (requestedModel.includes('gpt-') && !requestedModel.includes('embedding')) {
    throw new Error(`Invalid embedding model "${requestedModel}". Configure an embeddings model for EMBEDDING operations.`);
  }

  let response;

  try {
    response = await client.embeddings.create(resolvedRequest);
  } catch (error) {
    await trackAITokenUsage({
      usage: null,
      feature,
      tenantId,
      userId,
      model: requestedModel,
      usageCount: Array.isArray(resolvedRequest?.input) ? resolvedRequest.input.length : 1,
      questionCount: 0,
      requestStatus: 'FAILED',
      errorMessage: error?.message || 'AI embedding request failed',
    });
    throw error;
  }

  const resolvedModel = normalizeModelName(response?.model || requestedModel) || 'unknown';
  const resolvedUsage = {
    prompt_tokens: response?.usage?.prompt_tokens || 0,
    completion_tokens: 0,
    total_tokens: response?.usage?.total_tokens || response?.usage?.prompt_tokens || 0,
  };

  await trackAITokenUsage({
    usage: resolvedUsage,
    feature,
    tenantId,
    userId,
    model: resolvedModel,
    usageCount: Array.isArray(resolvedRequest?.input) ? resolvedRequest.input.length : 1,
    questionCount: 0,
    requestStatus: 'SUCCESS',
  });

  return response;
};

export const createTrackedImageGeneration = async ({
  client,
  request,
  feature = 'question_image_generation',
  tenantId,
  userId,
  usageCount,
}) => {
  if (!client?.images?.generate) {
    throw new Error('OpenAI image client is not initialized');
  }

  const requestedModel = normalizeModelName(request?.model) || 'gpt-image-1';
  const requestedCount = asPositiveInteger(usageCount ?? request?.n ?? 1, 1);

  try {
    const response = await client.images.generate(request);
    const resolvedModel = normalizeModelName(response?.model || requestedModel) || 'unknown';
    const resolvedUsage = resolveTokenUsage(
      response?.usage ?? response?.token_usage ?? response?.usage_metadata
    );
    const generatedCount = Array.isArray(response?.data) && response.data.length > 0
      ? response.data.length
      : requestedCount;

    await trackAITokenUsage({
      usage: resolvedUsage,
      feature,
      tenantId,
      userId,
      model: resolvedModel,
      usageCount: generatedCount,
      requestStatus: 'SUCCESS',
    });

    return response;
  } catch (error) {
    await trackAITokenUsage({
      usage: null,
      feature,
      tenantId,
      userId,
      model: requestedModel,
      usageCount: requestedCount,
      requestStatus: 'FAILED',
      errorMessage: error?.message || 'AI image generation failed',
    });
    throw error;
  }
};

// Creator question allowance = authoritative per-run charges
// (AIGenerationRun.quotaChargedCount, committed once from acceptedCount) PLUS a
// legacy compatibility term: usage rows NOT linked to a run
// (generation_run_id null/missing), which are pre-cutover records. Run-linked
// rows are excluded here so they are never double counted against the
// authoritative term.
export const getAIQuestionCountForTenantByWindow = async (tenantId, start, end) => {
  try {
    const resolvedTenantId = toObjectIdOrNull(tenantId);
    if (!resolvedTenantId) return 0;
    if (!(start instanceof Date) || Number.isNaN(start.getTime())) return 0;
    if (!(end instanceof Date) || Number.isNaN(end.getTime())) return 0;

    const { getAuthoritativeChargedQuestionCount } = await import('./questionQuotaLedgerService.js');
    const authoritative = await getAuthoritativeChargedQuestionCount(resolvedTenantId, start, end);

    const aggregation = await AITokenUsage.aggregate([
      {
        $match: {
          tenant_id: resolvedTenantId,
          feature: 'question_generation',
          request_status: 'SUCCESS',
          created_at: { $gte: start, $lt: end },
          // Exclude rows belonging to a durable run — those are accounted for
          // authoritatively above.
          $or: [{ generation_run_id: null }, { generation_run_id: { $exists: false } }],
        },
      },
      {
        $group: {
          _id: null,
          totalQuestions: {
            $sum: {
              $switch: {
                branches: [
                  {
                    case: { $gt: [{ $ifNull: ['$question_count', 0] }, 0] },
                    then: { $ifNull: ['$question_count', 0] },
                  },
                  {
                    // Backward compatibility for legacy records created before `question_count`.
                    case: {
                      $and: [
                        { $eq: [{ $type: '$question_count' }, 'missing'] },
                        {
                          $regexMatch: {
                            input: { $ifNull: ['$model', ''] },
                            regex: LEGACY_QUESTION_COUNT_MODEL_REGEX,
                          },
                        },
                      ],
                    },
                    then: { $ifNull: ['$usage_count', 0] },
                  },
                ],
                default: 0,
              },
            },
          },
        },
      },
    ]);

    const legacyDerived = asNonNegativeInteger(aggregation?.[0]?.totalQuestions);
    return asNonNegativeInteger(authoritative + legacyDerived);
  } catch (error) {
    console.warn(
      '[ai-token-usage] failed to read tenant monthly AI question usage:',
      error?.message || error
    );
    return 0;
  }
};

const normalizeFeatureList = (features = []) => {
  if (!Array.isArray(features)) return [];
  return features
    .map((feature) => normalizeFeature(feature))
    .filter(Boolean);
};

const aggregateUsageCountForTenantByWindow = async ({
  tenantId,
  start,
  end,
  features = [],
  requestStatus = 'SUCCESS',
  field = 'usage_count',
}) => {
  const resolvedTenantId = toObjectIdOrNull(tenantId);
  if (!resolvedTenantId) return 0;
  if (!(start instanceof Date) || Number.isNaN(start.getTime())) return 0;
  if (!(end instanceof Date) || Number.isNaN(end.getTime())) return 0;

  const normalizedFeatures = normalizeFeatureList(features);
  if (!normalizedFeatures.length) return 0;

  const normalizedField = String(field || 'usage_count').trim();
  const safeField =
    ['usage_count', 'question_count', 'tokens_used', 'total_tokens', 'events'].includes(
      normalizedField
    )
      ? normalizedField
      : 'usage_count';
  const safeStatus = normalizeRequestStatus(requestStatus);

  const totalUsageExpression =
    safeField === 'events'
      ? 1
      : {
          $ifNull: [`$${safeField}`, 0],
        };

  const aggregation = await AITokenUsage.aggregate([
    {
      $match: {
        tenant_id: resolvedTenantId,
        feature: { $in: normalizedFeatures },
        request_status: safeStatus,
        created_at: { $gte: start, $lt: end },
      },
    },
    {
      $group: {
        _id: null,
        totalUsage: {
          $sum: totalUsageExpression,
        },
      },
    },
  ]);

  return asNonNegativeInteger(aggregation?.[0]?.totalUsage);
};

export const getAIUsageCountForTenantByWindow = async (
  tenantId,
  start,
  end,
  {
    features = [],
    fallbackFeatures = [],
    requestStatus = 'SUCCESS',
    field = 'usage_count',
  } = {}
) => {
  try {
    const usage = await aggregateUsageCountForTenantByWindow({
      tenantId,
      start,
      end,
      features,
      requestStatus,
      field,
    });

    if (usage > 0 || !Array.isArray(fallbackFeatures) || fallbackFeatures.length === 0) {
      return usage;
    }

    return aggregateUsageCountForTenantByWindow({
      tenantId,
      start,
      end,
      features: fallbackFeatures,
      requestStatus,
      field,
    });
  } catch (error) {
    console.warn(
      '[ai-token-usage] failed to read tenant usage count:',
      error?.message || error
    );
    return 0;
  }
};

export const associatePersistedQuestionsWithUsage = async ({
  questionIds = [],
  generationRunId = null,
  usageEventIds = [],
  examId = null,
  questionType = '',
  difficulty = '',
} = {}) => {
  try {
    const ids = questionIds.map(toObjectIdOrNull).filter(Boolean);
    if (!ids.length) return { linked: 0 };
    const context = getRequestContext();
    const eventIds = [
      ...(context?.aiUsageEventIds || []),
      ...(Array.isArray(usageEventIds) ? usageEventIds : []),
    ].map(toObjectIdOrNull).filter(Boolean);
    const runId = toObjectIdOrNull(generationRunId);
    const clauses = [];
    if (eventIds.length) clauses.push({ _id: { $in: eventIds } });
    if (runId) clauses.push({ generation_run_id: runId });
    if (!clauses.length) return { linked: 0 };
    const rows = await AITokenUsage.find({ $or: clauses });
    const { mergeQuestionAllocation } = await import('./aiCost/pricingEngine.js');
    for (const row of rows) {
      const unavailable = row.pricing_source === 'PRICING_UNAVAILABLE' || row.estimated_cost_usd_scaled == null;
      const allocation = mergeQuestionAllocation({
        parentUsdScaled: unavailable ? null : row.estimated_cost_usd_scaled,
        parentInrScaled: unavailable ? null : row.estimated_cost_inr_scaled,
        existingIds: row.question_ids || [],
        questionIds: ids,
      });
      row.question_ids = allocation.questionIds.map(toObjectIdOrNull).filter(Boolean);
      if (row.question_ids.length === 1) row.question_id = row.question_ids[0];
      row.allocation_method = allocation.allocationMethod;
      row.allocated_cost_usd_scaled = allocation.allocatedUsdScaled == null ? null : Number(allocation.allocatedUsdScaled);
      row.allocated_cost_inr_scaled = allocation.allocatedInrScaled == null ? null : Number(allocation.allocatedInrScaled);
      if (!row.exam_id && examId) row.exam_id = toObjectIdOrNull(examId);
      if (!row.question_type && questionType) row.question_type = String(questionType).slice(0, 80);
      if (!row.difficulty && difficulty) row.difficulty = String(difficulty).slice(0, 40);
      await row.save();
    }
    return { linked: rows.length };
  } catch (error) {
    console.error('[ai-token-usage] failed to associate questions with usage:', error?.message || error);
    return { linked: 0 };
  }
};

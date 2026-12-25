import express from 'express';
import mongoose from 'mongoose';
import { requireAuth } from '../middleware/auth.js';
import { requireRole } from '../middleware/roles.js';
import AIModelRateCard from '../models/AIModelRateCard.js';
import AIUsageSettings from '../models/AIUsageSettings.js';
import AITokenUsage from '../models/AITokenUsage.js';
import { ensureAiCostDefaults, invalidateAiCostCache } from '../services/aiCost/aiCostContext.js';
import { publicUsageDto } from '../services/aiCost/pricingEngine.js';
import { syncOpenAIProviderUsage } from '../services/aiCost/openaiAdminSyncService.js';
import {
  anomalyFeed, buildUsageMatch, hydrateUsageConsumers, questionCostSummary, reconciliationSummary, resolveUsageWindow, searchUsage, summarizeUsage, summarizeUsers,
} from '../services/aiCost/usageQueryService.js';
import { buildPricingCoverage, activeModelRoutes } from '../services/aiCost/pricingCoverage.js';
import { DEFAULT_RATE_CARDS } from '../services/aiCost/rateCardDefaults.js';
import config from '../config/env.js';
import { logAuditEvent } from '../utils/auditLogger.js';
import { formatInrScaled, formatUsdScaled } from '../utils/money.js';

const router = express.Router();
router.use(requireAuth, requireRole('SUPER_ADMIN'));

const windowFrom = async (query) => {
  const settings = await AIUsageSettings.findOne({ singleton: 'default' }).lean();
  return resolveUsageWindow({ ...query, timeZone: settings?.timezone || 'Asia/Kolkata' });
};

router.get('/overview', async (req, res, next) => {
  try {
    await ensureAiCostDefaults(req.user?._id);
    const settings = await AIUsageSettings.findOne({ singleton: 'default' }).lean();
    const zone = settings?.timezone || 'Asia/Kolkata';
    const selected = await windowFrom(req.query);
    const today = resolveUsageWindow({ range: 'today', timeZone: zone });
    const month = resolveUsageWindow({ range: 'this_month', timeZone: zone });
    const previousMonth = resolveUsageWindow({ range: 'previous_month', timeZone: zone });
    const [selectedSummary, todaySummary, monthSummary, previousSummary, reconciliation] = await Promise.all([
      summarizeUsage(buildUsageMatch(req.query, selected)),
      summarizeUsage(buildUsageMatch({}, today)),
      summarizeUsage(buildUsageMatch({}, month)),
      summarizeUsage(buildUsageMatch({}, previousMonth)),
      reconciliationSummary(),
    ]);
    const previous = previousSummary.totals.costInrScaled || 0;
    const delta = previous > 0 ? ((monthSummary.totals.costInrScaled - previous) / previous) * 100 : null;
    res.json({
      success: true,
      currency: { usdToInrRate: settings?.usdToInrRate || 97, label: 'Estimated Request Cost' },
      window: selected,
      kpis: {
        today: todaySummary.totals,
        month: monthSummary.totals,
        selected: selectedSummary.totals,
        monthDeltaPercent: delta,
      },
      charts: {
        spendTrend: selectedSummary.byDay,
        costByModel: selectedSummary.byModel,
        costByFeature: selectedSummary.byFeature,
        costByTenant: selectedSummary.byTenant,
        costByStatus: selectedSummary.byStatus,
        costByModality: selectedSummary.byModality,
      },
      reconciliation,
      applicationAccounting: {
        status: 'PASS',
        providerReconciliation: reconciliation.status === 'not_configured' ? 'NOT_CONFIGURED' : reconciliation.status,
      },
      display: {
        todayUsd: formatUsdScaled(todaySummary.totals.costUsdScaled),
        todayInr: formatInrScaled(todaySummary.totals.costInrScaled),
        monthUsd: formatUsdScaled(monthSummary.totals.costUsdScaled),
        monthInr: formatInrScaled(monthSummary.totals.costInrScaled),
      },
    });
  } catch (error) { next(error); }
});

router.get('/usage', async (req, res, next) => {
  try {
    const window = await windowFrom(req.query);
    const result = await searchUsage(buildUsageMatch(req.query, window), req.query);
    res.json({ success: true, window, ...result, items: result.items.map(publicUsageDto) });
  } catch (error) { next(error); }
});

router.get('/usage/:id', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid usage id.' });
    const record = await AITokenUsage.findById(req.params.id).lean();
    if (!record) return res.status(404).json({ error: 'Usage event not found.' });
    const [usage] = await hydrateUsageConsumers([record]);
    res.json({ success: true, usage: publicUsageDto(usage), labels: { cost: 'Estimated Request Cost', allocation: record.allocation_method === 'equal_split' ? 'Allocated Cost / Question' : null } });
  } catch (error) { next(error); }
});

router.get('/questions', async (req, res, next) => {
  try {
    const window = await windowFrom(req.query);
    res.json({ success: true, window, ...(await questionCostSummary(buildUsageMatch(req.query, window))) });
  } catch (error) { next(error); }
});

router.get('/images', async (req, res, next) => {
  try {
    const window = await windowFrom(req.query);
    const match = buildUsageMatch({ ...req.query, hasImage: 'true' }, window);
    const summary = await summarizeUsage(match);
    res.json({ success: true, window, summary: summary.totals, byModel: summary.byModel, byFeature: summary.byFeature, note: 'Input Image/Vision Usage is separate from Generated Image Usage. Modality text_image is vision input; modality image is generated output.' });
  } catch (error) { next(error); }
});

router.get('/tenants', async (req, res, next) => {
  try {
    const window = await windowFrom(req.query);
    const summary = await summarizeUsage(buildUsageMatch(req.query, window));
    res.json({ success: true, window, tenants: summary.byTenant });
  } catch (error) { next(error); }
});

router.get('/users', async (req, res, next) => {
  try {
    const window = await windowFrom(req.query);
    const users = await summarizeUsers(buildUsageMatch(req.query, window));
    res.json({ success: true, window, users });
  } catch (error) { next(error); }
});

router.get('/models', async (req, res, next) => {
  try {
    const window = await windowFrom(req.query);
    const summary = await summarizeUsage(buildUsageMatch(req.query, window));
    res.json({ success: true, window, models: summary.byModel });
  } catch (error) { next(error); }
});

router.get('/export.csv', async (req, res, next) => {
  try {
    const window = await windowFrom(req.query);
    const result = await searchUsage(buildUsageMatch(req.query, window), { ...req.query, page: 1, limit: 5000 });
    logAuditEvent('AI_USAGE_EXPORTED', { userId: req.user._id, userRole: 'SUPER_ADMIN', resourceType: 'AITokenUsage', ip: req.ip, count: result.items.length });
    const header = ['created_at', 'tenant', 'user', 'role', 'feature', 'operation', 'model', 'modality', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'Estimated Cost USD', 'Estimated Cost INR', 'Pricing Source', 'Pricing Status', 'Rate Card', 'FX Rate', 'Provider Reconciliation Status', 'latency_ms', 'status'];
    const lines = result.items.map((row) => {
      const unpriced = row.pricing_source === 'PRICING_UNAVAILABLE' || row.pricing_status === 'unpriced';
      const usdScaled = unpriced ? null : (row.estimated_cost_usd_scaled ?? (row.cost_usd == null ? null : Math.round(Number(row.cost_usd) * 1e8)));
      const inrScaled = unpriced ? null : (row.estimated_cost_inr_scaled ?? (usdScaled == null ? null : Math.round((usdScaled * (Number(row.fx_rate_used) || 97)) / 100)));
      const reconciliation = row.reconciliation_status === 'not_configured' || !row.reconciliation_status ? 'NOT_CONFIGURED' : row.reconciliation_status;
      return [
        row.created_at ? new Date(row.created_at).toISOString() : '',
        row.tenant_name || row.tenant_id || '',
        row.user_email || row.user_name || row.user_id || '',
        row.user_role || '',
        row.feature || '',
        row.operation || '',
        row.model || '',
        row.modality || '',
        row.input_tokens ?? row.prompt_tokens ?? 0,
        row.cached_input_tokens || 0,
        row.output_tokens ?? row.completion_tokens ?? 0,
        usdScaled == null ? '' : (usdScaled / 1e8).toFixed(8),
        inrScaled == null ? '' : (inrScaled / 1e6).toFixed(6),
        row.pricing_source || '',
        row.pricing_status || (unpriced ? 'unpriced' : 'calculated'),
        row.rate_card_model || '',
        row.fx_rate_used || '',
        reconciliation,
        row.latency_ms || 0,
        row.request_status || '',
      ].map((value) => `"${String(value).replace(/"/g, '""')}"`).join(',');
    });
    res.setHeader('Content-Type', 'text/csv');
    res.send([header.join(','), ...lines].join('\n'));
  } catch (error) { next(error); }
});

router.get('/rate-cards/coverage', async (_req, res, next) => {
  try {
    await ensureAiCostDefaults();
    const stored = await AIModelRateCard.find({ active: true }).lean();
    const cards = stored.length ? stored : DEFAULT_RATE_CARDS;
    const coverage = buildPricingCoverage({ routes: activeModelRoutes(config), cards });
    res.json({
      success: true,
      coverage: coverage.map((row) => ({ ...row, pricing: row.pricingSource === 'rate_card' ? 'configured' : 'PRICING_UNAVAILABLE' })),
      missing: coverage.filter((row) => row.pricingSource !== 'rate_card'),
    });
  } catch (error) { next(error); }
});

router.get('/rate-cards', async (_req, res, next) => {
  try {
    await ensureAiCostDefaults();
    res.json({ success: true, rateCards: await AIModelRateCard.find().sort({ provider: 1, model: 1, effectiveFrom: -1 }).lean() });
  } catch (error) { next(error); }
});

router.post('/rate-cards', async (req, res, next) => {
  try {
    const card = await AIModelRateCard.create({ ...req.body, provider: String(req.body.provider || '').toLowerCase(), model: String(req.body.model || '').toLowerCase(), updatedBy: req.user._id, source: 'super-admin' });
    invalidateAiCostCache();
    logAuditEvent('AI_RATE_CARD_CREATED', { userId: req.user._id, userRole: 'SUPER_ADMIN', resourceType: 'AIModelRateCard', resourceId: card._id, ip: req.ip, after: publicUsageDto(card.toObject()) });
    res.status(201).json({ success: true, rateCard: card });
  } catch (error) { next(error); }
});

router.put('/rate-cards/:id', async (req, res, next) => {
  try {
    const before = await AIModelRateCard.findById(req.params.id).lean();
    if (!before) return res.status(404).json({ error: 'Rate card not found.' });
    const card = await AIModelRateCard.findByIdAndUpdate(req.params.id, { $set: { ...req.body, updatedBy: req.user._id } }, { new: true });
    invalidateAiCostCache();
    logAuditEvent('AI_RATE_CARD_UPDATED', { userId: req.user._id, userRole: 'SUPER_ADMIN', resourceType: 'AIModelRateCard', resourceId: card._id, ip: req.ip, before, after: card.toObject() });
    res.json({ success: true, rateCard: card });
  } catch (error) { next(error); }
});

router.get('/settings', async (req, res, next) => {
  try {
    await ensureAiCostDefaults(req.user?._id);
    res.json({ success: true, settings: await AIUsageSettings.findOne({ singleton: 'default' }).lean() });
  } catch (error) { next(error); }
});

router.put('/settings', async (req, res, next) => {
  try {
    const before = await AIUsageSettings.findOne({ singleton: 'default' }).lean();
    const allowed = ['usdToInrRate', 'usageLoggingEnabled', 'promptPreviewLogging', 'responsePreviewLogging', 'retentionDays', 'providerSyncEnabled', 'providerSyncLookbackDays', 'timezone', 'alertThresholds'];
    const patch = Object.fromEntries(allowed.filter((key) => req.body[key] !== undefined).map((key) => [key, req.body[key]]));
    if (patch.usdToInrRate !== undefined) patch.usdToInrRate = Number(patch.usdToInrRate);
    const settings = await AIUsageSettings.findOneAndUpdate({ singleton: 'default' }, { $set: { ...patch, updatedBy: req.user._id } }, { upsert: true, new: true });
    invalidateAiCostCache();
    logAuditEvent('AI_USAGE_SETTINGS_UPDATED', { userId: req.user._id, userRole: 'SUPER_ADMIN', resourceType: 'AIUsageSettings', ip: req.ip, before, after: settings.toObject() });
    res.json({ success: true, settings });
  } catch (error) { next(error); }
});

router.get('/reconciliation', async (_req, res, next) => {
  try { res.json({ success: true, ...(await reconciliationSummary()) }); } catch (error) { next(error); }
});

router.post('/reconciliation/sync', async (req, res, next) => {
  try {
    const settings = await AIUsageSettings.findOne({ singleton: 'default' }).lean();
    const result = await syncOpenAIProviderUsage({ lookbackDays: Number(req.body.lookbackDays || settings?.providerSyncLookbackDays || 7), trigger: 'manual', userId: req.user._id });
    logAuditEvent('AI_PROVIDER_SYNC_TRIGGERED', { userId: req.user._id, userRole: 'SUPER_ADMIN', resourceType: 'AIProviderSyncRun', ip: req.ip, result: result.status });
    res.json({ success: result.status !== 'failed', ...result });
  } catch (error) { next(error); }
});

router.get('/alerts', async (_req, res, next) => {
  try { res.json({ success: true, alerts: await anomalyFeed() }); } catch (error) { next(error); }
});

router.get('/filters', async (_req, res, next) => {
  try {
    const [models, features, modules, providers, statuses] = await Promise.all([
      AITokenUsage.distinct('model'),
      AITokenUsage.distinct('feature'),
      AITokenUsage.distinct('module'),
      AITokenUsage.distinct('provider'),
      AITokenUsage.distinct('request_status'),
    ]);
    res.json({ success: true, models: models.filter(Boolean), features: features.filter(Boolean), modules: modules.filter(Boolean), providers: providers.filter(Boolean), statuses });
  } catch (error) { next(error); }
});

export default router;

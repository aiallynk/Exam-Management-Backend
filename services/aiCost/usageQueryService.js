import mongoose from 'mongoose';
import AITokenUsage from '../../models/AITokenUsage.js';
import AIUsageAnomaly from '../../models/AIUsageAnomaly.js';
import config from '../../config/env.js';
import AIProviderSyncRun from '../../models/AIProviderSyncRun.js';
import AIProviderUsageBucket from '../../models/AIProviderUsageBucket.js';
import { toSafeNumber } from '../../utils/money.js';

const RANGE_MS = {
  today: null,
  yesterday: null,
  last_24_hours: 24 * 3600 * 1000,
  last_7_days: 7 * 86400 * 1000,
  last_30_days: 30 * 86400 * 1000,
  last_90_days: 90 * 86400 * 1000,
};

const zonedParts = (date, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
};

const zonedStart = (date, timeZone) => {
  const parts = zonedParts(date, timeZone);
  if (timeZone === 'Asia/Kolkata') {
    return new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) - (5.5 * 3600 * 1000));
  }
  return new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
};

export const resolveUsageWindow = ({ range = 'last_30_days', start, end, timeZone = 'Asia/Kolkata', now = new Date() } = {}) => {
  const key = String(range || 'last_30_days').toLowerCase();
  if (start || end) {
    const from = start ? new Date(start) : new Date(now.getTime() - 30 * 86400 * 1000);
    const to = end ? new Date(end) : now;
    if (String(end || '').length === 10) to.setUTCHours(23, 59, 59, 999);
    return { start: from, end: to, range: 'custom' };
  }
  if (key === 'today') return { start: zonedStart(now, timeZone), end: now, range: key };
  if (key === 'yesterday') {
    const today = zonedStart(now, timeZone);
    return { start: new Date(today.getTime() - 86400 * 1000), end: new Date(today.getTime() - 1), range: key };
  }
  if (key === 'this_month' || key === 'previous_month') {
    const parts = zonedParts(now, timeZone);
    const monthStart = zonedStart(new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, 1)), timeZone);
    if (key === 'this_month') return { start: monthStart, end: now, range: key };
    const previous = zonedStart(new Date(Date.UTC(Number(parts.year), Number(parts.month) - 2, 1)), timeZone);
    return { start: previous, end: new Date(monthStart.getTime() - 1), range: key };
  }
  const span = RANGE_MS[key] || RANGE_MS.last_30_days;
  return { start: new Date(now.getTime() - span), end: now, range: key };
};

const oid = (value) => (mongoose.Types.ObjectId.isValid(String(value || '')) ? new mongoose.Types.ObjectId(String(value)) : null);
const list = (value) => String(value || '').split(',').map((item) => item.trim()).filter(Boolean);

export const buildUsageMatch = (query = {}, window) => {
  const match = { created_at: { $gte: window.start, $lte: window.end } };
  const tenants = list(query.tenantId || query.tenant_id).map(oid).filter(Boolean);
  if (tenants.length) match.tenant_id = { $in: tenants };
  const user = oid(query.userId || query.user_id);
  if (user) match.user_id = user;
  if (query.model && query.model !== 'all') match.model = String(query.model).toLowerCase();
  if (query.provider && query.provider !== 'all') match.provider = String(query.provider).toLowerCase();
  if (query.module && query.module !== 'all') match.module = String(query.module);
  if (query.feature && query.feature !== 'all') match.feature = String(query.feature);
  if (query.operation && query.operation !== 'all') match.operation = String(query.operation);
  if (query.status && query.status !== 'all') match.request_status = String(query.status).toUpperCase();
  if (query.modality && query.modality !== 'all') match.modality = String(query.modality);
  if (query.reconciliation && query.reconciliation !== 'all') match.reconciliation_status = String(query.reconciliation);
  if (query.hasImage === 'true') match.has_image = true;
  if (query.hasImage === 'false') match.has_image = false;
  if (query.examId) match.exam_id = oid(query.examId);
  if (query.questionId) match.$or = [{ question_id: oid(query.questionId) }, { question_ids: oid(query.questionId) }];
  const search = String(query.search || '').trim();
  if (search) {
    const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    match.$or = [
      { correlation_id: regex }, { provider_request_id: regex }, { provider_response_id: regex },
      { user_name: regex }, { user_email: regex }, { tenant_name: regex }, { tenant_slug: regex },
    ];
  }
  if (query.minCostUsd) match.estimated_cost_usd_scaled = { ...(match.estimated_cost_usd_scaled || {}), $gte: Math.round(Number(query.minCostUsd) * 1e8) };
  if (query.maxCostUsd) match.estimated_cost_usd_scaled = { ...(match.estimated_cost_usd_scaled || {}), $lte: Math.round(Number(query.maxCostUsd) * 1e8) };
  if (query.minLatency) match.latency_ms = { ...(match.latency_ms || {}), $gte: Number(query.minLatency) };
  if (query.maxLatency) match.latency_ms = { ...(match.latency_ms || {}), $lte: Number(query.maxLatency) };
  return match;
};

const unpricedCondition = { $or: [{ $eq: ['$pricing_source', 'PRICING_UNAVAILABLE'] }, { $eq: ['$pricing_status', 'unpriced'] }] };
const costExpr = { $cond: [unpricedCondition, null, { $ifNull: ['$estimated_cost_usd_scaled', { $cond: [{ $in: ['$cost_usd', [null]] }, null, { $multiply: [{ $ifNull: ['$cost_usd', 0] }, 100000000] }] }] }] };
// USD amounts are scaled by 1e8 and INR amounts by 1e6, so a missing INR snapshot is dollars × FX ÷ 100.
const inrCostExpr = { $cond: [unpricedCondition, null, { $ifNull: ['$estimated_cost_inr_scaled', { $divide: [{ $multiply: [costExpr, { $ifNull: ['$fx_rate_used', 97] }] }, 100] }] }] };
export { costExpr, inrCostExpr };
const unpricedExpr = { $sum: { $cond: [unpricedCondition, 1, 0] } };
const inrExpr = inrCostExpr;
const inputExpr = { $ifNull: ['$input_tokens', '$prompt_tokens'] };
const outputExpr = { $ifNull: ['$output_tokens', '$completion_tokens'] };

const groupCost = (id) => ({
  $group: {
    _id: id,
    requests: { $sum: 1 },
    costUsdScaled: { $sum: costExpr },
    costInrScaled: { $sum: inrExpr },
    inputTokens: { $sum: inputExpr },
    cachedTokens: { $sum: { $ifNull: ['$cached_input_tokens', 0] } },
    outputTokens: { $sum: outputExpr },
    totalTokens: { $sum: { $ifNull: ['$total_tokens', 0] } },
    failures: { $sum: { $cond: [{ $ne: ['$request_status', 'SUCCESS'] }, 1, 0] } },
    latency: { $sum: { $ifNull: ['$latency_ms', 0] } },
    images: { $sum: { $cond: ['$has_image', 1, 0] } },
    questions: { $sum: { $ifNull: ['$question_count', 0] } },
    unpricedRequests: unpricedExpr,
    lastUsedAt: { $max: '$created_at' },
  },
});

export const summarizeUsage = async (match) => {
  const [totals] = await AITokenUsage.aggregate([{ $match: match }, groupCost(null)]);
  const facet = async (field) => AITokenUsage.aggregate([{ $match: match }, groupCost(`$${field}`), { $sort: { costUsdScaled: -1 } }, { $limit: 12 }]);
  const tenantLookup = [
    { $lookup: { from: 'tenants', localField: '_id', foreignField: '_id', as: 'tenantDoc' } },
    { $addFields: {
      name: {
        $cond: [
          { $gt: [{ $strLenCP: { $ifNull: [{ $arrayElemAt: ['$tenantDoc.name', 0] }, ''] } }, 0] },
          { $arrayElemAt: ['$tenantDoc.name', 0] },
          { $cond: [{ $eq: ['$_id', null] }, 'Not attributed', 'Unknown tenant'] },
        ],
      },
      code: { $ifNull: [{ $arrayElemAt: ['$tenantDoc.code', 0] }, ''] },
    } },
    { $project: { tenantDoc: 0 } },
  ];
  const [byModel, byFeature, byTenant, byDay, byStatus, byModality] = await Promise.all([
    facet('model'), facet('feature'),
    AITokenUsage.aggregate([{ $match: match }, groupCost('$tenant_id'), { $sort: { costUsdScaled: -1 } }, { $limit: 50 }, ...tenantLookup]),
    AITokenUsage.aggregate([{ $match: match }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$created_at', timezone: 'Asia/Kolkata' } }, costUsdScaled: { $sum: costExpr }, costInrScaled: { $sum: inrExpr }, inputTokens: { $sum: inputExpr }, cachedTokens: { $sum: { $ifNull: ['$cached_input_tokens', 0] } }, outputTokens: { $sum: outputExpr }, requests: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    facet('request_status'), facet('modality'),
  ]);
  const requests = totals?.requests || 0;
  const latencies = requests ? await AITokenUsage.find(match).select('latency_ms').sort({ latency_ms: 1 }).limit(5000).lean() : [];
  const p95Index = Math.max(0, Math.ceil(latencies.length * 0.95) - 1);
  return {
    totals: {
      requests,
      costUsdScaled: totals?.costUsdScaled || 0,
      costInrScaled: totals?.costInrScaled || 0,
      inputTokens: totals?.inputTokens || 0,
      cachedTokens: totals?.cachedTokens || 0,
      outputTokens: totals?.outputTokens || 0,
      totalTokens: totals?.totalTokens || 0,
      failures: totals?.failures || 0,
      failureRate: requests ? (totals?.failures || 0) / requests : 0,
      unpricedRequests: totals?.unpricedRequests || 0,
      pricedRequests: Math.max(requests - (totals?.unpricedRequests || 0), 0),
      averageLatencyMs: requests ? Math.round((totals?.latency || 0) / requests) : 0,
      p95LatencyMs: latencies[p95Index]?.latency_ms || 0,
      cacheHitRatio: (totals?.inputTokens || 0) > 0 ? (totals?.cachedTokens || 0) / totals.inputTokens : 0,
      averageCostUsdScaled: Math.max(requests - (totals?.unpricedRequests || 0), 0) ? Math.round((totals?.costUsdScaled || 0) / Math.max(requests - (totals?.unpricedRequests || 0), 1)) : 0,
      imageRequests: totals?.images || 0,
      questions: totals?.questions || 0,
      averageCostPerQuestionUsdScaled: (totals?.questions || 0) > 0 ? Math.round((totals?.costUsdScaled || 0) / totals.questions) : 0,
    },
    byModel, byFeature, byTenant, byDay, byStatus, byModality,
  };
};

const SORTS = {
  created_at: 'created_at',
  cost: 'estimated_cost_usd_scaled',
  latency: 'latency_ms',
  tokens: 'total_tokens',
};

const blankText = (value) => !String(value || '').trim();

export const presentUsageMoney = (row) => {
  if (!row) return row;
  const unpriced = row.pricing_source === 'PRICING_UNAVAILABLE' || row.pricing_status === 'unpriced';
  if (unpriced) return { ...row, estimated_cost_usd_scaled: null, estimated_cost_inr_scaled: null };
  const fx = Number(row.fx_rate_used) || 97;
  const usdScaled = row.estimated_cost_usd_scaled ?? (row.cost_usd == null ? null : Math.round(Number(row.cost_usd) * 1e8));
  const inrScaled = row.estimated_cost_inr_scaled ?? (usdScaled == null ? null : Math.round((usdScaled * fx) / 100));
  return { ...row, estimated_cost_usd_scaled: usdScaled, estimated_cost_inr_scaled: inrScaled };
};

export const hydrateUsageConsumers = async (rows = []) => {
  const list = rows.filter(Boolean).map(presentUsageMoney);
  const ids = (values) => [...new Set(values.filter(Boolean).map((value) => String(value)))].map((id) => new mongoose.Types.ObjectId(id));
  const userIds = ids(list.filter((row) => blankText(row.user_name) || blankText(row.user_email)).map((row) => row.user_id));
  const tenantIds = ids(list.filter((row) => blankText(row.tenant_name)).map((row) => row.tenant_id));
  const [users, tenants] = await Promise.all([
    userIds.length ? mongoose.connection.collection('users').find({ _id: { $in: userIds } }).project({ name: 1, email: 1, role: 1 }).toArray() : [],
    tenantIds.length ? mongoose.connection.collection('tenants').find({ _id: { $in: tenantIds } }).project({ name: 1, code: 1 }).toArray() : [],
  ]);
  const userById = new Map(users.map((user) => [String(user._id), user]));
  const tenantById = new Map(tenants.map((tenant) => [String(tenant._id), tenant]));
  return list.map((row) => {
    const user = userById.get(String(row.user_id || ''));
    const tenant = tenantById.get(String(row.tenant_id || ''));
    return {
      ...row,
      user_name: blankText(row.user_name) ? (user?.name || '') : row.user_name,
      user_email: blankText(row.user_email) ? (user?.email || '') : row.user_email,
      user_role: blankText(row.user_role) ? (user?.role || '') : row.user_role,
      tenant_name: blankText(row.tenant_name) ? (tenant?.name || '') : row.tenant_name,
      tenant_slug: blankText(row.tenant_slug) ? (tenant?.code || '') : row.tenant_slug,
    };
  });
};

export const summarizeUsers = async (match) => AITokenUsage.aggregate([
  { $match: match },
  { $group: {
    _id: '$user_id',
    name: { $first: '$user_name' },
    email: { $first: '$user_email' },
    role: { $first: '$user_role' },
    tenantId: { $first: '$tenant_id' },
    tenant: { $first: '$tenant_name' },
    requests: { $sum: 1 },
    inputTokens: { $sum: inputExpr },
    outputTokens: { $sum: outputExpr },
    costUsdScaled: { $sum: costExpr },
    costInrScaled: { $sum: inrCostExpr },
    unpricedRequests: unpricedExpr,
    failures: { $sum: { $cond: [{ $ne: ['$request_status', 'SUCCESS'] }, 1, 0] } },
    lastUsedAt: { $max: '$created_at' },
  } },
  { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'userDoc' } },
  { $lookup: { from: 'tenants', localField: 'tenantId', foreignField: '_id', as: 'tenantDoc' } },
  { $addFields: {
    name: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$name', ''] } }, 0] }, '$name', { $ifNull: [{ $arrayElemAt: ['$userDoc.name', 0] }, ''] }] },
    email: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$email', ''] } }, 0] }, '$email', { $ifNull: [{ $arrayElemAt: ['$userDoc.email', 0] }, ''] }] },
    role: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$role', ''] } }, 0] }, '$role', { $ifNull: [{ $arrayElemAt: ['$userDoc.role', 0] }, ''] }] },
    tenant: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$tenant', ''] } }, 0] }, '$tenant', { $ifNull: [{ $arrayElemAt: ['$tenantDoc.name', 0] }, ''] }] },
  } },
  { $project: { userDoc: 0, tenantDoc: 0 } },
  { $sort: { costUsdScaled: -1 } },
  { $limit: 100 },
]);

export const searchUsage = async (match, { page = 1, limit = 25, sort = 'created_at', direction = 'desc' } = {}) => {
  const safeLimit = Math.min(5000, Math.max(1, Number(limit) || 25));
  const safePage = Math.max(1, Number(page) || 1);
  const field = SORTS[sort] || 'created_at';
  const [items, total] = await Promise.all([
    AITokenUsage.find(match).sort({ [field]: direction === 'asc' ? 1 : -1 }).skip((safePage - 1) * safeLimit).limit(safeLimit).lean(),
    AITokenUsage.countDocuments(match),
  ]);
  return { items: await hydrateUsageConsumers(items), pagination: { page: safePage, limit: safeLimit, total, pages: Math.ceil(total / safeLimit) || 0 } };
};

export const questionCostSummary = async (match) => {
  const rows = await AITokenUsage.aggregate([
    { $match: { ...match, question_count: { $gt: 0 } } },
    { $group: {
      _id: { feature: '$feature', questionType: '$question_type', model: '$model' },
      requests: { $sum: 1 },
      questions: { $sum: '$question_count' },
      parentCostUsdScaled: { $sum: costExpr },
      allocatedCostUsdScaled: { $sum: { $cond: [unpricedCondition, null, { $ifNull: ['$allocated_cost_usd_scaled', null] }] } },
      unpricedRequests: unpricedExpr,
      inputTokens: { $sum: inputExpr },
      outputTokens: { $sum: outputExpr },
    } },
    { $sort: { parentCostUsdScaled: -1 } },
    { $limit: 50 },
  ]);
  const questionMatch = { ...match, $or: [{ question_count: { $gt: 0 } }, { question_id: { $ne: null } }, { 'question_ids.0': { $exists: true } }] };
  const [totals] = await AITokenUsage.aggregate([
    { $match: questionMatch },
    { $group: { _id: null, questions: { $sum: '$question_count' }, parentCostUsdScaled: { $sum: costExpr }, requests: { $sum: 1 }, unpricedRequests: unpricedExpr } },
  ]);
  const lifecycle = await AITokenUsage.aggregate([
    { $match: questionMatch },
    { $group: {
      _id: { $ifNull: ['$lifecycle_role', 'other'] },
      requests: { $sum: 1 },
      parentCostUsdScaled: { $sum: costExpr },
      allocatedCostUsdScaled: { $sum: { $cond: [unpricedCondition, null, { $ifNull: ['$allocated_cost_usd_scaled', null] }] } },
      unpricedRequests: unpricedExpr,
    } },
  ]);
  return {
    label: 'Allocated Cost / Question uses equal_split of the parent Estimated Request Cost. It is an allocation, not a provider invoice line.',
    totals: totals || { questions: 0, parentCostUsdScaled: 0, requests: 0, unpricedRequests: 0 },
    lifecycle,
    rows,
  };
};

export const anomalyFeed = async () => AIUsageAnomaly.find({ acknowledged: false }).sort({ created_at: -1 }).limit(50).lean();

export const reconciliationSummary = async () => {
  const configured = Boolean(String(config.openaiAdminKey || '').trim());
  const buckets = await AIProviderUsageBucket.countDocuments();
  if (!configured) {
    return {
      status: 'not_configured',
      optional: true,
      configured: false,
      buckets,
      lastSyncAt: null,
      message: 'Provider organization reconciliation is optional. Xamigo costs shown here are calculated from locally recorded provider usage and configured rate cards.',
    };
  }
  const latest = await AIProviderSyncRun.findOne().sort({ createdAt: -1 }).lean();
  return {
    status: latest?.status || 'pending',
    optional: true,
    configured: true,
    lastSyncAt: latest?.completedAt || null,
    buckets,
    message: 'Optional provider organization usage is configured. Estimated AI cost on this page still comes from the Xamigo ledger and rate cards.',
  };
};

export const scaledPublic = (value) => toSafeNumber(value);

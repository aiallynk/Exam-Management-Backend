import AIModelRateCard from '../../models/AIModelRateCard.js';
import AIUsageSettings from '../../models/AIUsageSettings.js';
import { DEFAULT_RATE_CARDS } from './rateCardDefaults.js';
import { DEFAULT_USD_TO_INR_RATE } from '../../utils/money.js';

let cache = { at: 0, cards: null, settings: null };

export const invalidateAiCostCache = () => {
  cache = { at: 0, cards: null, settings: null };
};

export const getAiCostContext = async () => {
  if (cache.cards && Date.now() - cache.at < 30_000) return cache;
  let cards = DEFAULT_RATE_CARDS;
  let settings = { usdToInrRate: DEFAULT_USD_TO_INR_RATE, usageLoggingEnabled: true, alertThresholds: {} };
  try {
    const [storedCards, storedSettings] = await Promise.all([
      AIModelRateCard.find({ active: true }).lean(),
      AIUsageSettings.findOne({ singleton: 'default' }).lean(),
    ]);
    if (storedCards?.length) cards = storedCards;
    if (storedSettings) settings = storedSettings;
  } catch {
    // Analytics configuration must not block an AI call.
  }
  cache = { at: Date.now(), cards, settings };
  return cache;
};

export const ensureAiCostDefaults = async (userId = null) => {
  const existing = await AIModelRateCard.countDocuments();
  if (!existing) {
    await AIModelRateCard.insertMany(DEFAULT_RATE_CARDS.map((card) => ({ ...card, updatedBy: userId })));
  }
  await AIUsageSettings.findOneAndUpdate(
    { singleton: 'default' },
    { $setOnInsert: { singleton: 'default', usdToInrRate: DEFAULT_USD_TO_INR_RATE, updatedBy: userId } },
    { upsert: true, new: true }
  );
  invalidateAiCostCache();
};

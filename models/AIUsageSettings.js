import mongoose from 'mongoose';

const AIUsageSettingsSchema = new mongoose.Schema(
  {
    singleton: { type: String, default: 'default', unique: true },
    usdToInrRate: { type: Number, default: 97, min: 0.000001 },
    usageLoggingEnabled: { type: Boolean, default: true },
    promptPreviewLogging: { type: Boolean, default: false },
    responsePreviewLogging: { type: Boolean, default: false },
    retentionDays: { type: Number, default: 365, min: 1 },
    providerSyncEnabled: { type: Boolean, default: false },
    providerSyncLookbackDays: { type: Number, default: 7, min: 1, max: 90 },
    timezone: { type: String, default: 'Asia/Kolkata' },
    alertThresholds: {
      requestCostUsd: { type: Number, default: 1 },
      tokensPerRequest: { type: Number, default: 100000 },
      dailyTenantSpendUsd: { type: Number, default: 50 },
      dailyUserSpendUsd: { type: Number, default: 20 },
      imageRequestsPerDay: { type: Number, default: 200 },
    },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { collection: 'ai_usage_settings', timestamps: true }
);

export default mongoose.model('AIUsageSettings', AIUsageSettingsSchema);

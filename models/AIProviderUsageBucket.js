import mongoose from 'mongoose';

const AIProviderUsageBucketSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true, index: true },
    source: { type: String, required: true },
    bucketStart: { type: Date, required: true },
    bucketEnd: { type: Date, default: null },
    model: { type: String, default: '' },
    projectId: { type: String, default: '' },
    apiKeyId: { type: String, default: '' },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    cachedInputTokens: { type: Number, default: 0 },
    requests: { type: Number, default: 0 },
    costUsdScaled: { type: Number, default: 0 },
    idempotencyKey: { type: String, required: true, unique: true },
    raw: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { collection: 'ai_provider_usage_buckets', timestamps: true }
);

AIProviderUsageBucketSchema.index({ provider: 1, bucketStart: -1, model: 1 });

export default mongoose.model('AIProviderUsageBucket', AIProviderUsageBucketSchema);

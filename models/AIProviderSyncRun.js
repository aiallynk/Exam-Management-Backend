import mongoose from 'mongoose';

const AIProviderSyncRunSchema = new mongoose.Schema(
  {
    provider: { type: String, default: 'openai' },
    status: { type: String, enum: ['running', 'succeeded', 'failed', 'unavailable'], default: 'running' },
    trigger: { type: String, default: 'manual' },
    lookbackDays: { type: Number, default: 7 },
    bucketsUpserted: { type: Number, default: 0 },
    errorMessage: { type: String, default: '' },
    startedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
    triggeredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { collection: 'ai_provider_sync_runs', timestamps: true }
);

export default mongoose.model('AIProviderSyncRun', AIProviderSyncRunSchema);

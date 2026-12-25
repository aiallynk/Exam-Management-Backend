import mongoose from 'mongoose';

const AIUsageAnomalySchema = new mongoose.Schema(
  {
    usageId: { type: mongoose.Schema.Types.ObjectId, ref: 'AITokenUsage', default: null },
    tenantId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, default: null },
    kind: { type: String, required: true, index: true },
    message: { type: String, default: '' },
    severity: { type: String, default: 'warning' },
    acknowledged: { type: Boolean, default: false },
  },
  { collection: 'ai_usage_anomalies', timestamps: { createdAt: 'created_at', updatedAt: false } }
);

export default mongoose.model('AIUsageAnomaly', AIUsageAnomalySchema);

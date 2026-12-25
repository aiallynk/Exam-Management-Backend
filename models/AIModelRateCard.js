import mongoose from 'mongoose';

const AIModelRateCardSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true, lowercase: true, trim: true, index: true },
    model: { type: String, required: true, lowercase: true, trim: true, index: true },
    displayName: { type: String, default: '' },
    effectiveFrom: { type: Date, required: true, index: true },
    effectiveTo: { type: Date, default: null },
    inputUsdPerMillionTokens: { type: Number, default: 0, min: 0 },
    cachedInputUsdPerMillionTokens: { type: Number, default: null },
    outputUsdPerMillionTokens: { type: Number, default: 0, min: 0 },
    reasoningUsdPerMillionTokens: { type: Number, default: null },
    imageInputUsdPerImage: { type: Number, default: null },
    imageGenerationUsdPerImage: { type: Number, default: null },
    embeddingUsdPerMillionTokens: { type: Number, default: null },
    longContextThreshold: { type: Number, default: null },
    longContextInputMultiplier: { type: Number, default: 1 },
    longContextOutputMultiplier: { type: Number, default: 1 },
    active: { type: Boolean, default: true },
    source: { type: String, default: 'super-admin' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { collection: 'ai_model_rate_cards', timestamps: true }
);

AIModelRateCardSchema.index({ provider: 1, model: 1, effectiveFrom: -1 });

export default mongoose.model('AIModelRateCard', AIModelRateCardSchema);

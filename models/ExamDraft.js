import mongoose from 'mongoose';

// A paused, in-progress exam-creation wizard session. Deliberately separate
// from the Exam model: an ExamDraft is never candidate-visible, never counts
// against any exam quota, and never runs through Exam-creation validation —
// it exists purely so a creator can leave the 4-step wizard at any point and
// come back to the exact same in-progress paper later, on any device. It is
// deleted once the wizard actually finishes (a real Exam row is created via
// the existing, unchanged Step 4 flow) or explicitly discarded by the creator.
const ExamDraftSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Tenant',
      required: true,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    // Denormalized from snapshot.formData.title so the drafts list can
    // render without deserializing the full snapshot.
    title: {
      type: String,
      default: '',
      trim: true,
    },
    currentStep: {
      type: Number,
      min: 1,
      max: 4,
      default: 1,
    },
    completedSteps: {
      type: [Number],
      default: [],
    },
    // { formData, generatedQuestions, setNames, autoDistribute } — the same
    // shape the frontend already persisted to localStorage before this
    // feature existed.
    snapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    lastSavedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

ExamDraftSchema.index({ tenantId: 1, createdBy: 1, updatedAt: -1 });

export default mongoose.model('ExamDraft', ExamDraftSchema);

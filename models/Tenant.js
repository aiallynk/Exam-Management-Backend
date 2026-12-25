import mongoose from 'mongoose';
import { generateUniqueIdWithCheck, ID_PREFIXES } from '../utils/idGenerator.js';

/**
 * Tenant Model - Unified Exam Hosting Entity
 * 
 * Replaces Organization and Institute models with a single, simple entity.
 * 
 * TENANT TYPES:
 * - SCHOOL: Educational institution (K-12)
 * - COLLEGE: Higher education institution
 * - COMPANY: Corporate entity
 * - INSTITUTE: Training/research institute
 * - GOVERNMENT: Government organization
 * - OTHER: Other types
 * 
 * SIMPLE FLOW:
 * 1. SUPER_ADMIN creates tenant
 * 2. SUPER_ADMIN assigns users to tenant
 * 3. EXAM_CREATOR creates exams for their tenant
 * 4. CANDIDATE attempts exams within their tenant
 */
const TenantSchema = new mongoose.Schema(
  {
    uniqueId: {
      type: String,
      unique: true,
      required: false, // Will be generated in pre-validate hook
      sparse: true,
      immutable: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      match: [/^[A-Z0-9_-]+$/, 'Code must contain only uppercase letters, numbers, hyphens, and underscores'],
    },
    type: {
      type: String,
      enum: ['SCHOOL', 'COLLEGE', 'COMPANY', 'INSTITUTE', 'GOVERNMENT', 'OTHER'],
      required: true,
    },
    contactEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    contactPhone: {
      type: String,
      trim: true,
    },
    address: {
      type: String,
      trim: true,
    },
    // The platform-provisioned root of this tenant's organization hierarchy
    // (models/academic/OrganizationUnit.js) — set once at tenant creation
    // (routes/superAdmin.js) and never reassigned. Tenant Admins add
    // children beneath it; they cannot create another root — see the
    // duplicate-root guard in routes/academicV2.js.
    rootOrganizationUnitId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'OrganizationUnit',
      default: null,
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'INACTIVE', 'SUSPENDED'],
      default: 'ACTIVE',
    },
    tokenVersion: {
      type: Number,
      default: 0,
      min: 0,
    },
    subscription: {
      planType: {
        type: String,
        enum: ['free', 'pro', 'ultimate', 'legend'],
        default: 'free',
        lowercase: true,
        trim: true,
      },
      status: {
        type: String,
        enum: ['ACTIVE', 'EXPIRED', 'SUSPENDED', 'CANCELLED'],
        default: 'ACTIVE',
      },
      startedAt: {
        type: Date,
        default: Date.now,
      },
      expiresAt: {
        type: Date,
        default: null,
      },
      usageResetAt: {
        type: Date,
        default: null,
      },
      customLimits: {
        maxExamsPerMonth: {
          type: Number,
          default: null,
        },
        maxAttemptsPerMonth: {
          type: Number,
          default: null,
        },
        maxAiQuestionsPerMonth: {
          type: Number,
          default: null,
        },
        maxAiGradingsPerMonth: {
          type: Number,
          default: null,
        },
        maxImportFiles: {
          type: Number,
          default: null,
        },
        maxCandidates: {
          type: Number,
          default: null,
        },
        // Source-Grounded AI generation: how many Content Library/context
        // sources a single generation request may draw from. Platform
        // default lives in config/sourceGroundedConfig.js
        // (MAX_CONTEXT_SOURCES_PER_SET); null here means "use the platform
        // default" — only a Super Admin can set a per-tenant override
        // (routes/superAdmin.js PUT /subscriptions/tenants/:tenantId).
        maxContextSourcesPerSet: {
          type: Number,
          default: null,
        },
      },
      customFeatures: {
        type: mongoose.Schema.Types.Mixed,
        default: {},
      },
      updatedAt: {
        type: Date,
        default: Date.now,
      },
    },
    // Limits and quotas
    examLimit: {
      type: Number,
      default: null, // null = unlimited
    },
    aiUsageLimit: {
      type: Number,
      default: null, // null = unlimited
    },
    attemptLimit: {
      type: Number,
      default: null, // null = unlimited
    },
    currentAiUsage: {
      type: Number,
      default: 0,
    },
    ai_usage_count: {
      type: Number,
      default: 0,
      min: 0,
    },
    ai_usage_limit: {
      type: Number,
      default: null,
    },
    ai_usage_reset_date: {
      type: Date,
      default: null,
    },
    extraCredits: {
      ai: {
        type: Number,
        default: 0,
        min: 0,
      },
      attempts: {
        type: Number,
        default: 0,
        min: 0,
      },
      exams: {
        type: Number,
        default: 0,
        min: 0,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

// Generate uniqueId before validation
TenantSchema.pre('validate', async function (next) {
  if (!this.uniqueId) {
    try {
      this.uniqueId = await generateUniqueIdWithCheck(
        mongoose.model('Tenant'),
        ID_PREFIXES.TENANT
      );
    } catch (error) {
      return next(error);
    }
  }
  next();
});

// Indexes for efficient queries
TenantSchema.index({ type: 1, status: 1 });
TenantSchema.index({ status: 1, createdAt: -1 });
TenantSchema.index({ createdBy: 1 });
TenantSchema.index({ 'subscription.planType': 1 });
TenantSchema.index({ 'subscription.status': 1 });

export default mongoose.model('Tenant', TenantSchema);

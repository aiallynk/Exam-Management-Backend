import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireRole } from '../middleware/roles.js';
import { requireTenant } from '../middleware/multiTenant.js';
import { aiRateLimiter, uploadRateLimiter } from '../middleware/rateLimiter.js';
import { enforceContextSourceLimit } from '../middleware/planLimits.js';
import { extractQuestionsFromContent } from '../services/aiService.js';
import {
  requireTenantFeature,
  resolveTenantFeature,
  assertImageGenerationAllowed,
} from '../services/tenantFeatureService.js';
import {
  ingestFileSource,
  ingestUrlSource,
  getOrCreateContextSet,
  resolveTenantMaxContextSources,
} from '../services/contextIngestionService.js';
import { mapFrameworkMemoryPolicy } from '../services/questionMemoryService.js';
import { buildTenantOwnedSourceFilter } from '../services/contextRetrievalService.js';
import { assertContentSourcesSelectable, ContentLibraryError } from '../services/contentLibraryService.js';
import { resolveLibraryResourcesToContextSourceIds } from '../services/libraryResourceService.js';
import { buildGenerationContext, CONTEXT_MODES, InsufficientContextError } from '../services/generationContextOrchestrator.js';
import { resolveGenerationStrategy } from '../services/groundedGenerationService.js';
import { canGenerateAiSupplement, computeShortfallDistribution } from '../utils/sourceGroundedFulfilment.js';
import { buildFrozenSourceReferences, buildQuestionProvenance } from '../services/questionProvenanceService.js';
import { planQuestionSlots } from '../services/generationSlotPlannerService.js';
import {
  getOrCreateEvidencePlan,
  materializeEvidencePlan,
  sourceVersionFingerprint,
  summarizeScalableEvidencePlan,
  readySourceFastPathMetrics,
} from '../services/evidencePlanService.js';
import { generatePlannedSourceGroundedQuestions } from '../services/scalableSourceGroundedGenerationService.js';
import { generateStandardQuestionsInShards } from '../services/standardGenerationShardingService.js';
import { recordGenerationEvent } from '../services/questionHistoryService.js';
import { qualityGateQuestionsAgainstSpecification, resolveAssessmentSpecification } from '../services/assessmentSpecificationResolver.js';
import ContextSet from '../models/ContextSet.js';
import ContextSource from '../models/ContextSource.js';
import ContextChunk from '../models/ContextChunk.js';
import AIGenerationRun from '../models/AIGenerationRun.js';
import sourceGroundedConfig from '../config/sourceGroundedConfig.js';
import {
  parseQuestionImportFile,
  attachImagesToImportedQuestions,
  extractTextFromImageArtifacts,
  extractTextFromPdfBufferWithVision,
} from '../services/questionImportImageService.js';
import {
  assertImportCoverageOrThrow,
  buildDocumentMapFromImportData,
  buildImportExtractionReport,
  documentMapQuestionsToImportRows,
} from '../services/questionImportExtractionService.js';
import { body, query, validationResult } from 'express-validator';
import {
  ACTIVE_QUESTION_GENERATION_STATUSES,
  buildGenerationRequestHash,
  questionGenerationQueuePriority,
} from '../services/questionGenerationJobPolicyService.js';
import multer from 'multer';
import path from 'path';
import pdfParse from 'pdf-parse';
import readXlsxFile from 'read-excel-file/node';
import config from '../config/env.js';
import { runEngineChatCompletion, isOpenAIEngineConfigured, isEngineOperationAvailable } from '../services/aiEngine/aiEngineClient.js';
import { AI_OPERATIONS } from '../services/aiEngine/aiOperations.js';
import { normalizeQuestionFormat } from '../utils/questionTypes.js';
import {
  computeDistributionDiagnostics,
  normalizeQuestionType,
} from '../utils/questionTypeRegistry.js';
import {
  resolveEffectiveCognitiveDemandDistribution,
  resolveCognitiveDemandMapping,
  deriveCognitiveDemandFromBloom,
  validateCognitiveDemandDistribution,
  computeCognitiveDemandDiagnostics,
} from '../utils/cognitiveDemand.js';
import {
  getAIQuestionCountForTenantByWindow,
  getAIUsageCountForTenantByWindow,
  trackAIUsageEvent,
} from '../services/aiTokenUsageService.js';
import Tenant from '../models/Tenant.js';
import { getCurrentMonthRange, getQuestionCountForExam } from '../utils/planUsage.js';
import {
  FREE_PLAN_MESSAGES,
  FREE_TRIAL_LIMITS,
  PLAN_LIMIT_MESSAGES,
  getSubscriptionPlanDefinition,
  isFreePlan,
  isTrialRestrictedPlan,
  isPlanFeatureEnabled,
} from '../config/planLimits.js';
import {
  resolveUserEffectivePlanType,
  sendPlanRestriction,
} from '../middleware/planRestrictions.js';
import {
  CREDIT_REQUEST_TYPES,
  normalizeTenantExtraCredits,
} from '../utils/creditSystem.js';
import Exam from '../models/Exam.js';
import { dispatchJob, JOB_TYPES } from '../services/jobs/jobDispatcherService.js';
import {
  classifyGenerationError,
  generationErrorCodeFor,
  GENERATION_FAILURE_CLASS,
} from '../services/jobs/generationFailureClassification.js';
import { commitRunQuota } from '../services/questionQuotaLedgerService.js';
import { applyRunProviderTelemetry } from '../services/generationRunTelemetryService.js';
import { getRequestContext } from '../middleware/requestContext.js';
import { runSourceSufficiencyPreflight } from '../services/sourceSufficiencyPreflightService.js';
import { getContentIntelligenceDiagnostics } from '../services/contentIntelligenceDiagnosticsService.js';
import { buildDeliveredSourceCoverage } from '../services/sourceCoverageService.js';
import { applyFinalGenerationQualityGate } from '../services/finalGenerationQualityGate.js';
import { cleanSourceStimulusText } from '../services/sourceStimulusPresentationService.js';
import {
  assertSourceStimulusResponseTypes,
  normalizeSourceStimulusPlan,
  SourceStimulusPlanError,
} from '../services/sourceStimulusService.js';
import {
  QUESTION_GENERATION_RUN_STATUS,
  isPartialSuccessStatus,
  isTerminalQuestionGenerationRunStatus,
} from '../services/questionGenerationRunStatusService.js';

const handleMulterUploadError = (err, req, res, next) => {
  if (!err) {
    return next();
  }

  if (err.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File too large. Maximum size is 10MB.' });
    }

    return res.status(400).json({ error: err.message || 'File upload failed' });
  }

  return res.status(400).json({ error: err.message || 'File upload failed' });
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB
  },
  fileFilter: (req, file, cb) => {
    const allowedExtensions = ['.pdf', '.txt', '.csv', '.xlsx', '.xls', '.docx', '.png', '.jpg', '.jpeg', '.svg'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (allowedExtensions.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Allowed: PDF, TXT, CSV, XLSX, XLS, DOCX, PNG, JPG, JPEG, SVG'));
    }
  },
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB
  },
  fileFilter: (req, file, cb) => {
    const allowedExtensions = ['.pdf', '.xlsx', '.xls', '.jpg', '.jpeg', '.png'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (allowedExtensions.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Allowed: PDF, Excel, JPG, JPEG, PNG'));
    }
  },
});

// Source-Grounded AI Question Generation — one file per upload request
// (the 10-source cap is enforced per contextSetId inside
// contextIngestionService, not by multer's `files` count, since sources
// are uploaded one at a time with independent per-row progress in the UI).
const contextSourceUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB
  },
  fileFilter: (req, file, cb) => {
    const allowedExtensions = ['.pdf', '.txt', '.csv', '.xlsx', '.xls', '.docx', '.png', '.jpg', '.jpeg'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (allowedExtensions.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Allowed: PDF, TXT, CSV, XLSX, XLS, DOCX, PNG, JPG, JPEG'));
    }
  },
});

const router = express.Router();
const OPENAI_MODEL = config.openaiModel || 'gpt-4o-mini';

const normalizeAiQuestionType = (value) => {
  const normalized = String(value || '').trim().toUpperCase();
  if (['IMAGE', 'IMAGE_BASED', 'IMAGE-BASED'].includes(normalized)) return 'IMAGE';
  return normalizeQuestionType(value);
};

const FREE_PLAN_ALLOWED_AI_TYPES = new Set([
  'MULTIPLE_CHOICE',
  'MULTIPLE_OPTIONS',
  'TRUE_FALSE',
  'SHORT_ANSWER',
]);
const FREE_PLAN_AI_TYPE_LOCKED_MESSAGE =
  'Free plan AI question generation supports only MCQ, Multi Select, True/False, and Short Answer question types.';
const WRITING_AI_TYPES = new Set(['ESSAY', 'ESSAY_LETTER', 'ESSAY_STORY']);

const toNonNegativeInt = (value, fallback = 0) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
};

const resolveFiniteLimit = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.floor(parsed);
};

const parseOptionalNonNegativeInt = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.floor(parsed);
};

const IMPORT_PLACEHOLDER_ROW_HINT_REGEX =
  /\b(?:ocr review required|manual review required|scanned question block|scanned pdf page|imported scanned question)\b/i;
const IMPORT_HEADER_HINT_REGEX = /\b(?:quiz|name|date|section)\b/i;
const IMPORT_NUMBER_MARKER_REGEX =
  /(?:^|\s)(?:q(?:uestion)?\s*)?\d{1,3}\s*[\).:\-]\s+/gi;

const normalizeImportTextValue = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

const extractStructuredRowText = (row = {}) =>
  normalizeImportTextValue(
    row?.questionText ||
      row?.question ||
      row?.prompt ||
      row?.title ||
      row?.text ||
      ''
  );

const countNumberedQuestionMarkers = (value) => {
  const normalized = normalizeImportTextValue(value);
  if (!normalized) return 0;
  const matches = normalized.match(IMPORT_NUMBER_MARKER_REGEX);
  return Array.isArray(matches) ? matches.length : 0;
};

const shouldPreferNumberedTextOverSingleStructuredRow = ({
  text,
  structuredRows,
}) => {
  const safeRows = Array.isArray(structuredRows) ? structuredRows : [];
  if (safeRows.length !== 1) return false;

  const rowText = extractStructuredRowText(safeRows[0]);
  if (!rowText) return false;

  const combinedText = normalizeImportTextValue(`${text || ''} ${rowText}`);
  const markerCount = countNumberedQuestionMarkers(combinedText);
  if (markerCount < 2) return false;

  const hasHeaderHint = IMPORT_HEADER_HINT_REGEX.test(combinedText);
  const hasMcqHint = /(?:^|\s)A[\).:\-]\s+\S+/i.test(combinedText);
  const hasTrueFalseHint = /\btrue\s*\/\s*false\b/i.test(combinedText);
  return hasHeaderHint || hasMcqHint || hasTrueFalseHint;
};

const buildAiUsageWindow = (subscription = null) => {
  const { start, end } = getCurrentMonthRange();
  const resetAt = subscription?.usageResetAt ? new Date(subscription.usageResetAt) : null;
  if (resetAt && !Number.isNaN(resetAt.getTime()) && resetAt > start && resetAt < end) {
    return { start: resetAt, end };
  }
  return { start, end };
};

const resolveTenantAiQuestionLimit = (effectivePlanType, tenant = null) => {
  const planDefinition = getSubscriptionPlanDefinition(effectivePlanType);
  const normalizedExtraCredits = normalizeTenantExtraCredits(tenant?.extraCredits);
  const customLimits =
    tenant?.subscription?.customLimits &&
    typeof tenant.subscription.customLimits === 'object' &&
    !Array.isArray(tenant.subscription.customLimits)
      ? tenant.subscription.customLimits
      : {};
  const hasCustomAiLimit = Object.prototype.hasOwnProperty.call(
    customLimits,
    'maxAiQuestionsPerMonth'
  );
  const customLimit = hasCustomAiLimit
    ? resolveFiniteLimit(customLimits.maxAiQuestionsPerMonth)
    : null;
  const legacyLimit = resolveFiniteLimit(tenant?.aiUsageLimit);
  const planLimit = resolveFiniteLimit(planDefinition?.limits?.maxAiQuestionsPerMonth);

  let resolvedLimit = null;
  if (hasCustomAiLimit && customLimit !== null) {
    resolvedLimit = customLimit;
  } else if (legacyLimit !== null) {
    resolvedLimit = legacyLimit;
  } else {
    resolvedLimit = planLimit;
  }

  if (resolvedLimit === null) return null;
  return resolvedLimit + normalizedExtraCredits.ai;
};

const resolveTenantImportFileLimit = (effectivePlanType, tenant = null) => {
  const planDefinition = getSubscriptionPlanDefinition(effectivePlanType);
  const customLimits =
    tenant?.subscription?.customLimits &&
    typeof tenant.subscription.customLimits === 'object' &&
    !Array.isArray(tenant.subscription.customLimits)
      ? tenant.subscription.customLimits
      : {};
  const hasCustomImportQuestionLimit = Object.prototype.hasOwnProperty.call(
    customLimits,
    'importQuestionsPerMonth'
  );
  const hasCustomImportFileLimit = Object.prototype.hasOwnProperty.call(
    customLimits,
    'maxImportFiles'
  );
  const customLimit = hasCustomImportQuestionLimit
    ? resolveFiniteLimit(customLimits.importQuestionsPerMonth)
    : hasCustomImportFileLimit
      ? resolveFiniteLimit(customLimits.maxImportFiles)
      : null;
  const planLimit = resolveFiniteLimit(
    planDefinition?.limits?.importQuestionsPerMonth ??
      planDefinition?.limits?.maxImportFiles
  );

  if (hasCustomImportQuestionLimit || hasCustomImportFileLimit) {
    return customLimit;
  }

  return planLimit;
};

const resolveTenantMaxQuestionsPerExam = (effectivePlanType, tenant = null) => {
  const planDefinition = getSubscriptionPlanDefinition(effectivePlanType);
  const customLimits =
    tenant?.subscription?.customLimits &&
    typeof tenant.subscription.customLimits === 'object' &&
    !Array.isArray(tenant.subscription.customLimits)
      ? tenant.subscription.customLimits
      : {};
  const hasCustomQuestionLimit = Object.prototype.hasOwnProperty.call(
    customLimits,
    'maxQuestionsPerExam'
  );
  const customLimit = hasCustomQuestionLimit
    ? resolveFiniteLimit(customLimits.maxQuestionsPerExam)
    : null;
  const planLimit = resolveFiniteLimit(planDefinition?.limits?.maxQuestionsPerExam);

  if (hasCustomQuestionLimit) {
    return customLimit;
  }

  if (planLimit !== null) {
    return planLimit;
  }

  if (isTrialRestrictedPlan(effectivePlanType)) {
    return resolveFiniteLimit(FREE_TRIAL_LIMITS.maxQuestions);
  }

  return planLimit;
};

const buildAiQuestionLimitMessage = (effectivePlanType, limit) => {
  const baseMessage = isFreePlan(effectivePlanType)
    ? FREE_PLAN_MESSAGES.AI_QUESTION_LIMIT
    : PLAN_LIMIT_MESSAGES.AI_QUESTION_LIMIT;

  if (!Number.isFinite(Number(limit))) {
    return baseMessage;
  }

  return `${baseMessage} Monthly limit: ${limit} questions.`;
};

const buildImportFileLimitMessage = (limit) => {
  if (!Number.isFinite(Number(limit))) {
    return 'Monthly import limit reached. Upgrade your plan to continue.';
  }

  return `Monthly import limit reached. Your plan allows ${limit} file${Number(limit) === 1 ? '' : 's'} this month. Upgrade to increase limit.`;
};

const buildExamQuestionLimitMessage = (limit) => {
  if (!Number.isFinite(Number(limit))) {
    return PLAN_LIMIT_MESSAGES.QUESTION_LIMIT;
  }
  return `${PLAN_LIMIT_MESSAGES.QUESTION_LIMIT} Per exam limit: ${limit} questions.`;
};

const buildExamQuestionPartialImportWarning = ({
  allowedCount = 0,
  detectedCount = 0,
  maxQuestionsPerExam = null,
}) => {
  const safeAllowed = Math.max(0, Number(allowedCount) || 0);
  const safeDetected = Math.max(0, Number(detectedCount) || 0);
  if (!safeAllowed || safeAllowed >= safeDetected) return '';
  if (!Number.isFinite(Number(maxQuestionsPerExam))) {
    return `Only ${safeAllowed} question${safeAllowed === 1 ? '' : 's'} imported due to exam question limit.`;
  }
  return `Only ${safeAllowed} question${safeAllowed === 1 ? '' : 's'} imported due to exam question limit (${maxQuestionsPerExam} max per exam).`;
};

const IMPORT_GENERIC_FAILURE_MESSAGE = 'Import failed. No questions were added.';
const IMPORT_EMPTY_RESULT_MESSAGE = 'No valid questions found in file';
const IMPORT_INVALID_FILE_MESSAGE = 'Invalid file format';

const normalizeImportFailureMessage = (rawMessage) => {
  const message = String(rawMessage || '').trim();
  if (!message) {
    return IMPORT_GENERIC_FAILURE_MESSAGE;
  }

  const normalized = message.toLowerCase();
  if (
    normalized.includes('unsupported file type') ||
    normalized.includes('invalid file type') ||
    normalized.includes('invalid file format') ||
    normalized.includes('no file uploaded')
  ) {
    return IMPORT_INVALID_FILE_MESSAGE;
  }

  if (
    normalized.includes('no extractable content') ||
    normalized.includes('no questions extracted') ||
    normalized.includes('no questions detected')
  ) {
    return IMPORT_EMPTY_RESULT_MESSAGE;
  }

  return message;
};

const buildImportFailurePayload = (rawMessage, extra = {}) => {
  const message = normalizeImportFailureMessage(rawMessage);
  return {
    success: false,
    importedCount: 0,
    message,
    error: message,
    ...extra,
  };
};

const buildImportSuccessPayload = ({
  questions = [],
  detectedCount = null,
  importReport = {},
  importLimitPerMonth = null,
  updatedImportUsage = null,
  remainingImports = null,
  examQuestionCount = null,
  maxQuestionsPerExam = null,
  partialImportWarning = '',
} = {}) => {
  const importedCount = Array.isArray(questions) ? questions.length : 0;
  const normalizedDetectedCount = Number.isFinite(Number(detectedCount))
    ? Math.max(importedCount, Math.floor(Number(detectedCount)))
    : importedCount;
  const warning = String(partialImportWarning || '').trim();
  const message =
    importedCount > 0
      ? `Successfully imported ${importedCount} question${importedCount === 1 ? '' : 's'}.`
      : IMPORT_EMPTY_RESULT_MESSAGE;

  return {
    success: true,
    importedCount,
    detectedCount: normalizedDetectedCount,
    message,
    questions: Array.isArray(questions) ? questions : [],
    importReport: importReport || {},
    warning,
    partialImportWarning: warning || null,
    warnings: warning ? [warning] : [],
    importLimitPerMonth,
    updatedImportUsage,
    remainingImports,
    importUsed: updatedImportUsage,
    importLimit: importLimitPerMonth,
    examQuestionCount,
    maxQuestionsPerExam,
    // Backward compatibility aliases
    importUsedThisMonth: updatedImportUsage,
    importFilesUsed: updatedImportUsage,
    importFilesRemaining: remainingImports,
    importQuestionsUsed: updatedImportUsage,
    importQuestionsRemaining: remainingImports,
  };
};

const resolveTenantAiUsageSummary = async ({ tenantId, effectivePlanType }) => {
  if (!tenantId) {
    return {
      aiQuestionsLimit: null,
      aiQuestionsUsed: 0,
      aiQuestionsRemaining: null,
      importQuestionsLimit: null,
      importQuestionsUsed: 0,
      importQuestionsRemaining: null,
      importFilesLimit: null,
      importFilesUsed: 0,
      importFilesRemaining: null,
      period: null,
    };
  }

  const tenant = await Tenant.findById(tenantId)
    .select('subscription aiUsageLimit extraCredits')
    .lean();
  const usageWindow = buildAiUsageWindow(tenant?.subscription || null);
  const aiQuestionsUsed = await getAIQuestionCountForTenantByWindow(
    tenantId,
    usageWindow.start,
    usageWindow.end
  );
  const importFilesUsed = await getAIUsageCountForTenantByWindow(
    tenantId,
    usageWindow.start,
    usageWindow.end,
    {
      features: ['question_import_file'],
      requestStatus: 'SUCCESS',
      field: 'events',
    }
  );
  const aiQuestionsLimit = resolveTenantAiQuestionLimit(effectivePlanType, tenant);
  const importQuestionsLimit = resolveTenantImportFileLimit(effectivePlanType, tenant);
  const maxQuestionsPerExam = resolveTenantMaxQuestionsPerExam(effectivePlanType, tenant);
  const aiQuestionsRemaining =
    aiQuestionsLimit === null
      ? null
      : Math.max((Number(aiQuestionsLimit) || 0) - (Number(aiQuestionsUsed) || 0), 0);
  const importFilesRemaining =
    importQuestionsLimit === null
      ? null
      : Math.max(
          (Number(importQuestionsLimit) || 0) - (Number(importFilesUsed) || 0),
          0
        );

  return {
    aiQuestionsLimit,
    aiQuestionsUsed,
    aiQuestionsRemaining,
    aiQuestionsPerMonth: aiQuestionsLimit,
    importQuestionsLimit,
    importQuestionsUsed: importFilesUsed,
    importQuestionsRemaining: importFilesRemaining,
    importLimitPerMonth: importQuestionsLimit,
    importUsedThisMonth: importFilesUsed,
    // Backward-compatibility aliases for older frontend/API consumers.
    importFilesLimit: importQuestionsLimit,
    importFilesUsed: importFilesUsed,
    importFilesRemaining: importFilesRemaining,
    maxQuestionsPerExam,
    period: {
      type: 'month',
      start: usageWindow.start,
      end: usageWindow.end,
    },
  };
};

router.get(
  '/usage-summary',
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  async (req, res, next) => {
    try {
      const effectivePlanType = await resolveUserEffectivePlanType(req.user);
      const usageSummary = await resolveTenantAiUsageSummary({
        tenantId: req.user?.tenantId || null,
        effectivePlanType,
      });
      const requestedExamId = String(req.query?.examId || '').trim();
      const hasValidRequestedExamId = /^[a-fA-F0-9]{24}$/.test(requestedExamId);
      let examQuestionCount = null;
      if (hasValidRequestedExamId) {
        const scopedExamFilter = { _id: requestedExamId };
        if (req.user?.tenantId) {
          scopedExamFilter.tenantId = req.user.tenantId;
        } else if (req.user?._id) {
          scopedExamFilter.createdBy = req.user._id;
        }
        const scopedExam = await Exam.findOne(scopedExamFilter).select('_id').lean();
        if (scopedExam?._id) {
          examQuestionCount = await getQuestionCountForExam(scopedExam._id);
        }
      }

      return res.json({
        planType: String(effectivePlanType || '').trim().toUpperCase(),
        aiQuestionsLimit: usageSummary.aiQuestionsLimit,
        aiQuestionsUsed: usageSummary.aiQuestionsUsed,
        aiQuestionsRemaining: usageSummary.aiQuestionsRemaining,
        importQuestionsLimit: usageSummary.importQuestionsLimit,
        importQuestionsUsed: usageSummary.importQuestionsUsed,
        importQuestionsRemaining: usageSummary.importQuestionsRemaining,
        importLimitPerMonth: usageSummary.importLimitPerMonth,
        importUsedThisMonth: usageSummary.importUsedThisMonth,
        importFilesLimit: usageSummary.importFilesLimit,
        importFilesUsed: usageSummary.importFilesUsed,
        importFilesRemaining: usageSummary.importFilesRemaining,
        importUsed: usageSummary.importQuestionsUsed,
        importLimit: usageSummary.importQuestionsLimit,
        remainingImports: usageSummary.importQuestionsRemaining,
        examQuestionCount,
        maxQuestionsPerExam: usageSummary.maxQuestionsPerExam,
        aiQuestionsPerMonth: usageSummary.aiQuestionsPerMonth,
        period: usageSummary.period,
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      return next(error);
    }
  }
);

// Generate questions using AI (available to EXAM_CREATOR)
router.post(
  '/import-questions',
  aiRateLimiter, // Rate limit AI operations
  requireAuth,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'), // Only EXAM_CREATOR and TENANT_ADMIN can generate questions
  upload.single('file'),
  handleMulterUploadError,
  async (req, res, next) => {
    try {
      const effectivePlanType = await resolveUserEffectivePlanType(req.user);
      const tenantId = req.user?.tenantId || null;
      let preImportUsageSummary = null;

      if (!req.file) {
        return res
          .status(400)
          .json(buildImportFailurePayload('No file uploaded. Please upload a valid file.'));
      }

      if (tenantId) {
        preImportUsageSummary = await resolveTenantAiUsageSummary({
          tenantId,
          effectivePlanType,
        });
        const monthlyImportLimit = preImportUsageSummary.importQuestionsLimit;
        const importFilesUsed = Number(preImportUsageSummary.importQuestionsUsed) || 0;

        if (monthlyImportLimit !== null && importFilesUsed >= monthlyImportLimit) {
          return sendPlanRestriction(res, buildImportFileLimitMessage(monthlyImportLimit), {
            code: 'LIMIT_EXCEEDED',
            usage: {
              importQuestions: {
                used: importFilesUsed,
                requested: 0,
                remaining: 0,
                limit: monthlyImportLimit,
              },
              // Backward-compatibility alias used by older modal parsers.
              importFiles: {
                used: importFilesUsed,
                requested: 0,
                remaining: 0,
                limit: monthlyImportLimit,
              },
              period: {
                type: 'month',
                start: preImportUsageSummary.period?.start || null,
                end: preImportUsageSummary.period?.end || null,
              },
            },
          });
        }
      }

      const importData = await parseQuestionImportFile(req.file, {
        tenantId: req.user?.tenantId || null,
        userId: req.user?._id || null,
      });
      const isCsvImport =
        String(importData?.extension || '').trim().toLowerCase() === '.csv';
      let { text, structuredRows } = importData;

      const documentMap = buildDocumentMapFromImportData({
        text: importData.text,
        pageTexts: importData.pageTexts,
        filename: req.file.originalname,
      });
      const documentMapRows = documentMapQuestionsToImportRows(documentMap);

      if (process.env.NODE_ENV === 'development') {
        console.log('[question-import-debug] PIPELINE INPUT:', {
          filename: req.file.originalname,
          mimeType: req.file.mimetype,
          pageCount: importData.pageCount || documentMap?.documentMetadata?.pageCount || 0,
          extractedTextLength: documentMap?.documentMetadata?.extractedTextLength || 0,
          pagesSuccessfullyParsed: documentMap?.diagnostics?.pagesSuccessfullyParsed || 0,
          deterministicCandidateCount: documentMap?.diagnostics?.deterministicCandidateCount || 0,
          documentMapAcceptedCount: documentMap?.diagnostics?.acceptedCandidateCount || 0,
          visionCandidateCount: Array.isArray(importData.visionCandidates)
            ? importData.visionCandidates.length
            : 0,
          structuredRowCountBeforeFilter: Array.isArray(structuredRows) ? structuredRows.length : 0,
        });
      }

      const structuredRowCount = Array.isArray(structuredRows)
        ? structuredRows.length
        : 0;
      const placeholderOnlyStructuredRows =
        structuredRowCount > 0 &&
        structuredRows.every((row) =>
          IMPORT_PLACEHOLDER_ROW_HINT_REGEX.test(extractStructuredRowText(row))
        );
      const shouldBypassSingleStructuredRow =
        !placeholderOnlyStructuredRows &&
        shouldPreferNumberedTextOverSingleStructuredRow({
          text,
          structuredRows,
        });

      if (placeholderOnlyStructuredRows || shouldBypassSingleStructuredRow) {
        if (process.env.NODE_ENV === 'development') {
          console.log(
            '[question-import-debug] STRUCTURED ROW FILTER:',
            {
              structuredRowCount,
              placeholderOnlyStructuredRows,
              shouldBypassSingleStructuredRow,
            }
          );
        }
        structuredRows = [];
      }

      if (placeholderOnlyStructuredRows) {
        const normalizedText = normalizeImportTextValue(text);
        const shouldDiscardText =
          IMPORT_PLACEHOLDER_ROW_HINT_REGEX.test(normalizedText) &&
          countNumberedQuestionMarkers(normalizedText) <= 1;
        if (shouldDiscardText) {
          text = '';
        }
        if (Array.isArray(importData.extractionErrors)) {
          importData.extractionErrors.push({
            stage: 'structured-row-filter',
            message:
              'Discarded placeholder scanned rows so OCR/text fallback can extract real questions.',
          });
        }
      }

      let hasText = typeof text === 'string' && text.trim().length > 0;
      let hasStructuredRows =
        Array.isArray(structuredRows) && structuredRows.length > 0;

      if (!hasText && !hasStructuredRows) {
        if (importData.extension === '.pdf') {
          const pdfOcr = await extractTextFromPdfBufferWithVision({
            pdfBuffer: req.file.buffer,
          });
          if (Array.isArray(pdfOcr.warnings) && pdfOcr.warnings.length) {
            importData.extractionErrors.push(...pdfOcr.warnings);
          }
          if (typeof pdfOcr.text === 'string' && pdfOcr.text.trim().length > 0) {
            text = pdfOcr.text;
            hasText = true;
          }
        }
      }

      if (!hasText && !hasStructuredRows && Array.isArray(importData.extractedArtifacts) && importData.extractedArtifacts.length) {
        const imageOcr = await extractTextFromImageArtifacts({
          artifacts: importData.extractedArtifacts,
        });
        if (Array.isArray(imageOcr.warnings) && imageOcr.warnings.length) {
          importData.extractionErrors.push(...imageOcr.warnings);
        }
        if (typeof imageOcr.text === 'string' && imageOcr.text.trim().length > 0) {
          text = imageOcr.text;
          hasText = true;
        }
      }

      if (!hasText && !hasStructuredRows) {
        return res.status(400).json({
          ...buildImportFailurePayload(IMPORT_EMPTY_RESULT_MESSAGE),
          importReport: {
            extractionErrors: Array.isArray(importData.extractionErrors)
              ? importData.extractionErrors
              : [],
          },
        });
      }

      const questions = await extractQuestionsFromContent({
        content: text,
        structuredRows,
        documentMapRows,
        visionRows: importData.visionCandidates || [],
        pageCount: importData.pageCount || documentMap?.documentMetadata?.pageCount || 0,
        filename: req.file.originalname,
        tenantId: req.user?.tenantId || null,
        userId: req.user?._id || null,
        metadata: {
          tenantId: req.user?.tenantId || null,
          userId: req.user?._id || null,
        },
      });

      assertImportCoverageOrThrow({
        documentMap,
        finalQuestions: questions,
        pageCount: importData.pageCount || documentMap?.documentMetadata?.pageCount || 0,
        textLength: documentMap?.documentMetadata?.extractedTextLength || 0,
      });

      const extractionReport = buildImportExtractionReport({
        filename: req.file.originalname,
        pageCount: importData.pageCount || documentMap?.documentMetadata?.pageCount || 0,
        textLength: documentMap?.documentMetadata?.extractedTextLength || 0,
        documentMap,
        reconciliation: {
          questions,
          primarySource: 'reconciled',
          sourceCounts: {
            documentMap: documentMapRows.length,
            final: questions.length,
          },
        },
        extractionErrors: importData.extractionErrors,
        processingStages: [
          'Reading document',
          `Analyzing ${importData.pageCount || documentMap?.documentMetadata?.pageCount || 1} page(s)`,
          'Identifying sections',
          'Detecting questions',
          'Validating question types',
          `Preparing ${questions.length} question(s) for review`,
        ],
      });

      const imageAttachmentResult = await attachImagesToImportedQuestions({
        questions: Array.isArray(questions) ? questions : [],
        structuredRows,
        extractedArtifacts: importData.extractedArtifacts,
        rowImageReferences: importData.rowImageReferences,
        rowEmbeddedArtifacts: importData.rowEmbeddedArtifacts,
        extractionErrors: importData.extractionErrors,
        importSessionId: importData.importSessionId,
        tenantId: req.user?.tenantId || null,
        // Question import must only ever use images that genuinely exist
        // in the uploaded file (mapped/extracted artifacts, handled
        // above this flag inside attachImagesToImportedQuestions) — never
        // synthesize a new AI-generated or fallback-SVG diagram for a
        // question whose text merely mentions one.
        generateMissingDiagrams: false,
      });

      if (Array.isArray(imageAttachmentResult?.report?.extractionErrors) && imageAttachmentResult.report.extractionErrors.length) {
        console.warn(
          '[import-questions] completed with extraction warnings:',
          imageAttachmentResult.report.extractionErrors
        );
      }

      const detectedQuestions = Array.isArray(imageAttachmentResult?.questions)
        ? imageAttachmentResult.questions
        : [];
      const detectedQuestionCount = detectedQuestions.length;
      let importedQuestions = [...detectedQuestions];
      let importedQuestionCount = importedQuestions.length;
      let partialImportWarning = '';
      const skipUsageTracking =
        String(req.body?.skipUsageTracking || '').trim().toLowerCase() === 'true';
      let responseExamQuestionCount = null;
      let responseMaxQuestionsPerExam = null;

      if (tenantId) {
        const requestedExamId = String(req.body?.examId || '').trim();
        const hasValidRequestedExamId = /^[a-fA-F0-9]{24}$/.test(requestedExamId);
        const requestedCurrentQuestionCount = parseOptionalNonNegativeInt(
          req.body?.currentQuestionCount
        );
        let currentQuestionCount = requestedCurrentQuestionCount;

        if (hasValidRequestedExamId) {
          const scopedExamFilter = { _id: requestedExamId };
          if (tenantId) {
            scopedExamFilter.tenantId = tenantId;
          } else if (req.user?._id) {
            scopedExamFilter.createdBy = req.user._id;
          }
          const scopedExam = await Exam.findOne(scopedExamFilter).select('_id').lean();
          if (scopedExam?._id) {
            currentQuestionCount = await getQuestionCountForExam(scopedExam._id);
          }
        }

        if (currentQuestionCount !== null) {
          responseExamQuestionCount =
            Number(currentQuestionCount || 0) + Number(importedQuestionCount || 0);
        }

        const tenantForQuestionLimit = await Tenant.findById(tenantId)
          .select('subscription')
          .lean();
        responseMaxQuestionsPerExam = resolveTenantMaxQuestionsPerExam(
          effectivePlanType,
          tenantForQuestionLimit
        );

        if (currentQuestionCount !== null && !isCsvImport) {
          const maxQuestionsPerExam = responseMaxQuestionsPerExam;
          const availableQuestionSlots =
            maxQuestionsPerExam === null
              ? null
              : Math.max(Number(maxQuestionsPerExam || 0) - Number(currentQuestionCount || 0), 0);

          if (
            maxQuestionsPerExam !== null &&
            availableQuestionSlots <= 0
          ) {
            return sendPlanRestriction(
              res,
              buildExamQuestionLimitMessage(maxQuestionsPerExam),
              {
                code: 'LIMIT_EXCEEDED',
                usage: {
                  questions: {
                    used: Number(currentQuestionCount || 0),
                    requested: importedQuestionCount,
                    remaining: 0,
                    limit: maxQuestionsPerExam,
                  },
                },
              }
            );
          }

          if (
            maxQuestionsPerExam !== null &&
            Number(currentQuestionCount || 0) + importedQuestionCount > maxQuestionsPerExam
          ) {
            importedQuestions = importedQuestions.slice(0, availableQuestionSlots || 0);
            importedQuestionCount = importedQuestions.length;
            partialImportWarning = buildExamQuestionPartialImportWarning({
              allowedCount: importedQuestionCount,
              detectedCount: detectedQuestionCount,
              maxQuestionsPerExam,
            });
          }

          responseExamQuestionCount =
            Number(currentQuestionCount || 0) + Number(importedQuestionCount || 0);
        }
      }

      if (tenantId && importedQuestionCount > 0) {
        const usageSummary = preImportUsageSummary || (await resolveTenantAiUsageSummary({
          tenantId,
          effectivePlanType,
        }));
        const monthlyImportLimit = usageSummary.importQuestionsLimit;

        if (monthlyImportLimit !== null) {
          const importFilesUsed = Number(usageSummary.importQuestionsUsed) || 0;
          const wouldUse = importFilesUsed + 1;

          if (wouldUse > monthlyImportLimit) {
            const remaining = Math.max(monthlyImportLimit - importFilesUsed, 0);
            return sendPlanRestriction(res, buildImportFileLimitMessage(monthlyImportLimit), {
              code: 'LIMIT_EXCEEDED',
              usage: {
                importQuestions: {
                  used: importFilesUsed,
                  requested: 1,
                  remaining,
                  limit: monthlyImportLimit,
                },
                // Backward-compatibility alias used by older modal parsers.
                importFiles: {
                  used: importFilesUsed,
                  requested: 1,
                  remaining,
                  limit: monthlyImportLimit,
                },
                period: {
                  type: 'month',
                  start: usageSummary.period?.start || null,
                  end: usageSummary.period?.end || null,
                },
              },
            });
          }
        }
      }

      let importUsageIncrement = 0;
      if (tenantId && importedQuestionCount > 0 && !skipUsageTracking) {
        try {
          await trackAIUsageEvent({
            feature: 'question_import_file',
            tenantId,
            userId: req.user?._id || null,
            model: 'upload',
            usageCount: 1,
            questionCount: importedQuestionCount,
            requestStatus: 'SUCCESS',
            usage: {
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0,
            },
          });
          importUsageIncrement = 1;
        } catch (usageTrackError) {
          console.warn(
            '[import-questions] failed to track import file usage:',
            usageTrackError?.message || usageTrackError
          );
        }
      }

      let updatedImportUsage = null;
      let remainingImports = null;
      let importLimitPerMonth = null;
      if (tenantId) {
        const usageSummaryForResponse =
          preImportUsageSummary ||
          (await resolveTenantAiUsageSummary({
            tenantId,
            effectivePlanType,
          }));
        const importsUsedBefore = Number(usageSummaryForResponse?.importQuestionsUsed) || 0;
        importLimitPerMonth = usageSummaryForResponse?.importQuestionsLimit ?? null;
        updatedImportUsage =
          importedQuestionCount > 0 ? importsUsedBefore + importUsageIncrement : importsUsedBefore;
        remainingImports =
          importLimitPerMonth === null
            ? null
            : Math.max((Number(importLimitPerMonth) || 0) - Number(updatedImportUsage || 0), 0);
      }

      const responseQuestions = Array.isArray(importedQuestions)
        ? importedQuestions.map((question) => {
            const questionFormat =
              normalizeQuestionFormat({
                ...question,
                questionText: question?.questionText || question?.question_text || '',
              }) || '';

            return {
              ...question,
              questionFormat,
              question_type: questionFormat,
            };
          })
        : [];

      if (process.env.NODE_ENV === 'development') {
        console.log('[question-import-debug] DETECTED TOTAL:', detectedQuestionCount);
        responseQuestions.forEach((question, index) => {
          console.log(
            `[question-import-debug] PREVIEW Q${index + 1}: questionType=${question?.questionType || ''} questionFormat=${question?.questionFormat || ''} hasImage=${Boolean(question?.imageUrl || question?.image_path || question?.generatedImage || question?.generated_image)}`
          );
        });
      }

      return res.json(
        buildImportSuccessPayload({
          questions: responseQuestions,
          detectedCount: detectedQuestionCount,
          importReport: {
            ...(imageAttachmentResult?.report || {}),
            ...extractionReport,
          },
          importLimitPerMonth,
          updatedImportUsage,
          remainingImports,
          examQuestionCount: responseExamQuestionCount,
          maxQuestionsPerExam: responseMaxQuestionsPerExam,
          partialImportWarning,
        })
      );
    } catch (error) {
      if (error?.statusCode) {
        return res.status(error.statusCode).json(buildImportFailurePayload(error.message, {
          code: error.code || 'IMPORT_FAILED',
          importReport: error.importReport || {},
        }));
      }
      console.error('[import-questions] unexpected error:', error);
      return res
        .status(500)
        .json(buildImportFailurePayload(error?.message || IMPORT_GENERIC_FAILURE_MESSAGE));
    }
  }
);

// ---------------------------------------------------------------------
// Source-Grounded AI Question Generation — context source ingestion.
// Gated behind the SOURCE_GROUNDED_GENERATION capability (UNRELEASED at
// introduction, see services/tenantFeatureService.js), so these routes
// exist in production but return 403 for every tenant until the platform
// capability is deliberately flipped to BETA/RELEASED.
// ---------------------------------------------------------------------

router.post(
  '/context-sources',
  uploadRateLimiter,
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  requireTenantFeature('SOURCE_GROUNDED_GENERATION'),
  enforceContextSourceLimit,
  contextSourceUpload.single('file'),
  handleMulterUploadError,
  // nullable/checkFalsy: the client sends contextSetId only in the
  // uploaded-ContextSet flow; the Content Library flow legitimately has none
  // and may serialize it as null/''. Plain .optional() only skips
  // `undefined`, so those tripped isMongoId() with "Invalid contextSetId".
  [body('contextSetId').optional({ nullable: true, checkFalsy: true }).isMongoId().withMessage('Invalid contextSetId')],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

      const tenantId = req.user.tenantId;
      const contextSet = await getOrCreateContextSet({
        tenantId,
        userId: req.user._id,
        contextSetId: req.body.contextSetId,
      });

      // Source-count cap: authoritative check, done server-side against the
      // real count before any parse/embed work — never trust a client-side
      // count (master prompt §5, §27). Platform default, Super-Admin-overridable per tenant.
      const [existingCount, tenantForSourceCap] = await Promise.all([
        ContextSource.countDocuments({ tenantId, contextSetId: contextSet._id }),
        Tenant.findById(tenantId).select('subscription.customLimits').lean(),
      ]);
      const maxContextSources = resolveTenantMaxContextSources(tenantForSourceCap);
      if (existingCount >= maxContextSources) {
        return res.status(400).json({
          error: `A generation session may include at most ${maxContextSources} sources.`,
          code: 'MAX_CONTEXT_SOURCES_EXCEEDED',
        });
      }

      const source = await ingestFileSource({
        tenantId,
        userId: req.user._id,
        contextSetId: contextSet._id,
        file: req.file,
      });

      return res.status(source.status === 'READY' ? 201 : 200).json({
        contextSetId: contextSet._id,
        source,
      });
    } catch (error) {
      if (error?.code === 'SOURCE_CAP_EXCEEDED') {
        return res.status(400).json({ error: error.message });
      }
      next(error);
    }
  }
);

// Browser display counts are diagnostic observations, never input to quota,
// authorization or result selection. Keeping them separately prevents the
// durable run's count chain from ending in permanently-null client fields
// while retaining the server's final payload as the only authoritative count.
router.post(
  '/question-generation-jobs/:runId/client-telemetry',
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  async (req, res, next) => {
    try {
      const run = await AIGenerationRun.findOne({ _id: req.params.runId, tenantId: req.user.tenantId });
      if (!run || !canReadGenerationRun(req.user, run)) return res.status(404).json({ error: 'Generation job not found.' });
      if (!isTerminalQuestionGenerationRunStatus(run.status)) {
        return res.status(409).json({ error: 'Client display telemetry can be recorded only after generation settles.', code: 'GENERATION_NOT_TERMINAL' });
      }
      const received = Number(req.body?.frontendReceivedCount);
      const displayed = Number(req.body?.frontendDisplayedCount);
      const valid = (value) => Number.isInteger(value) && value >= 0 && value <= Math.max(Number(run.requestedCount) || 0, Number(run.acceptedCount) || 0);
      if (!valid(received) || !valid(displayed)) {
        return res.status(422).json({
          error: 'Frontend question counts must be non-negative integers within this run\'s requested count.',
          code: 'INVALID_CLIENT_COUNT_TELEMETRY',
        });
      }
      run.performance = {
        ...(run.performance || {}),
        countTelemetry: {
          ...(run.performance?.countTelemetry || {}),
          frontendReceivedCount: received,
          frontendDisplayedCount: displayed,
          clientReportedAt: new Date().toISOString(),
        },
      };
      run.markModified('performance');
      await run.save();
      return res.json({
        runId: run._id,
        frontendReceivedCount: received,
        frontendDisplayedCount: displayed,
      });
    } catch (error) {
      return next(error);
    }
  },
);

router.post(
  '/context-sources/url',
  uploadRateLimiter,
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  requireTenantFeature('SOURCE_GROUNDED_GENERATION'),
  enforceContextSourceLimit,
  [
    body('url').isURL({ protocols: ['http', 'https'], require_protocol: true }).withMessage('A valid http(s) URL is required'),
    body('contextSetId').optional({ nullable: true, checkFalsy: true }).isMongoId().withMessage('Invalid contextSetId'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

      const tenantId = req.user.tenantId;
      const contextSet = await getOrCreateContextSet({
        tenantId,
        userId: req.user._id,
        contextSetId: req.body.contextSetId,
      });

      const [existingCount, tenantForSourceCap] = await Promise.all([
        ContextSource.countDocuments({ tenantId, contextSetId: contextSet._id }),
        Tenant.findById(tenantId).select('subscription.customLimits').lean(),
      ]);
      const maxContextSources = resolveTenantMaxContextSources(tenantForSourceCap);
      if (existingCount >= maxContextSources) {
        return res.status(400).json({
          error: `A generation session may include at most ${maxContextSources} sources.`,
          code: 'MAX_CONTEXT_SOURCES_EXCEEDED',
        });
      }

      const source = await ingestUrlSource({
        tenantId,
        userId: req.user._id,
        contextSetId: contextSet._id,
        url: req.body.url,
      });

      return res.status(source.status === 'READY' ? 201 : 200).json({
        contextSetId: contextSet._id,
        source,
      });
    } catch (error) {
      if (error?.code === 'SOURCE_CAP_EXCEEDED') {
        return res.status(400).json({ error: error.message });
      }
      next(error);
    }
  }
);

router.get(
  '/context-sources',
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  requireTenantFeature('SOURCE_GROUNDED_GENERATION'),
  async (req, res, next) => {
    try {
      const tenantId = req.user.tenantId;
      const { contextSetId } = req.query;
      const filter = { tenantId };
      if (contextSetId) filter.contextSetId = contextSetId;
      // Never returns chunk text/embeddings — only status metadata for the
      // source-selection UI (master prompt §17: no internal chunk IDs
      // exposed to the frontend).
      const sources = await ContextSource.find(filter)
        .select('sourceType originalFilename sourceUrl status failureReason errorCode sourceProvider chunkCount extractedCharCount createdAt')
        .sort({ createdAt: -1 })
        .lean();
      return res.json({ sources });
    } catch (error) {
      next(error);
    }
  }
);

router.delete(
  '/context-sources/:id',
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  requireTenantFeature('SOURCE_GROUNDED_GENERATION'),
  async (req, res, next) => {
    try {
      const tenantId = req.user.tenantId;
      // tenantId baked directly into the filter — never fetch-then-check.
      const deleted = await ContextSource.findOneAndDelete({ _id: req.params.id, tenantId });
      if (!deleted) return res.status(404).json({ error: 'Source not found.' });
      await ContextChunk.deleteMany({ tenantId, sourceId: deleted._id });
      await ContextSet.updateOne(
        { _id: deleted.contextSetId, tenantId },
        { $inc: { sourceCount: -1 } }
      );
      return res.json({ success: true });
    } catch (error) {
      next(error);
    }
  }
);

export const generationValidationRules = [
    // Topic is required for STANDARD generation but optional for
    // Source-Grounded generation (master prompt §15/§24/§41) — the
    // uploaded/linked source material itself is sufficient context there,
    // so forcing a Topic just to satisfy validation would be an
    // artificial requirement that previously blocked legitimate
    // "generate broadly from this document" requests.
    body('topic')
      .trim()
      .custom((value, { req }) => {
        const isSourceGroundedRequest =
          String(req.body?.generationMode || '').toUpperCase() === 'SOURCE_GROUNDED';
        if (!isSourceGroundedRequest && !value) {
          throw new Error('Topic/Domain is required');
        }
        return true;
      }),
    body('instructions').optional().isString().withMessage('Instructions must be a string'),
    body('count').isInt({ min: 1, max: 50 }).withMessage('Count must be between 1 and 50'),
    body('difficulty').isIn(['easy', 'medium', 'hard', 'ultra_hard']).withMessage('Invalid difficulty'),
    body('questionTypes').isArray().withMessage('Question types must be an array'),
    body('questionTypeDistribution').optional().isArray().withMessage('Question type distribution must be an array'),
    body('sourceStimulus').optional().isObject({ strict: true }).withMessage('sourceStimulus must be an object'),
    body('questionSorting').optional().isIn(['MIX_ALL', 'GROUP_BY_TYPE', 'ALTERNATING', 'CUSTOM']).withMessage('Invalid question sorting'),
    body('questionSortPattern').optional().isArray().withMessage('Question sort pattern must be an array'),
    body('enableImageQuestions').optional().isBoolean().withMessage('enableImageQuestions must be boolean'),
    body('imageQuestionCount').optional().isInt({ min: 0, max: 50 }).withMessage('imageQuestionCount must be between 0 and 50'),
    body('imageQuestionRatio').optional().isFloat({ min: 0, max: 100 }).withMessage('imageQuestionRatio must be between 0 and 100'),
    body('imageQuestionPerCount').optional().isInt({ min: 1, max: 50 }).withMessage('imageQuestionPerCount must be between 1 and 50'),
    body('imageQuestionsPerImage').optional().isInt({ min: 1, max: 50 }).withMessage('imageQuestionsPerImage must be between 1 and 50'),
    body('questionsPerParagraph').optional().isInt({ min: 1, max: 50 }).withMessage('questionsPerParagraph must be between 1 and 50'),
    body('scenarioQuestionTypes').optional().isArray().withMessage('scenarioQuestionTypes must be an array'),
    body('imageQuestionMode').optional().isIn(['percentage', 'per_count']).withMessage('Invalid imageQuestionMode'),
    body('imageQuestionTypes').optional().isArray().withMessage('imageQuestionTypes must be an array'),
    body('generationMode').optional().isIn(['STANDARD', 'SOURCE_GROUNDED']).withMessage('Invalid generationMode'),
    // `null` is the legacy/current UI representation of Automatic. Treat it
    // exactly like an omitted field; a real custom target must still be a
    // plain object and is revalidated below for LOT/MOT/HOT totals.
    body('cognitiveDemandDistribution').optional({ nullable: true }).isObject({ strict: true }).withMessage('cognitiveDemandDistribution must be an object'),
    // nullable/checkFalsy: the Content Library flow selects libraryResourceIds
    // and has no ContextSet, so the client legitimately sends no contextSetId
    // (or a null/'' from older serialization). Plain .optional() only skips
    // `undefined`, which is what surfaced as "Invalid contextSetId".
    body('contextSetId').optional({ nullable: true, checkFalsy: true }).isMongoId().withMessage('Invalid contextSetId'),
    body('contextSourceIds').optional().isArray({ max: 10 }).withMessage('contextSourceIds must be an array of at most 10 items'),
    body('contextSourceIds.*').optional().isMongoId().withMessage('Invalid contextSourceIds entry'),
    body('libraryResourceIds').optional().isArray({ max: 10 }).withMessage('libraryResourceIds must be an array of at most 10 items'),
    body('libraryResourceIds.*').optional().isMongoId().withMessage('Invalid libraryResourceIds entry'),
  ];

// Kept exportable for the durable job executor.  The same authoritative
// validation/generation path serves legacy synchronous clients and queued
// source-grounded requests, avoiding a second generation implementation.
export const generateQuestionsController = async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const {
        topic,
        instructions,
        count,
        difficulty,
        questionTypes,
        questionTypeDistribution, // NEW: Array of { type, count } objects for specific distribution
        questionSorting,
        questionSortPattern,
        duration,
        uploadedContent,
        examTitle,
        examDescription,
        existingQuestions, // Array of existing question texts to avoid duplicates
        enableImageQuestions,
        imageQuestionCount,
        imageQuestionRatio,
        imageQuestionPerCount,
        imageQuestionsPerImage,
        questionsPerParagraph,
        scenarioQuestionTypes,
        imageQuestionMode,
        imageQuestionTypes,
        generationMode,
        contextSetId,
        contextSourceIds,
        libraryResourceIds,
        contextMode,
        sourceStimulus,
        cognitiveDemandDistribution: requestedCognitiveDemandDistribution,
      } = req.body;
      // Quick Assessment is intentionally independent of academic framework
      // policy. Older saved browser drafts can retain a resolved specification
      // after switching modes, so ignore that stale client state here.
      const creationMode = String(req.body?.creationMode || '').toUpperCase();
      const isQuickAssessment = creationMode === 'QUICK';
      const suppliedSpecification = isQuickAssessment ? null : (req.body?.resolvedSpecification || null);
      let governedSpecification = null;
      if (!isQuickAssessment && (suppliedSpecification || req.body?.assessmentPurpose || req.body?.frameworkId || req.body?.frameworkVersionId)) {
        const specificationContext = suppliedSpecification?.academicContext || req.body?.academicContext || {};
        governedSpecification = await resolveAssessmentSpecification({
          tenantId: req.user.tenantId,
          purpose: req.body?.assessmentPurpose || suppliedSpecification?.purpose || 'OF',
          assessmentType: req.body?.assessmentType || suppliedSpecification?.assessmentType || 'QUIZ',
          academicContext: specificationContext,
          frameworkId: req.body?.frameworkId || suppliedSpecification?.framework?.id || null,
          frameworkVersionId: req.body?.frameworkVersionId || suppliedSpecification?.frameworkVersion?.id || null,
          creatorOverrides: req.body?.creatorOverrides || {},
        });
        // Framework question types guide recommendations; they are not a
        // hidden allow-list. Canonical registry shape checks and active
        // feature/capability gates remain authoritative for technical
        // compatibility.
      }

      // Cognitive demand (Blueprint section 4B): an Academic framework's
      // approved target remains authoritative. If it does not declare one,
      // Academic Assessment receives the application-owned automatic
      // 30/40/30 target. Quick stays optional; unlabeled legacy callers keep
      // their prior no-target behavior.
      const effectiveCognitiveDemandDistribution = resolveEffectiveCognitiveDemandDistribution({
        creationMode,
        requestedDistribution: requestedCognitiveDemandDistribution,
        frameworkDistribution: governedSpecification?.specification?.cognitiveDemandDistribution || null,
      });
      const effectiveCognitiveDemandMapping = resolveCognitiveDemandMapping({
        cognitiveDemandMapping: isQuickAssessment
          ? null
          : governedSpecification?.specification?.cognitiveDemandMapping,
      });
      if (effectiveCognitiveDemandDistribution) {
        const distributionCheck = validateCognitiveDemandDistribution(effectiveCognitiveDemandDistribution);
        if (!distributionCheck.valid) {
          return res.status(400).json({ error: `Invalid cognitive demand distribution: ${distributionCheck.error}` });
        }
      }

      const isSourceGrounded = resolveGenerationStrategy({ generationMode }) === 'SOURCE_GROUNDED'
        || [CONTEXT_MODES.AUTO_CONTEXT, CONTEXT_MODES.SELECTED_CONTEXT, CONTEXT_MODES.STRICT_SOURCE].includes(String(contextMode || '').toUpperCase());
      let sourceStimulusPlan = { enabled: false };
      try {
        sourceStimulusPlan = normalizeSourceStimulusPlan({ sourceStimulus, targetCount: count });
        if (sourceStimulusPlan.enabled && !isSourceGrounded) {
          throw new SourceStimulusPlanError('A shared source passage is available only in Source-Grounded generation.');
        }
      } catch (stimulusError) {
        if (stimulusError instanceof SourceStimulusPlanError) {
          return res.status(stimulusError.statusCode).json({ error: stimulusError.message, code: stimulusError.code });
        }
        throw stimulusError;
      }
      const effectivePlanType = await resolveUserEffectivePlanType(req.user);

      let orchestratedContext = null;
      const normalizedContextMode = String(contextMode || CONTEXT_MODES.STANDARD).toUpperCase();
      if (normalizedContextMode !== CONTEXT_MODES.STANDARD) {
        try {
          if (req.generationRun) {
            await updateGenerationRunStage(req.generationRun, 'RETRIEVING_SOURCES', 'Finding relevant evidence');
          }
          orchestratedContext = await buildGenerationContext({
            user: req.user,
            creationMode: req.body.creationMode || 'STANDARD',
            academicContext: req.body.academicContext || governedSpecification?.academicContext || {},
            assessmentPurpose: req.body.assessmentPurpose || governedSpecification?.purpose || null,
            resolvedSpecification: governedSpecification?.specification || suppliedSpecification || null,
            topic,
            questionBlueprint: { questionTypes },
            selectedLibraryResourceIds: libraryResourceIds,
            selectedContextSourceIds: contextSourceIds,
            contextMode: normalizedContextMode,
            creatorInstructions: instructions,
            instructions,
            deferEvidenceRetrieval: isSourceGrounded,
          });
        } catch (contextError) {
          if (contextError instanceof InsufficientContextError) {
            return res.status(400).json({ error: contextError.message, code: contextError.code });
          }
          throw contextError;
        }
      }

      // Source-Grounded AI Question Generation — feature-flag + tenant-
      // ownership validation. This check is inline because it depends on
      // request-body generationMode.
      let verifiedContextSourceIds = [];
      let sourceAuthorizationMs = 0;
      const sourceAuthorizationStartedAt = Date.now();
      if (isSourceGrounded) {
        const capability = await resolveTenantFeature(req.user.tenantId, 'SOURCE_GROUNDED_GENERATION');
        if (!capability?.effectiveEnabled) {
          return res.status(403).json({ error: 'Source-Grounded AI generation is not enabled for this tenant.' });
        }
        const requestedSourceIds = Array.isArray(contextSourceIds) ? contextSourceIds : [];
        const requestedLibraryResourceIds = Array.isArray(libraryResourceIds) ? libraryResourceIds : [];
        const orchestratedSourceIds = orchestratedContext?.selectedContextSourceIds || [];
        const orchestratedLibraryIds = orchestratedContext?.selectedLibraryResourceIds || [];
        if (requestedSourceIds.length === 0 && requestedLibraryResourceIds.length === 0 && orchestratedSourceIds.length === 0) {
          return res.status(400).json({ error: 'At least one content library resource or source must be selected for Source-Grounded generation.' });
        }
        let resolvedFromLibrary = [];
        const libraryIdsToResolve = orchestratedLibraryIds.length ? orchestratedLibraryIds : requestedLibraryResourceIds;
        if (libraryIdsToResolve.length) {
          try {
            resolvedFromLibrary = await resolveLibraryResourcesToContextSourceIds(req.user, libraryIdsToResolve);
          } catch (resolveError) {
            if (resolveError instanceof ContentLibraryError) {
              return res.status(resolveError.status).json({ error: resolveError.message, code: resolveError.code });
            }
            throw resolveError;
          }
        }
        const mergedSourceIds = [...new Set([
          ...requestedSourceIds.map(String),
          ...resolvedFromLibrary.map(String),
          ...orchestratedSourceIds.map(String),
        ])];
        // Platform default (sourceGroundedConfig.MAX_CONTEXT_SOURCES_PER_SET),
        // Super-Admin-overridable per tenant — see resolveTenantMaxContextSources.
        // A LibraryResource can bundle many files, so this can be exceeded even
        // when the creator picked only one resource/AUTO_CONTEXT selection.
        const tenantForSourceCap = await Tenant.findById(req.user.tenantId).select('subscription.customLimits').lean();
        const maxContextSources = resolveTenantMaxContextSources(tenantForSourceCap);
        if (mergedSourceIds.length > maxContextSources) {
          return res.status(400).json({
            error: `At most ${maxContextSources} context sources may be selected for Source-Grounded generation.`,
            code: 'MAX_CONTEXT_SOURCES_EXCEEDED',
          });
        }
        // The exact tenant-isolation / IDOR guard: every requested source
        // ID must belong to THIS tenant and be READY. A cross-tenant or
        // unknown ID silently fails this count-equality check rather than
        // ever being fetched/compared after the fact.
        const readyOwnedSources = await ContextSource.find(
          buildTenantOwnedSourceFilter({
            tenantId: req.user.tenantId,
            sourceIds: mergedSourceIds,
            status: 'READY',
          })
        ).select('createdBy isLibraryItem visibility academicScope libraryResourceId').lean();
        if (readyOwnedSources.length !== mergedSourceIds.length) {
          return res.status(403).json({
            error: 'One or more selected sources are unavailable, still processing, or do not belong to this tenant.',
          });
        }
        // Content Library authorization (Part S): a source another user
        // uploaded must fall within this requester's own academic
        // visibility (or be a SHARED, unscoped library item) — never
        // trusted just because it passed the tenant/READY check above.
        try {
          await assertContentSourcesSelectable(req.user, readyOwnedSources);
        } catch (scopeError) {
          if (scopeError instanceof ContentLibraryError) {
            return res.status(scopeError.status).json({ error: scopeError.message });
          }
          throw scopeError;
        }
        verifiedContextSourceIds = mergedSourceIds;
        sourceAuthorizationMs = Date.now() - sourceAuthorizationStartedAt;
      }

      const normalizedDistribution = Array.isArray(questionTypeDistribution)
        ? questionTypeDistribution.map((item) => ({
          type: normalizeAiQuestionType(item?.type),
          count: toNonNegativeInt(item?.count, 0),
        })).filter((item) => item.type && item.count > 0)
        : [];
      const normalizedRequestedTypes = Array.isArray(questionTypes)
        ? questionTypes.map(normalizeAiQuestionType).filter(Boolean)
        : [];
      if (
        Array.isArray(questionTypes) &&
        normalizedRequestedTypes.length !== questionTypes.length
      ) {
        return res.status(400).json({
          error: 'One or more requested question types are invalid.',
        });
      }
      if (sourceStimulusPlan.enabled) {
        try {
          assertSourceStimulusResponseTypes(normalizedRequestedTypes);
        } catch (stimulusError) {
          return res.status(stimulusError.statusCode || 400).json({ error: stimulusError.message, code: stimulusError.code });
        }
      }
      if (Array.isArray(questionTypeDistribution) && questionTypeDistribution.length > 0) {
        if (normalizedDistribution.length !== questionTypeDistribution.length) {
          return res.status(400).json({
            error: 'One or more question-type distribution entries are invalid.',
          });
        }
        const distributionTotal = normalizedDistribution.reduce(
          (sum, item) => sum + item.count,
          0
        );
        if (distributionTotal !== toNonNegativeInt(count, 0)) {
          return res.status(400).json({
            error: `Question type distribution totals ${distributionTotal}; it must equal the requested count ${count}.`,
          });
        }
        const unexpectedDistributionType = normalizedDistribution.find(
          (item) => !normalizedRequestedTypes.includes(item.type)
        );
        if (unexpectedDistributionType) {
          return res.status(400).json({
            error: `Question type ${unexpectedDistributionType.type} is present in the distribution but not in questionTypes.`,
          });
        }
      }
      const providerQuestionCount = toNonNegativeInt(count, 0);

      // AI-generated image questions — platform-wide kill switch (master
      // prompt §36-37, Rule 10). Checked for EVERY plan, not only free:
      // this supersedes the previous free-plan-only ad-hoc block, because
      // AI_IMAGE_QUESTION_GENERATION defaults UNRELEASED for every tenant
      // regardless of plan tier (see services/tenantFeatureService.js).
      // Manually authored image questions on existing exams are entirely
      // unaffected — this only ever gates a call that would invoke the AI
      // image-generation provider.
      const imageGenerationRequested =
        enableImageQuestions === true || toNonNegativeInt(imageQuestionCount, 0) > 0;
      if (imageGenerationRequested) {
        const imageGate = await assertImageGenerationAllowed({
          tenantId: req.user?.tenantId,
          effectivePlanType,
          featureOverrides: req.user?.subscriptionCustomFeatures || null,
        });
        if (!imageGate.allowed) {
          return sendPlanRestriction(res, imageGate.reason || FREE_PLAN_MESSAGES.QUESTION_TYPE_LOCKED);
        }
      }

      // Source-Grounded image questions are out of scope for this initial
      // pass (grounding an AI-generated diagram/image in retrieved source
      // text is a separate, larger feature) — reject explicitly rather
      // than silently mishandling the request. Since
      // AI_IMAGE_QUESTION_GENERATION is UNRELEASED platform-wide anyway,
      // this branch is presently unreachable for any tenant regardless.
      if (isSourceGrounded && imageGenerationRequested) {
        return res.status(400).json({
          error: 'AI-generated image questions are not supported in Source-Grounded generation mode.',
        });
      }

      if (isFreePlan(effectivePlanType)) {
        const normalizeList = (list) =>
          Array.isArray(list) ? list.map(normalizeAiQuestionType).filter(Boolean) : [];
        const normalizedQuestionTypes = normalizeList(questionTypes);
        const includesParagraphType = normalizedQuestionTypes.includes('PARAGRAPH');
        const normalizedScenarioTypes = includesParagraphType
          ? normalizeList(scenarioQuestionTypes)
          : [];

        const allTypes = [
          ...normalizedQuestionTypes,
          ...normalizedScenarioTypes,
        ];
        const disallowed = allTypes.find((type) => !FREE_PLAN_ALLOWED_AI_TYPES.has(type));
        if (disallowed) {
          const message =
            disallowed === 'CODING'
              ? 'Upgrade to Pro to generate coding questions'
              : WRITING_AI_TYPES.has(disallowed)
                ? FREE_PLAN_MESSAGES.WRITING_AI_LOCKED
                : FREE_PLAN_AI_TYPE_LOCKED_MESSAGE;
          return sendPlanRestriction(res, message);
        }
      }

      const tenantId = req.user?.tenantId || null;
      const requestedQuestionCount = providerQuestionCount;
      if (tenantId && requestedQuestionCount > 0) {
        const usageSummary = await resolveTenantAiUsageSummary({
          tenantId,
          effectivePlanType,
        });
        const monthlyAiQuestionLimit = usageSummary.aiQuestionsLimit;

        if (monthlyAiQuestionLimit !== null) {
          const aiQuestionsUsed = Number(usageSummary.aiQuestionsUsed) || 0;
          const wouldUse = aiQuestionsUsed + requestedQuestionCount;

          if (wouldUse > monthlyAiQuestionLimit) {
            const remaining = Math.max(monthlyAiQuestionLimit - aiQuestionsUsed, 0);
            return sendPlanRestriction(
              res,
              buildAiQuestionLimitMessage(effectivePlanType, monthlyAiQuestionLimit),
              {
                code: 'LIMIT_EXCEEDED',
                usage: {
                  aiQuestions: {
                    used: aiQuestionsUsed,
                    requested: requestedQuestionCount,
                    remaining,
                    limit: monthlyAiQuestionLimit,
                  },
                  period: {
                    type: 'month',
                    start: usageSummary.period?.start || null,
                    end: usageSummary.period?.end || null,
                  },
                },
                ...(String(req.user?.role || '').trim().toUpperCase() === 'TENANT_ADMIN'
                  ? {
                      requestCredits: {
                        enabled: true,
                        type: CREDIT_REQUEST_TYPES.AI,
                      },
                    }
                  : {}),
              }
            );
          }
        }
      }

      // Store tenant metadata for AI generation tracking
      const aiMetadata = {
        tenantId,
        inputSource: uploadedContent ? 'DETAILED_CONTENT' : 'TOPIC_ONLY',
        generatedBy: req.user._id,
        generatedAt: new Date(),
      };

      // The application, rather than the model, owns the exact paper shape.
      // Build all requested slots before a provider call, then construct one
      // tenant-authorized EvidencePlan shared by every type family, shard and
      // targeted retry.  READY sources are never re-downloaded, parsed,
      // chunked or document-embedded on this path.
      let slotPlan = null;
      let scalableEvidence = null;
      let evidencePlanSummary = null;
      if (isSourceGrounded && providerQuestionCount > 0) {
        slotPlan = planQuestionSlots({
          targetCount: providerQuestionCount,
          questionTypes: normalizedRequestedTypes,
          questionTypeDistribution: normalizedDistribution,
          difficulty,
          cognitiveTargetsByQuestionType: effectiveCognitiveDemandMapping || {},
          sourceStimulus: sourceStimulusPlan,
        });
        // A continuation is constructed server-side from a prior PARTIAL
        // run. It retains the original immutable slot identity/type/order so
        // "Generate remaining" cannot regenerate accepted slots or quietly
        // change the requested distribution.
        const continuationSlots = req.generationRun?.continuation?.slots;
        if (Array.isArray(continuationSlots) && continuationSlots.length === providerQuestionCount) {
          slotPlan = {
            ...slotPlan,
            slots: continuationSlots.map((slot) => ({ ...slot })),
          };
        }
        if (req.generationRun) {
          await updateGenerationRunStage(req.generationRun, 'RETRIEVING_SOURCES', 'Building reusable source evidence plan');
        }
        try {
          const inheritedPlan = req.generationRun?.evidencePlanSnapshot;
          const inheritedSourceIds = [...new Set((inheritedPlan?.authorizedSourceIds || []).map(String))].sort();
          const currentSourceIds = [...new Set(verifiedContextSourceIds.map(String))].sort();
          const canTryInheritedPlan = inheritedPlan
            && inheritedSourceIds.length === currentSourceIds.length
            && inheritedSourceIds.every((id, index) => id === currentSourceIds[index]);
          if (canTryInheritedPlan) {
            const currentVersion = await sourceVersionFingerprint({ tenantId, sourceIds: verifiedContextSourceIds });
            const materialized = currentVersion.fingerprint === inheritedPlan.sourceVersionFingerprint
              ? await materializeEvidencePlan({ tenantId, plan: inheritedPlan })
              : null;
            if (materialized && !materialized.missingChunkIds.length) {
              const bundleIdBySlotId = new Map(
                (inheritedPlan.bundles || []).flatMap((bundle) => {
                  const slotIds = Array.isArray(bundle?.slotIds) && bundle.slotIds.length
                    ? bundle.slotIds
                    : [bundle?.slotId];
                  return slotIds.filter(Boolean).map((slotId) => [String(slotId), bundle.evidenceBundleId]);
                })
              );
              // Continuation slots are rebuilt from the immutable original
              // request. Reattach their pre-approved bundle IDs only after
              // both the source set and the source-version fingerprint match.
              // If either check fails, the normal planner below assigns a
              // fresh evidence plan for exactly these missing slots.
              slotPlan.slots = slotPlan.slots.map((slot) => ({
                ...slot,
                evidenceBundleId: bundleIdBySlotId.get(String(slot.slotId)) || slot.evidenceBundleId || null,
              }));
              scalableEvidence = {
                plan: inheritedPlan,
                ...materialized,
                metrics: {
                  cacheStatus: 'CONTINUATION_REUSE', cacheHit: true,
                  sourceAuthorizationMs: 0, sourceDiscoveryMs: 0, queryEmbeddingMs: 0,
                  evidencePlanningMs: 0, retrievalMs: 0, embeddingCalls: 0,
                  retrievalCalls: 0, retrievalRefreshCount: 0,
                },
              };
            }
          }
          if (!scalableEvidence) {
            scalableEvidence = await getOrCreateEvidencePlan({
              tenantId,
              userId: req.user._id,
              sourceIds: verifiedContextSourceIds,
              topic,
              instructions: instructions || examDescription || '',
              slots: slotPlan.slots,
              academicContext: req.body.academicContext || governedSpecification?.academicContext || {},
              frameworkContext: governedSpecification?.specification?.framework || suppliedSpecification?.framework || {},
            });
          }
          evidencePlanSummary = summarizeScalableEvidencePlan(scalableEvidence.plan);
        } catch (evidenceError) {
          if (normalizedContextMode === CONTEXT_MODES.STRICT_SOURCE) throw evidenceError;
          // Preserve the existing non-strict selected/auto-context contract:
          // an evidence service outage cannot be mislabeled as grounded
          // output, but may produce an honestly labelled standard top-up.
          console.error('[source-grounded] evidence planning failed; no grounded slots will be accepted:', evidenceError?.message);
          scalableEvidence = {
            plan: { planId: null, bundles: slotPlan.slots.map((slot) => ({ evidenceBundleId: slot.evidenceBundleId, slotId: slot.slotId, chunkIds: [] })) },
            chunks: [],
            chunksById: new Map(),
            metrics: { cacheStatus: 'ERROR', cacheHit: false, sourceDiscoveryMs: 0, queryEmbeddingMs: 0, evidencePlanningMs: 0, retrievalMs: 0, embeddingCalls: 0, retrievalCalls: 0, retrievalRefreshCount: 0 },
          };
        }
      }

      // Source-grounded generation never falls through to the unconstrained
      // general-knowledge path below.
      let providerQuestions = [];
      let sourceGroundedRun = null;
      let sourceGroundedDiagnostics = null;
      let standardGenerationMetrics = null;
      if (isSourceGrounded && providerQuestionCount > 0) {
        sourceGroundedRun = req.generationRun || await AIGenerationRun.create({
          tenantId,
          userId: req.user._id,
          generationMode: 'SOURCE_GROUNDED',
          contextSetId: contextSetId || null,
          requestedSourceIds: verifiedContextSourceIds,
          requestedCount: providerQuestionCount,
          status: 'RUNNING',
          evidencePlanSummary: evidencePlanSummary || undefined,
        });
        if (req.generationRun) {
          sourceGroundedRun.attemptCount = (sourceGroundedRun.attemptCount || 0) + 1;
          // The snapshot carries only tenant-authorized source/chunk IDs,
          // hashes and bundle topology. It enables a later exact-slot
          // continuation without retaining source text in the job record.
          sourceGroundedRun.evidencePlanSnapshot = scalableEvidence?.plan || undefined;
          await sourceGroundedRun.save();
        }

        // STRICT_SOURCE keeps the original anti-fallback contract: report the
        // exact shortfall rather than supplementing with general knowledge.
        // SELECTED_CONTEXT / AUTO_CONTEXT may offer clearly-labelled AI
        // supplements, but never generic local templates or a fabricated
        // count. Strict Source always returns only verified material.
        const isStrictSource = normalizedContextMode === CONTEXT_MODES.STRICT_SOURCE;

        const memoryPolicy = governedSpecification?.specification?.rules?.memory
          ? mapFrameworkMemoryPolicy(governedSpecification.specification.rules.memory)
          : null;

        let groundedResult = null;
        let groundedQuestions = [];
        try {
          if (req.generationRun) {
            await updateGenerationRunStage(sourceGroundedRun, 'GENERATING', 'Generating questions from retrieved evidence');
          }
          groundedResult = await generatePlannedSourceGroundedQuestions({
            tenantId,
            userId: req.user._id,
            generationRunId: sourceGroundedRun._id,
            topic,
            instructions: instructions || examDescription || '',
            difficulty,
            examTitle,
            slotPlan,
            evidencePlan: scalableEvidence.plan,
            chunksById: scalableEvidence.chunksById,
            sourceIds: verifiedContextSourceIds,
            academicContext: req.body.academicContext || governedSpecification?.academicContext || {},
            frameworkContext: governedSpecification?.specification?.framework || suppliedSpecification?.framework || {},
            memoryPolicy,
            allowLowSupport: normalizedContextMode !== CONTEXT_MODES.STRICT_SOURCE,
            onStage: (stage, message) => updateGenerationRunStage(sourceGroundedRun, stage, message),
            onVerifiedBatch: async ({ questions, verifiedCount, requestedCount }) => {
              // Only questions that have passed deterministic/provider
              // grounding and novelty checks become durable partial results.
              // The browser receives no evidence text from this diagnostic
              // payload; any required candidate passage is represented only
              // by a ContextChunk ID and materialized on an authorized poll.
              sourceGroundedRun.verifiedCount = verifiedCount;
              sourceGroundedRun.partialResultPayload = {
                questions: toDurableVerifiedPartial(questions),
                sourceGrounded: { requestedCount, acceptedCount: verifiedCount, inProgress: true },
              };
              // Scale the real verified fraction into the VERIFYING_GROUNDING..
              // CHECKING_NOVELTY band (30-90) rather than 0-99 directly — a
              // fraction landing at, say, 50% must not make the bar itself jump
              // from 0 to 50 with nothing in between (see STAGE_PROGRESS_FLOOR
              // above). Math.max keeps it monotonic across retry passes.
              const verifiedFraction = Math.min(1, verifiedCount / Math.max(1, requestedCount));
              const scaledProgress = Math.round(
                STAGE_PROGRESS_FLOOR.VERIFYING_GROUNDING
                + verifiedFraction * (STAGE_PROGRESS_FLOOR.CHECKING_NOVELTY - STAGE_PROGRESS_FLOOR.VERIFYING_GROUNDING)
              );
              sourceGroundedRun.progress = Math.max(Number(sourceGroundedRun.progress) || 0, Math.min(89, scaledProgress));
              sourceGroundedRun.progressStage = 'VERIFYING_GROUNDING';
              sourceGroundedRun.progressMessage = `${verifiedCount} / ${requestedCount} verified`;
              await sourceGroundedRun.save();
            },
          });
          groundedQuestions = Array.isArray(groundedResult.questions) ? groundedResult.questions : [];
          if (sourceGroundedRun) {
            const metrics = groundedResult.metrics || {};
            sourceGroundedRun.performance = {
              ...(sourceGroundedRun.performance || {}),
              sourceCount: verifiedContextSourceIds.length,
              requestedQuestionCount: providerQuestionCount,
              retrievedChunkCount: scalableEvidence.chunks.length,
              evidencePlanId: scalableEvidence.plan.planId,
              evidencePlanCacheStatus: scalableEvidence.metrics.cacheStatus,
              evidencePlanCacheHit: scalableEvidence.metrics.cacheHit,
              sourceAuthorizationMs,
              sourceDiscoveryMs: scalableEvidence.metrics.sourceDiscoveryMs,
              queryEmbeddingMs: scalableEvidence.metrics.queryEmbeddingMs,
              evidencePlanningMs: scalableEvidence.metrics.evidencePlanningMs,
              retrievalMs: scalableEvidence.metrics.retrievalMs,
              // READY sources have already completed these ingestion stages;
              // recording explicit zeroes makes a regression (reprocessing
              // during generation) immediately visible in job diagnostics.
              ...readySourceFastPathMetrics(),
              ...metrics,
              embeddingCalls: (metrics.embeddingCalls || 0) + (scalableEvidence.metrics.embeddingCalls || 0),
              retrievalCalls: scalableEvidence.metrics.retrievalCalls || 0,
              retrievalRefreshCount: (metrics.retrievalRefreshCount || 0) + (scalableEvidence.metrics.retrievalRefreshCount || 0),
              generationProviderMs: metrics.providerGenerationMs || 0,
              generationMs: metrics.providerGenerationMs || 0,
              groundingMs: (metrics.groundingDeterministicMs || 0) + (metrics.groundingProviderMs || 0),
              embeddingMs: metrics.embeddingMs || 0,
              vectorSearchMs: scalableEvidence.metrics.retrievalMs || 0,
              llmMs: metrics.providerGenerationMs || 0,
              validationMs: (metrics.groundingDeterministicMs || 0) + (metrics.groundingProviderMs || 0),
              deduplicationMs: metrics.noveltyMs || 0,
            };
            await sourceGroundedRun.save();
          }
        } catch (groundedError) {
          const failureClass = classifyGenerationError(groundedError);
          // A TECHNICAL failure (invalid provider request / malformed strict
          // schema / provider misconfigured) is a code/config bug, not an
          // evidence gap. It must fail the run in EVERY source mode — never
          // "supplement from topic", which would only spend provider credits
          // to hide a programmer error — and it charges zero question quota.
          if (failureClass === GENERATION_FAILURE_CLASS.TECHNICAL) {
            sourceGroundedRun.status = 'FAILED';
            sourceGroundedRun.errorMessage = groundedError?.message || 'Source-grounded generation failed.';
            sourceGroundedRun.errorCode = groundedError?.code
              || generationErrorCodeFor(GENERATION_FAILURE_CLASS.TECHNICAL, groundedError);
            sourceGroundedRun.generatedCandidateCount = 0;
            sourceGroundedRun.completedAt = new Date();
            await sourceGroundedRun.save();
            const technicalError = new Error(
              'Question generation could not start because the AI generation service is misconfigured. No question quota was charged.',
            );
            technicalError.statusCode = 503;
            technicalError.code = sourceGroundedRun.errorCode;
            technicalError.classification = GENERATION_FAILURE_CLASS.TECHNICAL;
            throw technicalError;
          }
          if (isStrictSource) {
            sourceGroundedRun.status = 'FAILED';
            sourceGroundedRun.errorMessage = groundedError?.message || 'Source-grounded generation failed.';
            sourceGroundedRun.errorCode = generationErrorCodeFor(failureClass, groundedError);
            sourceGroundedRun.completedAt = new Date();
            await sourceGroundedRun.save();
            throw groundedError;
          }
          // Non-strict + a genuine source/evidence insufficiency (or a
          // transient blip): fall through to the honestly-labelled topic
          // top-up below so the request is still fulfilled.
          console.error('[source-grounded] grounded pass fell short (%s); supplementing from topic:', failureClass, groundedError?.message);
          groundedResult = null;
          groundedQuestions = [];
        }

        if (isStrictSource) {
          providerQuestions = groundedQuestions;
          sourceGroundedDiagnostics = {
            insufficientSourceMaterial: groundedResult.acceptedCount < providerQuestionCount,
            insufficientReason: groundedResult.acceptedCount < providerQuestionCount ? 'SOURCE_GROUNDED_SLOT_SHORTFALL' : null,
            dominantRejectionReason: Object.entries(groundedResult.rejectionReasons || {})
              .sort((left, right) => right[1] - left[1])[0]?.[0] || null,
            requestedCount: providerQuestionCount,
            acceptedCount: groundedResult.acceptedCount,
            rejectedCount: groundedResult.rejectedCount,
            rejectionReasons: groundedResult.rejectionReasons,
            attempts: groundedResult.metrics?.retryCount || 0,
            failureCategoryCounts: groundedResult.failureCategoryCounts || {},
            requestedDistribution: groundedResult.requestedDistribution,
            generatedDistribution: groundedResult.generatedDistribution,
            fulfilledDistribution: groundedResult.fulfilledDistribution || groundedResult.generatedDistribution,
            missingDistribution: groundedResult.missingDistribution || {},
            missingSlotIds: groundedResult.missingSlotIds,
            failedSlots: (groundedResult.metrics?.slotDiagnostics || [])
              .filter((slot) => slot.finalResult === 'FAILED')
              .map(({ slotId, questionType, difficulty, failureCategory, finalReason }) => ({
                slotId, questionType, difficulty, failureCategory, finalReason,
              })),
          };
          sourceGroundedRun.acceptedCount = groundedResult.acceptedCount;
          sourceGroundedRun.rejectedCount = groundedResult.rejectedCount;
          sourceGroundedRun.rejectionReasons = groundedResult.rejectionReasons;
          sourceGroundedRun.insufficientSourceMaterial = groundedResult.acceptedCount < providerQuestionCount;
          sourceGroundedRun.status =
            groundedResult.acceptedCount >= providerQuestionCount
              ? 'COMPLETED'
              : groundedResult.acceptedCount > 0
                ? QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS
                : 'FAILED';
          sourceGroundedRun.completedAt = new Date();
          await sourceGroundedRun.save();

          // A Strict Source shortfall is an honest successful partial result,
          // not a trigger for standard generation or a distribution rewrite.
        } else {
          const { shortfallDistribution, shortfallCount } = computeShortfallDistribution({
            requestedDistribution: normalizedDistribution,
            requestedCount: providerQuestionCount,
            generatedByType: groundedResult?.generatedDistribution || {},
            fallbackTypes: normalizedRequestedTypes,
          });

          let supplementQuestions = [];
          if (shortfallCount > 0 && canGenerateAiSupplement(normalizedContextMode)) {
            // Reuse the immutable EvidencePlan; a shortfall never causes a
            // second broad source query or a reread of the selected document.
            let referenceText = (scalableEvidence?.chunks || [])
              .map((chunk) => String(chunk?.text || '').trim())
              .filter(Boolean)
              .join('\n\n');

            const supplementResult = await generateStandardQuestionsInShards({
              targetCount: shortfallCount,
              topic,
              difficulty,
              questionTypes: shortfallDistribution.length
                ? shortfallDistribution.map((item) => item.type)
                : normalizedRequestedTypes,
              questionTypeDistribution: shortfallDistribution.length ? shortfallDistribution : undefined,
              uploadedContent: referenceText || uploadedContent || undefined,
              examTitle,
              examDescription,
              existingQuestions: [
                ...(Array.isArray(existingQuestions) ? existingQuestions : []),
                ...groundedQuestions.map((question) => question?.questionText).filter(Boolean),
              ],
              cognitiveDemandDistribution: effectiveCognitiveDemandDistribution,
              cognitiveDemandMapping: effectiveCognitiveDemandMapping,
              tenantId,
              userId: req.user?._id || null,
              metadata: aiMetadata,
              // Tag the supplement's provider calls with this run so their
              // tokens roll up to run telemetry and their usage rows are
              // excluded from the legacy usage-derived quota term — the
              // authoritative charge is the final delivered count on the run.
              generationRunId: sourceGroundedRun?._id || null,
              generationSubOperation: 'TOPIC_SUPPLEMENT',
              // Never enter aiService's local fallback templates here. If a
              // provider cannot return a sound supplement, the final payload
              // reports a shortfall rather than inventing an essay/story or
              // synthetic Scenario block from the broad topic.
            });
            supplementQuestions = supplementResult.questions;
          }

          providerQuestions = [...groundedQuestions, ...(Array.isArray(supplementQuestions) ? supplementQuestions : [])];
          const deliveredCount = providerQuestions.length;
          sourceGroundedDiagnostics = {
            // Never surfaced as a blocking error for SELECTED_CONTEXT /
            // AUTO_CONTEXT — kept for telemetry / the "View source evidence"
            // affordance only.
            fulfilled: deliveredCount >= providerQuestionCount,
            requestedCount: providerQuestionCount,
            acceptedCount: deliveredCount,
            groundedCount: groundedQuestions.length,
            supplementedCount: Array.isArray(supplementQuestions) ? supplementQuestions.length : 0,
            attempts: groundedResult?.metrics?.retryCount || 0,
            requestedDistribution: groundedResult?.requestedDistribution || {},
            generatedDistribution: groundedResult?.generatedDistribution || {},
            fulfilledDistribution: groundedResult?.fulfilledDistribution || groundedResult?.generatedDistribution || {},
            missingDistribution: groundedResult?.missingDistribution || {},
            rejectionReasons: groundedResult?.rejectionReasons || {},
            failureCategoryCounts: groundedResult?.failureCategoryCounts || {},
            failedSlots: (groundedResult?.metrics?.slotDiagnostics || [])
              .filter((slot) => slot.finalResult === 'FAILED')
              .map(({ slotId, questionType, difficulty, failureCategory, finalReason }) => ({
                slotId, questionType, difficulty, failureCategory, finalReason,
              })),
          };
          sourceGroundedRun.acceptedCount = groundedQuestions.length;
          sourceGroundedRun.supplementedCount = Array.isArray(supplementQuestions) ? supplementQuestions.length : 0;
          sourceGroundedRun.rejectedCount = groundedResult?.rejectedCount || 0;
          sourceGroundedRun.rejectionReasons = groundedResult?.rejectionReasons || {};
          sourceGroundedRun.insufficientSourceMaterial = false;
          sourceGroundedRun.status = deliveredCount >= providerQuestionCount
            ? 'COMPLETED'
            : deliveredCount > 0
              ? QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS
              : 'FAILED';
          sourceGroundedRun.completedAt = new Date();
          await sourceGroundedRun.save();
        }
      } else if (providerQuestionCount > 0) {
        const standardResult = await generateStandardQuestionsInShards({
          targetCount: providerQuestionCount,
          topic,
          difficulty,
          questionTypes: normalizedRequestedTypes,
          questionTypeDistribution: normalizedDistribution,
          questionSorting,
          questionSortPattern: Array.isArray(questionSortPattern) ? questionSortPattern : undefined,
          duration,
          uploadedContent,
          examTitle,
          examDescription,
          existingQuestions: Array.isArray(existingQuestions) ? existingQuestions : [],
          enableImageQuestions: enableImageQuestions === true,
          imageQuestionCount,
          imageQuestionRatio,
          imageQuestionPerCount,
          imageQuestionsPerImage,
          questionsPerParagraph,
          scenarioQuestionTypes: Array.isArray(scenarioQuestionTypes) ? scenarioQuestionTypes : undefined,
          imageQuestionMode,
          imageQuestionTypes: Array.isArray(imageQuestionTypes) ? imageQuestionTypes : [],
          cognitiveDemandDistribution: effectiveCognitiveDemandDistribution,
          cognitiveDemandMapping: effectiveCognitiveDemandMapping,
          tenantId,
          userId: req.user?._id || null,
          metadata: aiMetadata,
          // Durable standard run: attribute provider calls to it so the
          // authoritative per-run charge is not doubled by the legacy
          // usage-derived term.
          generationRunId: req.generationRun?._id || null,
          generationSubOperation: req.generationRun ? 'STANDARD_GENERATION' : null,
        });
        providerQuestions = standardResult.questions;
        standardGenerationMetrics = standardResult.metrics;
        if (req.generationRun) {
          req.generationRun.performance = {
            ...(req.generationRun.performance || {}),
            ...standardGenerationMetrics,
            requestedQuestionCount: providerQuestionCount,
          };
          await req.generationRun.save();
        }
      }

      if (sourceGroundedRun && req.generationRun) {
        await updateGenerationRunStage(sourceGroundedRun, 'VALIDATING', 'Finalizing verified questions');
      }

      // Final payload gate: generation/retry/top-up paths converge here.
      // It blocks exact and near same-batch duplicates, generic pedagogical
      // filler, and makes AI supplements pass the same history/novelty
      // checks that grounded candidates already reserved. It deliberately
      // returns a shortfall instead of adding another fallback template.
      if (isSourceGrounded) {
        const finalSourceQuality = await applyFinalGenerationQualityGate({
          tenantId,
          userId: req.user?._id || null,
          generationRunId: sourceGroundedRun?._id || null,
          questions: providerQuestions,
          topic,
          difficulty,
          memoryPolicy: governedSpecification?.specification?.rules?.memory
            ? mapFrameworkMemoryPolicy(governedSpecification.specification.rules.memory)
            : null,
        });
        providerQuestions = finalSourceQuality.questions;
        const finalByType = providerQuestions.reduce((counts, question) => {
          const type = normalizeAiQuestionType(question?.questionType);
          if (type) counts[type] = (counts[type] || 0) + 1;
          return counts;
        }, {});
        const { shortfallDistribution: finalMissingDistribution } = computeShortfallDistribution({
          requestedDistribution: normalizedDistribution,
          requestedCount: providerQuestionCount,
          generatedByType: finalByType,
          fallbackTypes: normalizedRequestedTypes,
        });
        sourceGroundedDiagnostics = {
          ...(sourceGroundedDiagnostics || {}),
          acceptedCount: providerQuestions.length,
          fulfilled: providerQuestions.length >= providerQuestionCount,
          generatedDistribution: finalByType,
          missingDistribution: finalMissingDistribution,
          finalQualityRejections: finalSourceQuality.rejectionReasons,
        };
        if (sourceGroundedRun) {
          const groundedFinalCount = providerQuestions.filter((question) =>
            Array.isArray(question?.provenance?.chunkIds) && question.provenance.chunkIds.length > 0
          ).length;
          sourceGroundedRun.acceptedCount = groundedFinalCount;
          sourceGroundedRun.supplementedCount = providerQuestions.length - groundedFinalCount;
          sourceGroundedRun.rejectionReasons = {
            ...(sourceGroundedRun.rejectionReasons || {}),
            ...finalSourceQuality.rejectionReasons,
          };
          sourceGroundedRun.status = providerQuestions.length >= providerQuestionCount
            ? 'COMPLETED'
            : providerQuestions.length ? QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS : 'FAILED';
          sourceGroundedRun.completedAt = new Date();
          await sourceGroundedRun.save();
        }
      }

      // --- Source-Verified provenance freeze (spec Parts 1, 2, 10) ----------
      // Xamigo assigns every educator-facing source value (resource title /
      // chapter / topic / page) from persisted LibraryResource / ContextSource
      // / ContextChunk metadata — the AI provider contributes none of it.
      // Never let provenance enrichment break generation.
      let sourceCoverage = null;
      try {
        if (isSourceGrounded) {
          const grounded = [];
          for (const q of providerQuestions) {
            const cited = q?.citedEvidence || {};
            const chunkIds = Array.isArray(q?.provenance?.chunkIds) ? q.provenance.chunkIds.map(String) : [];
            if (!chunkIds.length) {
              // A top-up (non-strict) or otherwise ungrounded question — labelled
              // honestly, never with a fabricated textbook reference.
              q.provenance = buildQuestionProvenance({
                generationMode: 'STANDARD',
                sourcePolicy: 'NONE',
                creatorInstruction: instructions || '',
                generationRunId: sourceGroundedRun?._id || null,
                generatedAt: new Date(),
              });
              continue;
            }
            const chunkUsage = new Map();
            (cited.conceptChunkIds || chunkIds).forEach((id) =>
              chunkUsage.set(String(id), [
                ...(chunkUsage.get(String(id)) || []),
                q.groundingMode === 'CONTEXT_DERIVED' || q.groundingMode === 'LOW_SUPPORT'
                  ? 'SCENARIO_CONTEXT'
                  : 'QUESTION_CONCEPT',
              ]));
            (cited.answerChunkIds || []).forEach((id) =>
              chunkUsage.set(String(id), [...(chunkUsage.get(String(id)) || []), 'ANSWER_SUPPORT']));
            (cited.stimulusChunkIds || []).forEach((id) =>
              chunkUsage.set(String(id), [...(chunkUsage.get(String(id)) || []), 'PASSAGE_STIMULUS']));
            // eslint-disable-next-line no-await-in-loop
            const sourceReferences = await buildFrozenSourceReferences({ tenantId, chunkIds, chunkUsage });
            q.provenance = buildQuestionProvenance({
              generationMode: 'SOURCE_GROUNDED',
              sourcePolicy:
                normalizedContextMode === CONTEXT_MODES.STRICT_SOURCE
                  ? 'STRICT_SOURCE'
                  : normalizedContextMode === CONTEXT_MODES.AUTO_CONTEXT
                    ? 'AUTO_CONTEXT'
                    : 'SELECTED_CONTEXT',
              creatorInstruction: instructions || '',
              generationRunId: sourceGroundedRun?._id || null,
              generationOperationId: 'CONTENT_GROUNDED_QUESTION_GENERATION',
              groundingVerdict: q.groundingVerdict || (sourceReferences.length ? 'SUPPORTED' : 'UNSUPPORTED'),
              groundingMode: q.groundingMode,
              groundingConfidence: q.groundingConfidence,
              groundingBand: q.groundingBand,
              sourceReferences,
              noveltySignatures: q.provenance?.noveltySignatures,
              generatedAt: new Date(),
            });
            grounded.push(q);
            delete q.citedEvidence;
            delete q.groundingVerdict;
            delete q.groundingMode;
            delete q.groundingConfidence;
            delete q.groundingBand;
          }
          // Real per-resource question counts, computed from the frozen refs
          // (never a "pretty distribution that did not happen" — spec Part 24).
          const byResource = new Map();
          const chaptersUsed = new Set();
          for (const q of grounded) {
            for (const ref of q.provenance?.sourceReferences || []) {
              const key = ref.resourceTitleSnapshot || ref.fileTitleSnapshot || 'Unknown';
              byResource.set(key, (byResource.get(key) || 0) + 1);
              if (ref.chapterSnapshot) chaptersUsed.add(ref.chapterSnapshot);
            }
          }
          sourceCoverage = {
            ...(evidencePlanSummary || {}),
            sourcesSelected: evidencePlanSummary?.sourcesSelected ?? verifiedContextSourceIds.length,
            sourcesRelevant: evidencePlanSummary?.sourcesRelevant ?? byResource.size,
            chaptersUsed: chaptersUsed.size,
            questionsByResource: Object.fromEntries(byResource),
            groundedQuestionCount: grounded.length,
            supplementedQuestionCount: providerQuestions.length - grounded.length,
          };
        }
      } catch (provenanceError) {
        console.error('[source-grounded] provenance freeze failed (non-fatal):', provenanceError?.message);
      }

      // Question generation history event (spec Parts 12, 13) — tenant-scoped,
      // fire-and-forget, never blocks the response, never mutates a question.
      void recordGenerationEvent({
        tenantId,
        userId: req.user?._id || null,
        generationRunId: sourceGroundedRun?._id || null,
        generationMode: isSourceGrounded ? 'SOURCE_GROUNDED' : 'STANDARD',
        questionTypes: normalizedRequestedTypes,
        difficulty,
        topic,
        questions: providerQuestions,
      }).catch(() => {});

      // The application re-resolves policy server-side. AI receives/requested
      // constraints, but never chooses governance rules itself.
      const qualityGate = qualityGateQuestionsAgainstSpecification(
        providerQuestions,
        governedSpecification?.specification || null
      );
      // cognitiveDemand is always application-derived from bloomLevel + the
      // resolved mapping here — never trusted from any AI-provided label
      // (none of the prompts above even ask the model for cognitiveDemand
      // directly, only bloomLevel). A question with no bloomLevel keeps
      // cognitiveDemand: null rather than a guessed value.
      let questions = qualityGate.accepted
        .map((question, index) => ({
          ...question,
          order: index + 1,
          cognitiveDemand: deriveCognitiveDemandFromBloom(question.bloomLevel, effectiveCognitiveDemandMapping),
        }));

      // The final policy gate can still reject a candidate that had passed
      // generation-time grounding/novelty. Map every final source question to
      // its immutable original slot (including a non-strict supplement that
      // validly fills a missing type) before calculating a terminal result.
      // This makes partial delivery/retry exact in every source mode; it never
      // grants the browser authority to choose slots or regenerate accepted
      // questions.
      if (isSourceGrounded && slotPlan) {
        const slotsById = new Map(slotPlan.slots.map((slot) => [String(slot.slotId), slot]));
        const deliveredSlotIds = new Set();
        for (const question of questions) {
          const existingSlotId = String(question?.__sourceGenerationSlotId || '');
          if (slotsById.has(existingSlotId) && !deliveredSlotIds.has(existingSlotId)) {
            deliveredSlotIds.add(existingSlotId);
            continue;
          }
          // Supplements do not arrive with a source slot ID. Bind one only to
          // an unfilled original slot of the same canonical type, in original
          // order. A mismatched supplement cannot mask a type shortfall.
          const type = normalizeAiQuestionType(question?.questionType);
          const matchingSlot = slotPlan.slots.find((slot) =>
            !deliveredSlotIds.has(String(slot.slotId))
            && normalizeAiQuestionType(slot.questionType) === type
          );
          if (matchingSlot) {
            question.__sourceGenerationSlotId = matchingSlot.slotId;
            deliveredSlotIds.add(String(matchingSlot.slotId));
          }
        }
        const finalMissingSlots = slotPlan.slots.filter((slot) => !deliveredSlotIds.has(String(slot.slotId)));
        const finalMissingSlotIds = finalMissingSlots.map((slot) => slot.slotId);
        const fulfilledDistribution = questions.reduce((counts, question) => {
          const type = normalizeAiQuestionType(question?.questionType);
          if (type) counts[type] = (counts[type] || 0) + 1;
          return counts;
        }, {});
        const { shortfallDistribution: finalMissingDistribution } = computeShortfallDistribution({
          requestedDistribution: normalizedDistribution,
          requestedCount: providerQuestionCount,
          generatedByType: fulfilledDistribution,
          fallbackTypes: normalizedRequestedTypes,
        });
        const priorFailuresBySlot = new Map((sourceGroundedDiagnostics?.failedSlots || [])
          .map((slot) => [String(slot?.slotId || ''), slot]));
        sourceGroundedDiagnostics = {
          ...(sourceGroundedDiagnostics || {}),
          acceptedCount: questions.length,
          fulfilled: finalMissingSlotIds.length === 0,
          fulfilledDistribution,
          generatedDistribution: fulfilledDistribution,
          missingDistribution: finalMissingDistribution,
          missingSlotIds: finalMissingSlotIds,
          failedSlots: finalMissingSlots.map((slot) => ({
            slotId: slot.slotId,
            questionType: slot.questionType,
            difficulty: slot.difficulty,
            failureCategory: priorFailuresBySlot.get(String(slot.slotId))?.failureCategory || 'UNKNOWN',
            finalReason: priorFailuresBySlot.get(String(slot.slotId))?.finalReason || 'FINAL_QUALITY_OR_DELIVERY_SHORTFALL',
          })),
          finalQualityRejections: {
            ...(sourceGroundedDiagnostics?.finalQualityRejections || {}),
            ...(qualityGate.rejected || []).reduce((counts, item) => ({
              ...counts,
              [item?.reason || 'QUALITY_GATE_REJECTED']: (counts[item?.reason || 'QUALITY_GATE_REJECTED'] || 0) + 1,
            }), {}),
          },
        };
        if (sourceGroundedRun) {
          sourceGroundedRun.acceptedCount = questions.length;
          sourceGroundedRun.rejectedCount = Math.max(
            Number(sourceGroundedRun.rejectedCount) || 0,
            slotPlan.slots.length - questions.length,
          );
          sourceGroundedRun.status = finalMissingSlotIds.length === 0
            ? 'COMPLETED'
            : questions.length > 0 ? QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS : 'FAILED';
          sourceGroundedRun.completedAt = new Date();
          await sourceGroundedRun.save();
        }
      }
      questions = questions.map(({ __sourceGenerationSlotId, ...question }) => ({
        ...question,
        // Safe public identity for progressive UI merging and exact retry
        // diagnostics. It is a request-local ordinal, never a source/chunk ID.
        ...(__sourceGenerationSlotId ? { generationSlotId: __sourceGenerationSlotId } : {}),
      }));
      const linkedRunId = req.generationRun?._id || sourceGroundedRun?._id || null;
      const linkedUsageIds = getRequestContext()?.aiUsageEventIds || [];
      if (linkedRunId || linkedUsageIds.length) {
        questions = questions.map((question) => ({
          ...question,
          provenance: {
            ...(question?.provenance || {}),
            ...(linkedRunId ? { generationRunId: linkedRunId } : {}),
            ...(linkedUsageIds.length ? { aiUsageEventIds: linkedUsageIds } : {}),
          },
        }));
      }

      // Recompute from the final accepted payload, not the pre-quality-gate
      // candidate pool. These are the exact questions the creator reviews
      // and later persists, so the coverage summary cannot over-report.
      if (isSourceGrounded) {
        sourceCoverage = buildDeliveredSourceCoverage({
          questions,
          evidencePlanSummary,
          selectedSourceCount: verifiedContextSourceIds.length,
        });
      }

      // Requested-vs-generated distribution diagnostics: compares the exact
      // per-type counts the caller asked for against what actually came
      // back, so the frontend can show a distribution-mismatch warning
      // instead of silently trusting the count.
      const distributionDiagnostics = computeDistributionDiagnostics(
        normalizedDistribution.length ? normalizedDistribution : questionTypeDistribution,
        questions
      );
      // Same idea for cognitive demand — never trust the aggregate count
      // blindly; report target vs actual so the creator/UI can see it
      // (Post-generation validation: "Do not trust the AI's label blindly").
      const cognitiveDemandDiagnostics = computeCognitiveDemandDiagnostics({
        targetDistribution: effectiveCognitiveDemandDistribution,
        questions,
        mapping: effectiveCognitiveDemandMapping,
      });

      // Direct (non-durable) source-grounded call: the durable job handler is
      // the quota-commit point for queued runs, but a direct call has no job,
      // so commit here from the final gated payload. Idempotent — a later
      // commit for the same run is a no-op.
      if (sourceGroundedRun && !req.generationRun) {
        sourceGroundedRun.acceptedCount = Array.isArray(questions) ? questions.length : (sourceGroundedRun.acceptedCount || 0);
        if (!sourceGroundedRun.status || sourceGroundedRun.status === 'RUNNING') {
          sourceGroundedRun.status = sourceGroundedRun.acceptedCount >= providerQuestionCount
            ? 'COMPLETED'
            : sourceGroundedRun.acceptedCount > 0 ? QUESTION_GENERATION_RUN_STATUS.PARTIAL_SUCCESS : 'FAILED';
        }
        try {
          await applyRunProviderTelemetry(sourceGroundedRun);
          await sourceGroundedRun.save();
          await commitRunQuota(sourceGroundedRun, { classification: null });
        } catch (accountingError) {
          console.warn('[source-grounded] direct-path accounting failed:', accountingError?.message || accountingError);
        }
      }

      res.json({
        questions,
        metadata: aiMetadata, // Return metadata for frontend to store with exam
        requestedDistribution: distributionDiagnostics.requested,
        generatedDistribution: distributionDiagnostics.generated,
        totalQuestions: Array.isArray(questions) ? questions.length : 0,
        validationStatus: distributionDiagnostics.validationStatus,
        cognitiveDemandDiagnostics,
        qualityGate: { acceptedCount: questions.length, rejected: qualityGate.rejected },
        ...(standardGenerationMetrics ? { generationPerformance: standardGenerationMetrics } : {}),
        ...(governedSpecification ? { resolvedSpecification: governedSpecification } : {}),
        ...(sourceGroundedDiagnostics ? { sourceGrounded: sourceGroundedDiagnostics } : {}),
        ...(sourceCoverage ? { sourceCoverage } : {}),
      });
    } catch (error) {
      next(error);
    }
  };

const isSourceGroundedJobRequest = (body = {}) =>
  String(body.generationMode || '').toUpperCase() === 'SOURCE_GROUNDED'
  || [CONTEXT_MODES.AUTO_CONTEXT, CONTEXT_MODES.SELECTED_CONTEXT, CONTEXT_MODES.STRICT_SOURCE]
    .includes(String(body.contextMode || '').toUpperCase());

router.post(
  '/source-sufficiency-preflight',
  aiRateLimiter,
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  generationValidationRules,
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      if (!isSourceGroundedJobRequest(req.body)) {
        return res.status(400).json({ error: 'Source sufficiency is available only for source-grounded generation.' });
      }
      const capability = await resolveTenantFeature(req.user.tenantId, 'SOURCE_GROUNDED_GENERATION');
      if (!capability?.effectiveEnabled) {
        return res.status(403).json({ error: 'Source-Grounded AI generation is not enabled for this tenant.' });
      }
      const preflight = await runSourceSufficiencyPreflight({ user: req.user, payload: req.body });
      return res.json({ preflight });
    } catch (error) {
      if (error instanceof ContentLibraryError) return res.status(error.status).json({ error: error.message, code: error.code });
      if (error instanceof InsufficientContextError) return res.status(400).json({ error: error.message, code: error.code });
      if (error instanceof SourceStimulusPlanError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
      return next(error);
    }
  }
);

router.get(
  '/content-intelligence-diagnostics',
  requireAuth,
  requireTenant,
  requireRole('TENANT_ADMIN'),
  [query('days').optional().isInt({ min: 1, max: 90 })],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      const diagnostics = await getContentIntelligenceDiagnostics({
        tenantId: req.user.tenantId,
        days: req.query.days,
      });
      return res.json({ diagnostics });
    } catch (error) {
      return next(error);
    }
  }
);

const canReadGenerationRun = (user, run) => {
  const roles = Array.isArray(user?.roles) ? user.roles : [user?.role];
  return String(run.userId) === String(user?._id)
    || roles.map((role) => String(role || '').toUpperCase()).includes('TENANT_ADMIN');
};

// Partial source-grounded results retain a ContextChunk reference, never a
// duplicate authoritative passage. The GET route materializes that exact
// passage under the same tenant filter only for a creator who can read the
// run. Redis holds neither passage nor generated content.
const toDurableVerifiedPartial = (questions = []) => questions.map((question) => {
  const {
    passage,
    citedEvidence,
    retrievedChunksForValidation,
    __sourceGenerationSlotId,
    ...safeQuestion
  } = question || {};
  return {
    ...safeQuestion,
    generationSlotId: __sourceGenerationSlotId || null,
    _partialStimulusChunkId: citedEvidence?.stimulusChunkIds?.[0] || null,
  };
});

const materializeVerifiedPartial = async ({ tenantId, payload }) => {
  if (!payload || !Array.isArray(payload.questions)) return payload || null;
  const stimulusChunkIds = [...new Set(payload.questions
    .map((question) => question?._partialStimulusChunkId)
    .filter(Boolean)
    .map(String))];
  const chunks = stimulusChunkIds.length
    ? await ContextChunk.find({ tenantId, _id: { $in: stimulusChunkIds } }).select('_id text').lean()
    : [];
  const textByChunkId = new Map(chunks.map((chunk) => [String(chunk._id), String(chunk.text || '')]));
  return {
    ...payload,
    questions: payload.questions.map((question) => {
      const { _partialStimulusChunkId, ...safeQuestion } = question || {};
      const rawPassage = _partialStimulusChunkId ? textByChunkId.get(String(_partialStimulusChunkId)) : '';
      const passage = safeQuestion?.stimulusType === 'PASSAGE'
        ? cleanSourceStimulusText(rawPassage)
        : rawPassage;
      return { ...safeQuestion, ...(passage ? { passage } : {}) };
    }),
  };
};

// A fixed floor per pipeline phase — not a fabricated per-item completion
// estimate, just "this genuine phase of the pipeline has been entered".
// Without this, `progress` sat at 0 through PREPARING_CONTEXT /
// RETRIEVING_SOURCES / GENERATING (often the majority of wall-clock time —
// preflight + the first provider shard) and then leapt straight to whatever
// the first onVerifiedBatch fraction happened to be (e.g. straight to 50% on
// "4/8 verified"), which read as fake/broken rather than real-time. These
// floors let the bar move during that same span while remaining strictly
// honest: every floor corresponds to a phase transition that has actually
// happened, and progress is only ever raised (see Math.max below), never
// invented ahead of real state.
const STAGE_PROGRESS_FLOOR = {
  QUEUED: 0,
  PREPARING_CONTEXT: 4,
  RETRIEVING_SOURCES: 12,
  GENERATING: 22,
  VERIFYING_GROUNDING: 30,
  CHECKING_NOVELTY: 90,
  VALIDATING: 94,
  SAVING: 96,
  COMPLETED: 100,
  PARTIAL: 100,
  PARTIAL_SUCCESS: 100,
  FAILED: 100,
};

// `progress` is monotonic and only ever advances via a truthful measurement:
// either a named-phase floor above, or the real verified-count / requested-
// count fraction set by the onVerifiedBatch callback below. A retry pass
// re-entering an earlier stage (GENERATING -> VERIFYING_GROUNDING ->
// CHECKING_NOVELTY again) must not throw away an already-known percentage —
// that previously made the creator's progress bar visibly jump backward to
// 0% mid-run even though real, verified progress already existed.
const updateGenerationRunStage = async (run, stage, message) => {
  if (!run || run.status === stage) return;
  run.status = stage;
  run.progressStage = stage;
  run.progressMessage = message;
  const floor = STAGE_PROGRESS_FLOOR[stage];
  if (Number.isFinite(floor)) {
    run.progress = stage === 'COMPLETED' || isPartialSuccessStatus(stage) || stage === 'FAILED'
      ? floor
      : Math.max(Number(run.progress) || 0, floor);
  }
  await run.save();
};

const enqueueQuestionGenerationRun = async ({ user, body, continuation = null }) => {
  // Do not persist a legacy whole-document prompt in a source job. It is
  // re-authorized and retrieved by IDs at execution time; BullMQ receives
  // only this run/user identity.
  const requestPayload = { ...body };
  if (isSourceGroundedJobRequest(body)) delete requestPayload.uploadedContent;
  delete requestPayload.continuationParentRunId;
  const requestHash = buildGenerationRequestHash({
    tenantId: user.tenantId,
    userId: user._id,
    body: requestPayload,
  });
  const existing = await AIGenerationRun.findOne({
    tenantId: user.tenantId,
    activeRequestHash: requestHash,
  }).lean();
  if (existing) return { jobId: existing.jobId || String(existing._id), runId: existing._id, status: existing.status, reused: true };

  const outstandingForTenant = await AIGenerationRun.countDocuments({
    tenantId: user.tenantId,
    status: { $in: ACTIVE_QUESTION_GENERATION_STATUSES },
  });
  const queuePriority = questionGenerationQueuePriority(outstandingForTenant);
  let run;
  try {
    run = await AIGenerationRun.create({
      tenantId: user.tenantId,
      userId: user._id,
      generationMode: isSourceGroundedJobRequest(body) ? 'SOURCE_GROUNDED' : 'STANDARD',
      requestedCount: Number(body.count),
      requestHash,
      activeRequestHash: requestHash,
      requestPayload,
      evidencePlanSnapshot: continuation?.evidencePlanSnapshot || undefined,
      continuation: continuation || undefined,
      status: 'QUEUED',
      progress: 0,
      progressStage: 'QUEUED',
      progressMessage: 'Question generation is queued',
      queuePriority,
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const active = await AIGenerationRun.findOne({ tenantId: user.tenantId, activeRequestHash: requestHash }).lean();
    if (!active) throw error;
    return { jobId: active.jobId || String(active._id), runId: active._id, status: active.status, reused: true };
  }

  try {
    const queued = await dispatchJob({
      jobType: JOB_TYPES.QUESTION_GENERATION,
      tenantId: user.tenantId,
      correlationId: String(run._id),
      payload: { generationRunId: String(run._id), userId: String(user._id) },
      priority: queuePriority,
    });
    run.jobId = queued.jobId;
    run.progressMessage = queued.status === 'QUEUED' ? 'Waiting for an available worker' : 'Preparing generation';
    await run.save();
    return { jobId: queued.jobId, runId: run._id, status: run.status, reused: false };
  } catch (queueError) {
    await AIGenerationRun.deleteOne({ _id: run._id, tenantId: user.tenantId });
    const error = new Error('Question-generation queue is unavailable. Please try again shortly.');
    error.statusCode = 503;
    error.code = 'QUESTION_GENERATION_QUEUE_UNAVAILABLE';
    throw error;
  }
};

// Interactive generation is deliberately asynchronous for both ordinary and
// source-grounded papers. The legacy /generate-questions endpoint stays for
// backward compatibility, while the creator uses this durable run so a
// 25-50-question paper never depends on one browser/proxy HTTP connection.
router.post(
  '/question-generation-jobs',
  aiRateLimiter,
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  generationValidationRules,
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      const queued = await enqueueQuestionGenerationRun({ user: req.user, body: req.body });
      return res.status(202).json(queued);
    } catch (error) {
      next(error);
    }
  }
);

// A partial Strict Source job can continue from its original immutable slot
// plan. The browser supplies only the parent run ID; requested slots,
// accepted-question memory and reusable evidence IDs are derived on the
// server under the same tenant and creator/admin access check.
router.post(
  '/question-generation-jobs/:runId/generate-remaining',
  aiRateLimiter,
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  async (req, res, next) => {
    try {
      const parent = await AIGenerationRun.findOne({
        _id: req.params.runId,
        tenantId: req.user.tenantId,
        generationMode: 'SOURCE_GROUNDED',
      }).select('+requestPayload +resultPayload +evidencePlanSnapshot +continuation').lean();
      if (!parent || !canReadGenerationRun(req.user, parent)) {
        return res.status(404).json({ error: 'Generation job not found.' });
      }
      if (!isPartialSuccessStatus(parent.status)) {
        return res.status(409).json({
          error: 'Only a completed partial source-grounded run can generate its remaining questions.',
          code: 'GENERATION_NOT_PARTIAL',
        });
      }

      const original = parent.requestPayload || {};
      const missingSlotIds = [...new Set(
        (parent.resultPayload?.sourceGrounded?.missingSlotIds || []).map(String).filter(Boolean)
      )];
      if (!missingSlotIds.length) {
        return res.status(409).json({
          error: 'This partial result does not retain a safe missing-slot plan. Review the delivered questions and start a new targeted request instead.',
          code: 'MISSING_SLOT_PLAN_UNAVAILABLE',
        });
      }

      // A continuation's request count is deliberately just its prior
      // shortfall. Re-plan against the root request shape so later partial
      // continuations still resolve identifiers such as Q006 rather than
      // silently starting a new Q001..Q003 slot universe.
      const originalSlotPlanInput = parent.continuation?.originalSlotPlanInput || {
        targetCount: Number(original.count),
        questionTypes: original.questionTypes || [],
        questionTypeDistribution: original.questionTypeDistribution || [],
        difficulty: original.difficulty || 'medium',
        sourceStimulus: original.sourceStimulus || null,
      };
      const originalPlan = planQuestionSlots(originalSlotPlanInput);
      const missingSlots = originalPlan.slots.filter((slot) => missingSlotIds.includes(slot.slotId));
      if (missingSlots.length !== missingSlotIds.length) {
        return res.status(409).json({
          error: 'The saved missing-slot plan no longer matches the original request.',
          code: 'MISSING_SLOT_PLAN_INVALID',
        });
      }

      const distribution = [...missingSlots.reduce((counts, slot) => {
        counts.set(slot.questionType, (counts.get(slot.questionType) || 0) + 1);
        return counts;
      }, new Map()).entries()].map(([type, count]) => ({ type, count }));
      const deliveredTexts = (parent.resultPayload?.questions || [])
        .map((question) => String(question?.questionText || '').trim())
        .filter(Boolean);
      const payload = {
        ...original,
        count: missingSlots.length,
        questionTypes: distribution.map((entry) => entry.type),
        questionTypeDistribution: distribution,
        // Existing accepted text participates in the usual novelty checks;
        // it is not copied into the child result and cannot be charged again.
        existingQuestions: [...new Set([
          ...(Array.isArray(original.existingQuestions) ? original.existingQuestions : []),
          ...deliveredTexts,
        ])],
      };
      const queued = await enqueueQuestionGenerationRun({
        user: req.user,
        body: payload,
        continuation: {
          parentRunId: String(parent._id),
          slots: missingSlots,
          evidencePlanSnapshot: parent.evidencePlanSnapshot || null,
          originalSlotPlanInput,
        },
      });
      return res.status(202).json({
        ...queued,
        requestedRemainingCount: missingSlots.length,
        parentRunId: parent._id,
      });
    } catch (error) {
      return next(error);
    }
  }
);

router.get(
  '/question-generation-jobs/:runId',
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  async (req, res, next) => {
    try {
      const run = await AIGenerationRun.findOne({ _id: req.params.runId, tenantId: req.user.tenantId })
        .select('+resultPayload +partialResultPayload')
        .lean();
      if (!run || !canReadGenerationRun(req.user, run)) return res.status(404).json({ error: 'Generation job not found.' });
      const activePartial = await materializeVerifiedPartial({
        tenantId: req.user.tenantId,
        payload: run.partialResultPayload,
      });
      return res.json({
        job: {
          jobId: run.jobId || String(run._id), runId: run._id, status: run.status,
          progress: run.progress || 0, stage: run.progressStage || run.status,
          message: run.progressMessage || '', requestedCount: run.requestedCount,
          acceptedCount: run.acceptedCount, verifiedCount: run.verifiedCount || 0, supplementedCount: run.supplementedCount,
          error: run.errorMessage || '', errorCode: run.errorCode || '',
          quotaChargedCount: run.quotaChargedCount || 0,
          quotaAccountingStatus: run.quotaAccountingStatus || 'PENDING',
          performance: run.performance || null,
          createdAt: run.createdAt, startedAt: run.startedAt, completedAt: run.completedAt,
          // Active jobs expose only verified partial candidates. No raw model
          // draft, prompt, source-plan payload or unverified question is ever
          // returned to the browser.
          result: ['COMPLETED', 'PARTIAL', 'PARTIAL_SUCCESS'].includes(run.status)
            ? await materializeVerifiedPartial({
              tenantId: req.user.tenantId,
              payload: run.resultPayload || run.partialResultPayload,
            })
            : activePartial,
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

router.post(
  '/generate-questions',
  aiRateLimiter,
  requireAuth,
  requireTenant,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  generationValidationRules,
  generateQuestionsController
);

// Generate answer key from uploaded file using AI
router.post(
  '/generate-answer-key',
  aiRateLimiter,
  requireAuth,
  requireRole('EXAM_CREATOR', 'TENANT_ADMIN'),
  imageUpload.single('file'),
  handleMulterUploadError,
  async (req, res, next) => {
    try {
      const effectivePlanType = await resolveUserEffectivePlanType(req.user);
      if (
        isFreePlan(effectivePlanType) ||
        !isPlanFeatureEnabled(effectivePlanType, 'aiGrading')
      ) {
        return sendPlanRestriction(res, FREE_PLAN_MESSAGES.WRITING_AI_LOCKED);
      }

      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }

      const fileExtension = path.extname(req.file.originalname || '').toLowerCase();
      let extractedContent = '';
      let structuredRows = null;

      // Handle different file types
      if (fileExtension === '.pdf') {
        const result = await pdfParse(req.file.buffer);
        extractedContent = result.text || '';
      } else if (['.xlsx', '.xls'].includes(fileExtension)) {
        const rows = await readXlsxFile(req.file.buffer);
        if (Array.isArray(rows) && rows.length > 0) {
          const headers = rows[0].map((header, idx) => {
            if (header === undefined || header === null || header === '') {
              return `Column${idx + 1}`;
            }
            return String(header).trim();
          });
          structuredRows = rows.slice(1).map((row) => {
            const obj = {};
            headers.forEach((header, idx) => {
              const value = row[idx];
              obj[header] = value === undefined || value === null ? '' : String(value);
            });
            return obj;
          });
          extractedContent = rows
            .map((row) => row.map((cell) => (cell === undefined || cell === null ? '' : String(cell))).join(','))
            .join('\n');
        }
      } else if (['.jpg', '.jpeg', '.png'].includes(fileExtension)) {
        // For images, we'll use OpenAI Vision API if available
        // Otherwise, return error suggesting to convert to PDF
        if (!isEngineOperationAvailable(AI_OPERATIONS.QUESTION_IMPORT_ASSISTANCE)) {
          return res.status(400).json({ 
            error: 'Image OCR requires Gemini API key. Please convert image to PDF or use Excel format.' 
          });
        }
        
        // Convert image buffer to base64
        const base64Image = req.file.buffer.toString('base64');
        const mimeType = fileExtension === '.png' ? 'image/png' : 'image/jpeg';
        
        try {
          const response = await runEngineChatCompletion({
            operation: AI_OPERATIONS.QUESTION_IMPORT_ASSISTANCE,
            feature: 'answer_key_generation',
            tenantId: req.user?.tenantId,
            userId: req.user?._id,
            request: {
              messages: [
                {
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text: 'Extract all text content from this image. If this is an answer key or exam paper, extract all questions and their correct answers. Return the text in a structured format.',
                    },
                    {
                      type: 'image_url',
                      image_url: {
                        url: `data:${mimeType};base64,${base64Image}`,
                      },
                    },
                  ],
                },
              ],
              max_tokens: 4000,
            },
          });
          
          extractedContent = response.choices[0].message.content || '';
        } catch (visionError) {
          console.error('OpenAI Vision API error:', visionError);
          return res.status(500).json({ 
            error: 'Failed to process image. Please convert image to PDF or use Excel format.' 
          });
        }
      } else {
        return res.status(400).json({ error: 'Unsupported file type' });
      }

      if (!extractedContent.trim() && !structuredRows) {
        return res.status(400).json({ error: 'No content extracted from file' });
      }

      // Use AI to extract answer key from content
      const systemPrompt = `You are an expert at extracting answer keys from exam papers and documents. 
Extract all questions and their correct answers from the provided content.
Return a JSON object with an "answers" object where keys are question numbers (q1, q2, q3, etc.) and values contain:
- questionText: The question text
- correctAnswer: The correct answer (string or array for multiple correct answers)
- points: Points for this question (default 1)

Format: { "answers": { "q1": { "questionText": "...", "correctAnswer": "...", "points": 1 }, ... } }`;

      const userPrompt = `Extract the answer key from the following content:\n\n${extractedContent.substring(0, 15000)}`;

      if (!isOpenAIEngineConfigured()) {
        return res.status(500).json({ 
          error: 'OpenAI API key not configured. Cannot generate answer key.' 
        });
      }

      try {
        const completion = await runEngineChatCompletion({
          operation: AI_OPERATIONS.QUESTION_CLASSIFICATION,
          feature: 'answer_key_generation',
          tenantId: req.user?.tenantId,
          userId: req.user?._id,
          request: {
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
            temperature: 0.1,
            response_format: { type: 'json_object' },
          },
        });

        const responseContent = completion.choices[0].message.content;
        let parsedResponse;

        try {
          parsedResponse = JSON.parse(responseContent);
        } catch (parseError) {
          const jsonMatch = responseContent.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/);
          if (jsonMatch) {
            parsedResponse = JSON.parse(jsonMatch[1]);
          } else {
            throw new Error('Failed to parse AI response as JSON');
          }
        }

        // Extract answers
        const answers = parsedResponse.answers || parsedResponse || {};

        // Validate and normalize answers
        const normalizedAnswers = {};
        Object.entries(answers).forEach(([key, value]) => {
          if (value && typeof value === 'object') {
            normalizedAnswers[key] = {
              questionText: String(value.questionText || '').trim(),
              correctAnswer: Array.isArray(value.correctAnswer) 
                ? value.correctAnswer 
                : String(value.correctAnswer || '').trim(),
              points: Number.isFinite(Number(value.points)) ? Number(value.points) : 1,
            };
          }
        });

        if (Object.keys(normalizedAnswers).length === 0) {
          return res.status(400).json({ error: 'No answer key found in the uploaded file' });
        }

        res.json({
          answerKey: {
            answers: normalizedAnswers,
            source: req.file.originalname,
            generatedAt: new Date().toISOString(),
          },
        });
      } catch (aiError) {
        console.error('AI answer key generation error:', aiError);
        return res.status(500).json({ 
          error: `Failed to generate answer key: ${aiError.message}` 
        });
      }
    } catch (error) {
      next(error);
    }
  }
);

export default router;

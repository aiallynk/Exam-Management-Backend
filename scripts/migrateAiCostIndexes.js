import mongoose from 'mongoose';
import config from '../config/env.js';
import AITokenUsage from '../models/AITokenUsage.js';
import AIModelRateCard from '../models/AIModelRateCard.js';
import AIProviderUsageBucket from '../models/AIProviderUsageBucket.js';
import AIUsageAnomaly from '../models/AIUsageAnomaly.js';

// Idempotent index deployment for AI cost collections. Does not rewrite
// historical ai_token_usage cost values. Safe to re-run. Pass --dry-run
// to print the indexes that would be created.

const dryRun = process.argv.includes('--dry-run');

const hasKey = (index, expectedKey) => JSON.stringify(index.key) === JSON.stringify(expectedKey);

const ensureIndex = async (Model, key, options) => {
  const existingIndexes = await Model.collection.indexes();
  const alreadyExists = existingIndexes.some(
    (index) => hasKey(index, key) && Boolean(index.unique) === Boolean(options.unique)
  );
  if (alreadyExists) {
    console.log(`[skip] ${Model.collection.collectionName} index ${options.name} already exists.`);
    return;
  }
  if (dryRun) {
    console.log(`[dry-run] Would create ${Model.collection.collectionName} index ${options.name}.`);
    return;
  }
  await Model.collection.createIndex(key, options);
  console.log(`Created ${Model.collection.collectionName} index ${options.name}.`);
};

const run = async () => {
  await mongoose.connect(config.mongodbUri, { dbName: 'exam_system' });
  const usageIndexes = [
    [{ tenant_id: 1, created_at: -1 }, 'tenant_id_1_created_at_-1'],
    [{ tenant_id: 1, user_id: 1, created_at: -1 }, 'tenant_id_1_user_id_1_created_at_-1'],
    [{ question_id: 1, created_at: -1 }, 'question_id_1_created_at_-1'],
    [{ exam_id: 1, created_at: -1 }, 'exam_id_1_created_at_-1'],
    [{ provider: 1, model: 1, created_at: -1 }, 'provider_1_model_1_created_at_-1'],
    [{ reconciliation_status: 1, created_at: -1 }, 'reconciliation_status_1_created_at_-1'],
    [{ modality: 1, created_at: -1 }, 'modality_1_created_at_-1'],
    [{ generation_run_id: 1 }, 'generation_run_id_1'],
    [{ feature: 1, created_at: -1 }, 'feature_1_created_at_-1'],
    [{ model: 1, created_at: -1 }, 'model_1_created_at_-1'],
    [{ request_status: 1, created_at: -1 }, 'request_status_1_created_at_-1'],
    [{ created_at: -1 }, 'created_at_-1'],
    [{ lifecycle_role: 1 }, 'lifecycle_role_1'],
  ];
  for (const [key, name] of usageIndexes) {
    await ensureIndex(AITokenUsage, key, { name });
  }
  await ensureIndex(AIModelRateCard, { provider: 1, model: 1, effectiveFrom: -1 }, { name: 'provider_1_model_1_effectiveFrom_-1' });
  await ensureIndex(AIProviderUsageBucket, { idempotencyKey: 1 }, { name: 'idempotencyKey_1', unique: true });
  await ensureIndex(AIProviderUsageBucket, { provider: 1, bucketStart: -1, model: 1 }, { name: 'provider_1_bucketStart_-1_model_1' });
  await ensureIndex(AIUsageAnomaly, { tenantId: 1, created_at: -1 }, { name: 'tenantId_1_created_at_-1' });
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error(error.message || error);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});

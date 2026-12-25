import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import sourceGroundedConfig from '../config/sourceGroundedConfig.js';
import { chunkText, resolveTenantMaxContextSources } from '../services/contextIngestionService.js';

describe('MAX_CONTEXT_SOURCES_PER_SET', () => {
  test('platform default is 25 unless MAX_CONTEXT_SOURCES_PER_SET is set in the environment', () => {
    assert.equal(sourceGroundedConfig.MAX_CONTEXT_SOURCES_PER_SET, 25);
  });

  test('all three enforcement points (upload, URL ingest, generation request) resolve through the shared, tenant-aware resolver — not a duplicated inline constant', async () => {
    const [routeSource, serviceSource] = await Promise.all([
      import('node:fs/promises').then((fs) => fs.readFile(new URL('../routes/ai.js', import.meta.url), 'utf8')),
      import('node:fs/promises').then((fs) => fs.readFile(new URL('../services/contextIngestionService.js', import.meta.url), 'utf8')),
    ]);
    const routeOccurrences = (routeSource.match(/resolveTenantMaxContextSources\(/g) || []).length;
    assert.ok(routeOccurrences >= 3, 'expected all three routes/ai.js enforcement points to call resolveTenantMaxContextSources');
    assert.match(serviceSource, /export const resolveTenantMaxContextSources/);
  });
});

describe('resolveTenantMaxContextSources (Super-Admin-only per-tenant override)', () => {
  test('no tenant / no override -> platform default (25)', () => {
    assert.equal(resolveTenantMaxContextSources(null), 25);
    assert.equal(resolveTenantMaxContextSources({}), 25);
    assert.equal(resolveTenantMaxContextSources({ subscription: {} }), 25);
  });

  test('an explicit tenant override wins over the platform default', () => {
    const tenant = { subscription: { customLimits: { maxContextSourcesPerSet: 40 } } };
    assert.equal(resolveTenantMaxContextSources(tenant), 40);
  });

  test('a tenant override can lower the cap below the platform default too', () => {
    const tenant = { subscription: { customLimits: { maxContextSourcesPerSet: 5 } } };
    assert.equal(resolveTenantMaxContextSources(tenant), 5);
  });

  test('an explicit null override falls back to the platform default (not treated as 0)', () => {
    const tenant = { subscription: { customLimits: { maxContextSourcesPerSet: null } } };
    assert.equal(resolveTenantMaxContextSources(tenant), 25);
  });

  test('a negative or non-numeric override is ignored, falling back to the platform default', () => {
    assert.equal(resolveTenantMaxContextSources({ subscription: { customLimits: { maxContextSourcesPerSet: -5 } } }), 25);
    assert.equal(resolveTenantMaxContextSources({ subscription: { customLimits: { maxContextSourcesPerSet: 'many' } } }), 25);
  });

  test('zero is honored as an explicit override (not treated as "unset")', () => {
    const tenant = { subscription: { customLimits: { maxContextSourcesPerSet: 0 } } };
    assert.equal(resolveTenantMaxContextSources(tenant), 0);
  });
});

describe('chunkText', () => {
  test('splits long text into overlapping, non-empty chunks', () => {
    const longText = Array.from({ length: 50 }, (_, i) => `Sentence number ${i} about photosynthesis.`).join(' ');
    const chunks = chunkText(longText, 200, 30);
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.length > 0);
      assert.ok(chunk.length <= 200 + 30); // allows for word-boundary rounding
    }
  });

  test('returns a single chunk for short text', () => {
    const chunks = chunkText('A short sentence.', 1200, 150);
    assert.deepEqual(chunks, ['A short sentence.']);
  });

  test('returns an empty array for empty/whitespace-only input', () => {
    assert.deepEqual(chunkText(''), []);
    assert.deepEqual(chunkText('   \n\t  '), []);
  });

  test('does not split words mid-token when a whitespace break is available', () => {
    const text = `${'word '.repeat(300)}`.trim();
    const chunks = chunkText(text, 100, 10);
    for (const chunk of chunks) {
      assert.equal(chunk.startsWith(' '), false);
      assert.equal(chunk.endsWith(' '), false);
    }
  });
});

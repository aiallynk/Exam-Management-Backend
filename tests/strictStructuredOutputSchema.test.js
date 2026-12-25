import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectStrictSchemaProblems,
  assertStrictSchema,
  collectGenerationStrictSchemas,
} from '../utils/strictSchemaValidator.js';
import { generationShardResponseSchema } from '../services/groundedGenerationService.js';

// Zero-credit guard for the OpenAI strict Structured Output contract. A
// missing-required-key regression here would otherwise only surface as a paid
// provider HTTP 400 ("'required' is required ... Missing '<field>'").

describe('strict Structured Output schema guard', () => {
  test('xamigo_generation_shard satisfies the strict contract', () => {
    assert.deepEqual(collectStrictSchemaProblems(generationShardResponseSchema), []);
    assert.equal(assertStrictSchema(generationShardResponseSchema), true);
  });

  test('every question property is in required (the field that broke the live run)', () => {
    const item = generationShardResponseSchema.schema.properties.questions.items;
    const required = new Set(item.required);
    for (const key of Object.keys(item.properties)) {
      assert.ok(required.has(key), `"${key}" missing from questions.items.required`);
    }
    // title was the field the provider named in the 400.
    assert.ok(required.has('title'));
  });

  test('optional question fields use the nullable-type pattern', () => {
    const props = generationShardResponseSchema.schema.properties.questions.items.properties;
    for (const key of ['title', 'description', 'category', 'languages', 'timeLimit', 'testCases']) {
      assert.ok(Array.isArray(props[key].type) && props[key].type.includes('null'), `${key} should be nullable`);
    }
  });

  test('all registered generation schemas pass', async () => {
    const schemas = await collectGenerationStrictSchemas();
    assert.ok(schemas.length >= 2);
    for (const { label, schema } of schemas) {
      assert.deepEqual(collectStrictSchemaProblems(schema, label), [], `${label} must be a valid strict schema`);
    }
  });

  test('adding an un-required property is caught', () => {
    const broken = {
      name: 'broken',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['a'],
        properties: { a: { type: 'string' }, b: { type: 'string' } },
      },
    };
    const problems = collectStrictSchemaProblems(broken);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /missing "b"/);
    assert.throws(() => assertStrictSchema(broken), /STRICT_SCHEMA_INVALID|Invalid strict/);
  });

  test('missing additionalProperties:false is caught, including on nested objects', () => {
    const broken = {
      type: 'object',
      additionalProperties: false,
      required: ['outer'],
      properties: {
        outer: {
          type: 'object',
          required: ['x'],
          properties: { x: { type: 'string' } },
        },
      },
    };
    const problems = collectStrictSchemaProblems(broken);
    assert.ok(problems.some((p) => /additionalProperties/.test(p)));
  });

  test('a correct nullable-optional object passes', () => {
    const ok = {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'note'],
      properties: {
        id: { type: 'string' },
        note: { type: ['string', 'null'] },
      },
    };
    assert.deepEqual(collectStrictSchemaProblems(ok), []);
  });
});

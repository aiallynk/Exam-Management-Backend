// Deterministic guard for OpenAI strict Structured Output schemas.
//
// OpenAI `response_format: { type: 'json_schema', json_schema: { strict: true } }`
// rejects a schema at request time (HTTP 400) unless, for every object node:
//   - `additionalProperties` is exactly `false`, and
//   - `required` is an array containing EVERY key in `properties`
//     (optional fields must use the nullable-type pattern
//      `{ type: ['string', 'null'] }` and still be listed in `required`).
//
// A missing-required-key regression here costs a paid provider round-trip to
// discover. `assertStrictSchema` catches it in `npm test` instead.

const isPlainObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value);

const nodeAllowsObject = (node) => {
  const type = node?.type;
  if (type === 'object') return true;
  if (Array.isArray(type)) return type.includes('object');
  // No explicit type but has `properties` — OpenAI treats it as an object.
  return isPlainObject(node?.properties);
};

/**
 * Recursively validate a strict JSON-schema fragment.
 * @param {object} schema - a schema node (pass the inner `.schema`, or the
 *   whole `{ name, strict, schema }` wrapper — both are accepted).
 * @param {string} path - internal, for error messages.
 * @returns {string[]} list of human-readable problems (empty === valid).
 */
export const collectStrictSchemaProblems = (schema, path = 'schema') => {
  const problems = [];
  const node = schema && isPlainObject(schema.schema) ? schema.schema : schema;
  if (!isPlainObject(node)) {
    problems.push(`${path}: not an object schema node`);
    return problems;
  }

  const visit = (current, currentPath) => {
    if (!isPlainObject(current)) return;

    // anyOf / oneOf / allOf branches
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
      if (Array.isArray(current[key])) {
        current[key].forEach((branch, index) => visit(branch, `${currentPath}.${key}[${index}]`));
      }
    }

    if (nodeAllowsObject(current) && isPlainObject(current.properties)) {
      const propertyKeys = Object.keys(current.properties);

      if (current.additionalProperties !== false) {
        problems.push(`${currentPath}: object must set "additionalProperties": false`);
      }

      const required = Array.isArray(current.required) ? current.required : null;
      if (!required) {
        problems.push(`${currentPath}: object must supply "required" as an array`);
      } else {
        const requiredSet = new Set(required);
        const missing = propertyKeys.filter((key) => !requiredSet.has(key));
        if (missing.length) {
          problems.push(
            `${currentPath}: every property must be in "required" — missing ${missing.map((key) => `"${key}"`).join(', ')} `
            + `(make an optional field nullable, e.g. { "type": ["string", "null"] }, and keep it in "required")`,
          );
        }
        const unknown = required.filter((key) => !propertyKeys.includes(key));
        if (unknown.length) {
          problems.push(`${currentPath}: "required" lists unknown propert${unknown.length === 1 ? 'y' : 'ies'} ${unknown.map((key) => `"${key}"`).join(', ')}`);
        }
      }

      for (const key of propertyKeys) {
        visit(current.properties[key], `${currentPath}.properties.${key}`);
      }
    }

    if (current.items) visit(current.items, `${currentPath}.items`);
  };

  visit(node, path);
  return problems;
};

/**
 * Throw if `schema` is not a valid strict Structured Output schema.
 * @param {object} schema
 * @param {string} [label] - name used in the thrown error.
 */
export const assertStrictSchema = (schema, label = schema?.name || 'schema') => {
  const problems = collectStrictSchemaProblems(schema, label);
  if (problems.length) {
    const error = new Error(`Invalid strict Structured Output schema "${label}":\n- ${problems.join('\n- ')}`);
    error.code = 'STRICT_SCHEMA_INVALID';
    error.problems = problems;
    throw error;
  }
  return true;
};

/**
 * Every strict `json_schema` this backend sends for question generation /
 * grounding. Keep this list complete so the schema test covers new ones.
 */
export const collectGenerationStrictSchemas = async () => {
  const { generationShardResponseSchema } = await import('../services/groundedGenerationService.js');
  return [
    { label: 'xamigo_generation_shard', schema: generationShardResponseSchema },
    {
      label: 'xamigo_grounding_batch',
      // Mirror of the inline schema in services/groundingValidatorService.js.
      // Kept here as an explicit copy so the guard test does not have to
      // execute that provider call path to reach it.
      schema: {
        name: 'xamigo_grounding_batch',
        strict: true,
        schema: {
          type: 'object', additionalProperties: false, required: ['results'],
          properties: {
            results: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['candidateId', 'supported'],
                properties: { candidateId: { type: 'string' }, supported: { type: 'boolean' } },
              },
            },
          },
        },
      },
    },
  ];
};

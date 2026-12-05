/**
 * Zero-dependency JSON Schema sanitizer and runtime validator for MCP tool
 * arguments. Preserves nested objects, arrays, enums, unions (`anyOf`/`oneOf`),
 * and numeric/string bounds instead of dropping non-primitive fields.
 */

const ALLOWED_SCHEMA_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'anyOf',
  'oneOf',
  'allOf',
  'description',
  'title',
  'default',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'uniqueItems',
]);

const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_NODES = 2_000;

/**
 * Normalize and bound an untrusted external MCP tool `inputSchema` into a safe
 * JSON Schema object suitable for Anthropic, OpenAI, and Gemini tool declarations.
 */
export function sanitizeMcpInputSchema(raw: unknown): Record<string, unknown> {
  let nodes = 0;
  const walk = (node: unknown, depth: number): Record<string, unknown> => {
    if (!node || typeof node !== 'object' || Array.isArray(node) || depth > MAX_SCHEMA_DEPTH || ++nodes > MAX_SCHEMA_NODES) {
      return {};
    }
    const src = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(src)) {
      if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) continue;
      if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
        const props: Record<string, unknown> = {};
        for (const [propName, propDef] of Object.entries(val as Record<string, unknown>)) {
          if (!propName || propName.length > 128) continue;
          props[propName] = walk(propDef, depth + 1);
        }
        out.properties = props;
      } else if (key === 'items') {
        out.items = walk(val, depth + 1);
      } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(val)) {
        out[key] = val.slice(0, 16).map((branch) => walk(branch, depth + 1));
      } else if (key === 'additionalProperties') {
        if (typeof val === 'boolean') out.additionalProperties = val;
        else if (val && typeof val === 'object' && !Array.isArray(val)) out.additionalProperties = walk(val, depth + 1);
      } else if (key === 'required' && Array.isArray(val)) {
        out.required = val.filter((v): v is string => typeof v === 'string');
      } else if (key === 'enum' && Array.isArray(val)) {
        out.enum = val.slice(0, 128);
      } else if (key === 'type') {
        if (typeof val === 'string') out.type = val;
        else if (Array.isArray(val)) out.type = val.filter((v): v is string => typeof v === 'string');
      } else if (key === 'description' && typeof val === 'string') {
        out.description = val.trim().slice(0, 512);
      } else if (key === 'title' && typeof val === 'string') {
        out.title = val.trim().slice(0, 128);
      } else if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' || val === null) {
        out[key] = val;
      }
    }
    return out;
  };

  const sanitized = walk(raw, 0);
  if (sanitized.type !== 'object') sanitized.type = 'object';
  if (!sanitized.properties || typeof sanitized.properties !== 'object') sanitized.properties = {};
  return sanitized;
}

export class McpSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpSchemaError';
  }
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return Boolean(value && typeof value === 'object' && !Array.isArray(value));
    default:
      return true;
  }
}

function validateNode(schema: Record<string, unknown>, value: unknown, path: string, depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) return;

  if ('const' in schema && !Object.is(value, schema.const)) {
    throw new McpSchemaError(`${path} must equal ${JSON.stringify(schema.const)}.`);
  }

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((candidate) => Object.is(candidate, value) || JSON.stringify(candidate) === JSON.stringify(value));
    if (!matched) {
      throw new McpSchemaError(`${path} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}.`);
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const errors: string[] = [];
    let ok = false;
    for (const branch of schema.anyOf) {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) continue;
      try {
        validateNode(branch as Record<string, unknown>, value, path, depth + 1);
        ok = true;
        break;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (!ok) throw new McpSchemaError(`${path} did not match any allowed schema: ${errors[0] ?? 'invalid value'}`);
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matches = 0;
    let firstError = 'invalid value';
    for (const branch of schema.oneOf) {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) continue;
      try {
        validateNode(branch as Record<string, unknown>, value, path, depth + 1);
        matches += 1;
      } catch (err) {
        firstError = err instanceof Error ? err.message : String(err);
      }
    }
    if (matches !== 1) {
      throw new McpSchemaError(
        matches === 0 ? `${path} did not match any expected schema: ${firstError}` : `${path} matched multiple exclusive schemas.`,
      );
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (branch && typeof branch === 'object' && !Array.isArray(branch)) {
        validateNode(branch as Record<string, unknown>, value, path, depth + 1);
      }
    }
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type.filter((t): t is string => typeof t === 'string') : [String(schema.type)];
    if (types.length > 0 && !types.some((t) => matchesType(value, t))) {
      throw new McpSchemaError(`${path} must be of type ${types.join(' | ')}.`);
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      throw new McpSchemaError(`${path} must be at least ${schema.minLength} characters.`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      throw new McpSchemaError(`${path} must be at most ${schema.maxLength} characters.`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      throw new McpSchemaError(`${path} must be >= ${schema.minimum}.`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      throw new McpSchemaError(`${path} must be <= ${schema.maximum}.`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      throw new McpSchemaError(`${path} must be > ${schema.exclusiveMinimum}.`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      throw new McpSchemaError(`${path} must be < ${schema.exclusiveMaximum}.`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      throw new McpSchemaError(`${path} must contain at least ${schema.minItems} items.`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      throw new McpSchemaError(`${path} must contain at most ${schema.maxItems} items.`);
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as Record<string, unknown>;
      for (let i = 0; i < value.length; i++) {
        validateNode(itemSchema, value[i], `${path}[${i}]`, depth + 1);
      }
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : undefined;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && (!Object.hasOwn(obj, reqKey) || obj[reqKey] === undefined)) {
          throw new McpSchemaError(`${path} requires property "${reqKey}".`);
        }
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (props && Object.hasOwn(props, k)) {
        const propSchema = props[k];
        if (propSchema && typeof propSchema === 'object' && !Array.isArray(propSchema)) {
          validateNode(propSchema as Record<string, unknown>, v, `${path}.${k}`, depth + 1);
        }
      } else if (schema.additionalProperties === false) {
        throw new McpSchemaError(`${path} does not accept property "${k}".`);
      } else if (
        schema.additionalProperties &&
        typeof schema.additionalProperties === 'object' &&
        !Array.isArray(schema.additionalProperties)
      ) {
        validateNode(schema.additionalProperties as Record<string, unknown>, v, `${path}.${k}`, depth + 1);
      }
    }
  }
}

/**
 * Validate runtime arguments against a JSON Schema object, returning a shallow
 * cloned plain object (omitting `undefined` keys) or throwing `McpSchemaError`.
 */
export function validateJsonSchema(
  schema: Readonly<Record<string, unknown>> | undefined,
  raw: unknown,
  label: string,
): Record<string, unknown> {
  const input = raw === undefined || raw === null ? {} : raw;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new McpSchemaError(`${label} arguments must be a JSON object.`);
  }
  const obj = input as Record<string, unknown>;
  if (schema) validateNode(schema as Record<string, unknown>, obj, label, 0);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

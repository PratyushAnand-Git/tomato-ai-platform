import type { ChatMessage } from '@tomato/shared';

export interface JsonSchemaValidationResult {
  valid: boolean;
  parsed?: unknown;
  errors: string[];
}

export function extractJsonString(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  return trimmed;
}

function validateValue(value: unknown, schema: Record<string, unknown>, path: string, errors: string[]): void {
  const expectedType = schema.type as string | string[] | undefined;

  if (expectedType) {
    const types = Array.isArray(expectedType) ? expectedType : [expectedType];
    const actualType =
      value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value;

    const matches = types.some((t) => t === actualType || (t === 'number' && actualType === 'integer'));
    if (!matches) {
      errors.push(`${path}: expected type ${types.join('|')}, got ${actualType}`);
      return;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} is not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: string does not match pattern ${schema.pattern}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: number ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: number ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    const itemSchema = schema.items as Record<string, unknown>;
    value.forEach((item, idx) => validateValue(item, itemSchema, `${path}[${idx}]`, errors));
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required as string[]) {
        if (!(reqKey in obj) || obj[reqKey] === undefined) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }
    if (schema.properties && typeof schema.properties === 'object') {
      const props = schema.properties as Record<string, Record<string, unknown>>;
      for (const [k, propSchema] of Object.entries(props)) {
        if (k in obj) {
          validateValue(obj[k], propSchema, `${path}.${k}`, errors);
        }
      }
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(obj)) {
          if (!(k in props)) {
            errors.push(`${path}: unexpected property "${k}"`);
          }
        }
      }
    }
  }
}

export function validateJsonAgainstSchema(rawOutput: string, schema: Record<string, unknown>): JsonSchemaValidationResult {
  const jsonText = extractJsonString(rawOutput);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return {
      valid: false,
      errors: [`Output is not valid JSON: ${(err as Error).message}`],
    };
  }
  const errors: string[] = [];
  validateValue(parsed, schema, '$', errors);
  return {
    valid: errors.length === 0,
    parsed,
    errors,
  };
}

export function buildSchemaRepairMessages(
  originalMessages: ChatMessage[],
  invalidOutput: string,
  schema: Record<string, unknown>,
  errors: string[]
): ChatMessage[] {
  return [
    ...originalMessages,
    { role: 'assistant', content: invalidOutput },
    {
      role: 'user',
      content: [
        'Your previous response failed JSON Schema validation with these errors:',
        ...errors.map((e) => `- ${e}`),
        '',
        'Respond ONLY with a single valid JSON object matching this exact schema (no markdown fences, no prose):',
        JSON.stringify(schema),
      ].join('\n'),
    },
  ];
}

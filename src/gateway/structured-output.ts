import { plainObject, protocolError, parseBoundedJson } from '../tool-protocol.ts';
import { compileOutputSchema, stripSchemaAnnotations, validateOutputValue } from '../prompt-tool-schema.ts';

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DESCRIPTION_MAX_BYTES = 4096;
const VERBOSITY_VALUES = new Set(['low', 'medium', 'high']);

export interface JsonSchemaSpec {
  name: string;
  description?: string | undefined;
  schema: unknown;
  strict?: boolean | undefined;
}

export type NormalizedResponseFormat =
  | { type: 'json_object' }
  | { type: 'json_schema'; json_schema: JsonSchemaSpec };

function failFormat(code = 'INVALID_RESPONSE_FORMAT', status = 400): never {
  throw protocolError(code, status);
}

function assertOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[], code = 'INVALID_RESPONSE_FORMAT'): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) failFormat(code, 400);
  }
}

function validUtf8String(value: unknown): value is string {
  // Node 24 provides String.prototype.isWellFormed (ES2024); the global
  // String augmentation (prompt-tool-schema.ts) types it. Optional call keeps
  // older runtimes returning false instead of throwing.
  if (typeof value !== 'string') return false;
  return value.isWellFormed?.() ?? false;
}

function errorField(error: unknown, key: string): unknown {
  return typeof error === 'object' && error !== null ? (error as Record<string, unknown>)[key] : undefined;
}

function parseJsonSchemaSpec(spec: Record<string, unknown>): Extract<NormalizedResponseFormat, { type: 'json_schema' }> {
  if (typeof spec.name !== 'string' || !NAME_RE.test(spec.name)) failFormat();
  if (spec.description !== undefined) {
    if (!validUtf8String(spec.description) || Buffer.byteLength(spec.description, 'utf8') > DESCRIPTION_MAX_BYTES) {
      failFormat();
    }
  }
  if (spec.strict !== undefined && typeof spec.strict !== 'boolean') failFormat();
  if (!plainObject(spec.schema)) failFormat();
  let compiled;
  try {
    compiled = compileOutputSchema(stripSchemaAnnotations(spec.schema));
  } catch (error) {
    throw protocolError((errorField(error, 'code') as string | undefined) || 'INVALID_RESPONSE_FORMAT', (errorField(error, 'status') as number | undefined) ?? 400);
  }
  return {
    type: 'json_schema',
    json_schema: {
      name: spec.name,
      ...(spec.description !== undefined ? { description: spec.description } : {}),
      schema: compiled,
      ...(spec.strict !== undefined ? { strict: spec.strict } : {}),
    },
  };
}

/** Validate and canonicalize Chat Completions `response_format`. */
export function normalizeChatResponseFormat(responseFormat: unknown): NormalizedResponseFormat | undefined {
  if (responseFormat === undefined) return undefined;
  if (!plainObject(responseFormat)) failFormat();
  const format = responseFormat as Record<string, unknown>;
  if (format.type === 'text') {
    assertOnlyKeys(format, ['type']);
    return undefined;
  }
  if (format.type === 'json_object') {
    assertOnlyKeys(format, ['type']);
    return { type: 'json_object' };
  }
  if (format.type === 'json_schema') {
    assertOnlyKeys(format, ['type', 'json_schema']);
    if (!plainObject(format.json_schema)) failFormat();
    assertOnlyKeys(format.json_schema as Record<string, unknown>, ['name', 'description', 'schema', 'strict']);
    return parseJsonSchemaSpec(format.json_schema as Record<string, unknown>);
  }
  failFormat();
}

/** Validate and canonicalize Responses `text` option (`format` + inert `verbosity`). */
export function normalizeResponsesText(text: unknown): NormalizedResponseFormat | undefined {
  if (text === undefined) return undefined;
  if (!plainObject(text)) failFormat();
  const textObject = text as Record<string, unknown>;
  assertOnlyKeys(textObject, ['format', 'verbosity'], 'UNSUPPORTED_PARAMETER');
  if (textObject.verbosity !== undefined && (typeof textObject.verbosity !== 'string' || !VERBOSITY_VALUES.has(textObject.verbosity))) {
    failFormat();
  }
  const format = textObject.format;
  if (format === undefined) return undefined;
  if (!plainObject(format)) failFormat();
  const formatObject = format as Record<string, unknown>;
  if (formatObject.type === 'text') {
    assertOnlyKeys(formatObject, ['type']);
    return undefined;
  }
  if (formatObject.type === 'json_object') {
    assertOnlyKeys(formatObject, ['type']);
    return { type: 'json_object' };
  }
  if (formatObject.type === 'json_schema') {
    assertOnlyKeys(formatObject, ['type', 'name', 'description', 'schema', 'strict']);
    return parseJsonSchemaSpec(formatObject);
  }
  failFormat();
}

/** Build canonical prompt instructions enforcing structured JSON outputs. */
export function buildStructuredOutputInstruction(responseFormat: NormalizedResponseFormat | null | undefined): string {
  if (!responseFormat) return '';
  if (responseFormat.type === 'json_object') {
    return [
      '# Output Format Constraint (response_format: json_object)',
      'When providing your final assistant answer (not emitting a tool_call fence), output ONLY a single valid UTF-8 JSON object.',
      'Do not include surrounding prose, explanations, or markdown code fences.',
    ].join('\n');
  }
  if (responseFormat.type === 'json_schema') {
    const spec = responseFormat.json_schema;
    return [
      '# Output Format Constraint (response_format: json_schema)',
      `Schema name: ${spec.name}`,
      ...(spec.description ? [`Description: ${spec.description}`] : []),
      ...(spec.strict !== undefined ? [`Strict: ${String(spec.strict)}`] : []),
      'When providing your final assistant answer (not emitting a tool_call fence), output ONLY a single valid UTF-8 JSON value strictly conforming to this JSON Schema.',
      'Do not include surrounding prose, explanations, or markdown code fences:',
      JSON.stringify(spec.schema),
    ].join('\n');
  }
  return '';
}

function stripSoleTopLevelJsonFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```')) return trimmed;
  const firstNl = trimmed.indexOf('\n');
  if (firstNl === -1) return trimmed;
  const header = trimmed.slice(3, firstNl).replace(/\r$/, '');
  if (header !== '' && header !== 'json') return trimmed;
  const beforeClosing = trimmed.slice(firstNl + 1, -3);
  if (!beforeClosing.endsWith('\n')) return trimmed;
  const inner = beforeClosing.endsWith('\r\n') ? beforeClosing.slice(0, -2) : beforeClosing.slice(0, -1);
  return inner.trim();
}

/** Validate final assistant text against normalized `responseFormat`, returning fence-free JSON. */
export function validateStructuredOutputText(content: unknown, responseFormat: NormalizedResponseFormat | null | undefined): unknown {
  if (!responseFormat) return content;
  if (typeof content !== 'string') throw protocolError('INVALID_STRUCTURED_OUTPUT_JSON', 502);
  const candidate = stripSoleTopLevelJsonFence(content);
  let parsed;
  try {
    parsed = parseBoundedJson(candidate, { status: 502 });
  } catch {
    throw protocolError('INVALID_STRUCTURED_OUTPUT_JSON', 502);
  }
  if (responseFormat.type === 'json_object') {
    if (!plainObject(parsed)) throw protocolError('STRUCTURED_OUTPUT_SCHEMA_MISMATCH', 502);
    return candidate;
  }
  if (responseFormat.type === 'json_schema') {
    try {
      validateOutputValue(parsed, responseFormat.json_schema.schema);
    } catch (error) {
      throw protocolError((errorField(error, 'code') as string | undefined) || 'STRUCTURED_OUTPUT_SCHEMA_MISMATCH', 502);
    }
    return candidate;
  }
  return candidate;
}

import { plainObject, protocolError, parseBoundedJson } from '../tool-protocol.ts';
import { errorField } from './native-media-errors.ts';
import { compileOutputSchema, errorCode, stripSchemaAnnotations, TOOL_NAME_RE, validateOutputValue } from '../prompt-tool-schema.ts';
const DESCRIPTION_MAX_BYTES = 4096;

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

function assertOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) failFormat();
  }
}

function parseJsonSchemaSpec(spec: Record<string, unknown>): Extract<NormalizedResponseFormat, { type: 'json_schema' }> {
  if (typeof spec.name !== 'string' || !TOOL_NAME_RE.test(spec.name)) failFormat();
  if (spec.description !== undefined) {
    if (typeof spec.description !== 'string' || !spec.description.isWellFormed() || Buffer.byteLength(spec.description, 'utf8') > DESCRIPTION_MAX_BYTES) {
      failFormat();
    }
  }
  if (spec.strict !== undefined && typeof spec.strict !== 'boolean') failFormat();
  if (!plainObject(spec.schema)) failFormat();
  let compiled;
  try {
    compiled = compileOutputSchema(stripSchemaAnnotations(spec.schema));
  } catch (error) {
    const rawCode = errorCode(error);
    const mappedCode = rawCode === 'TOOL_SIZE_LIMIT' ? 'OUTPUT_SCHEMA_SIZE_LIMIT' : (rawCode || 'INVALID_RESPONSE_FORMAT');
    throw protocolError(mappedCode, (errorField(error, 'status') as number | undefined) ?? 400);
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
  if (responseFormat.type === 'text') {
    assertOnlyKeys(responseFormat, ['type']);
    return undefined;
  }
  if (responseFormat.type === 'json_object') {
    assertOnlyKeys(responseFormat, ['type']);
    return { type: 'json_object' };
  }
  if (responseFormat.type === 'json_schema') {
    assertOnlyKeys(responseFormat, ['type', 'json_schema']);
    if (!plainObject(responseFormat.json_schema)) failFormat();
    assertOnlyKeys(responseFormat.json_schema, ['name', 'description', 'schema', 'strict']);
    return parseJsonSchemaSpec(responseFormat.json_schema);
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
  try {
    validateOutputValue(parsed, responseFormat.json_schema.schema);
  } catch (error) {
    throw protocolError(errorCode(error) || 'STRUCTURED_OUTPUT_SCHEMA_MISMATCH', 502);
  }
  return candidate;
}

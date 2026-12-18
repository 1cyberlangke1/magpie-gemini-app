/** Caller-owned native tool wire codec. Pure protobuf/JSON conversion;
 * zero executor, authentication, network or desktop-app I/O.
 */
import crypto from 'node:crypto';
import { TextDecoder } from 'node:util';
import { parse, lengthDelimited as m, varintField as v, varint as unsignedVarint, MAX_MESSAGE_BYTES, type ProtoField } from './protobuf.ts';
import { buildClientGenerate, buildRequestMetadata, attachmentKindForMime, MUSIC_DESKTOP_CAPABILITIES, NATIVE_VERSION, isWellFormedString, type ClientGenerateIdentifiers, type NativeImageAttachmentInput, type RequestMetadataOptions } from './robin-current.ts';
export const TOOL_LIMITS = Object.freeze({ tools: 64, calls: 32, depth: 16, nodes: 4096, bytes: 256 * 1024, frameBytes: 1024 * 1024 });
// Native ClientCapability wire 379, distinct from in-memory enum 394 or metadata CapabilityType.
const CLIENT_TOOLS_CAPABILITY = 379;
// The proven Mac client locks BOTH the Argon mode and the deep-thinking level on
// every request. Sending mode alone was a fidelity gap, not a deliberate choice.
const ARGON_MODE_CATEGORY = 8;
const ARGON_THINKING_LEVEL = 2;
export class ConsumerToolError extends Error {
  code: string;
  status: number;
  constructor(code: string, status = 400) { super('Native consumer tool bridge request failed'); this.name = 'ConsumerToolError'; this.code = code; this.status = status; }
}
export function rejectTool(code: string, status = 400): never { throw new ConsumerToolError(code, status); }
const utf8 = new TextDecoder('utf-8', { fatal: true });
const cat = (...parts: readonly Buffer[]): Buffer => Buffer.concat(parts);
const s = (n: number, value: string): Buffer => m(n, Buffer.from(value));
const object = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
function string(value: unknown, max = TOOL_LIMITS.bytes, empty = true): string {
  if (typeof value !== 'string' || (!empty && !value.length) || Buffer.byteLength(value) > max || !isWellFormedString(value) || value.charCodeAt(0) === 0xfeff) rejectTool('INVALID_TOOL_STRING');
  return value;
}
function checkAllowedKeys(value: unknown, allowed: ReadonlySet<string>): void {
  if (!object(value)) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
  }
}
interface ToolBudget {
  nodes: number;
}
function tick(budget: ToolBudget, depth: number): void { if (++budget.nodes > TOOL_LIMITS.nodes || depth > TOOL_LIMITS.depth) rejectTool('TOOL_SIZE_LIMIT'); }
const SCHEMA_ANNOTATIONS = ['\u0024schema', '\u0024id', 'title', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly', 'format'];
const TOOL_OUTER_KEYS: ReadonlySet<string> = new Set(['type', 'function']);
const TOOL_FN_KEYS: ReadonlySet<string> = new Set(['name', 'description', 'parameters', 'strict']);
const ANY_OF_SCHEMA_KEYS: ReadonlySet<string> = new Set(['anyOf', 'description', 'nullable', 'type', ...SCHEMA_ANNOTATIONS]);
const ANY_OF_BRANCH_KEYS: ReadonlySet<string> = new Set(['type', 'const', ...SCHEMA_ANNOTATIONS]);
const CONST_SCHEMA_KEYS: ReadonlySet<string> = new Set(['type', 'const', 'description', 'nullable', ...SCHEMA_ANNOTATIONS]);
const WIRE_SCHEMA_KEYS: ReadonlySet<string> = new Set(['type', 'description', 'nullable', 'enum', 'items', 'properties', 'required', 'additionalProperties', 'minimum', 'maximum', ...SCHEMA_ANNOTATIONS]);
const types: Readonly<Record<string, number>> = Object.freeze({ string: 1, number: 2, integer: 3, boolean: 4, array: 5, object: 6, null: 7 });
// TypeBox/PI represents string options as anyOf string const branches.
// Only this exact enum-equivalent form is supported, not arbitrary unions.
function literalSchema(schema: unknown): Record<string, unknown> {
  if (!object(schema)) return schema as Record<string, unknown>;
  if (Object.hasOwn(schema, 'anyOf')) {
    checkAllowedKeys(schema, ANY_OF_SCHEMA_KEYS);
    const anyOf: unknown = schema.anyOf;
    if ((schema.type !== undefined && schema.type !== 'string') || !Array.isArray(anyOf) || !anyOf.length || anyOf.length > 128) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
    const branches: readonly unknown[] = anyOf;
    const values = branches.map((branch: unknown): string => {
      checkAllowedKeys(branch, ANY_OF_BRANCH_KEYS);
      if (!object(branch)) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
      const branchConst: unknown = branch.const;
      if (branch.type !== 'string' || typeof branchConst !== 'string') rejectTool('UNSUPPORTED_TOOL_SCHEMA');
      return branchConst;
    });
    if (new Set(values).size !== values.length) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
    const rest: Record<string, unknown> = { ...schema };
    delete rest.anyOf;
    return { ...rest, type: 'string', enum: values };
  }
  if (Object.hasOwn(schema, 'const')) {
    checkAllowedKeys(schema, CONST_SCHEMA_KEYS);
    if (schema.type !== 'string' || typeof schema.const !== 'string') rejectTool('UNSUPPORTED_TOOL_SCHEMA');
    const { const: value, ...rest } = schema;
    return { ...rest, enum: [value] };
  }
  return schema;
}
function schemaWire(inputSchema: unknown, budget: ToolBudget, depth = 0): Buffer {
  tick(budget, depth);
  const schema: Record<string, unknown> = literalSchema(inputSchema);
  checkAllowedKeys(schema, WIRE_SCHEMA_KEYS);
  const schemaType: unknown = schema.type;
  if (typeof schemaType !== 'string' || !Object.hasOwn(types, schemaType)) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
  // Numeric bounds are retained in the prompt/registry and enforced locally;
  // no unproven native schema wire fields are invented for these constraints.
  for (const key of ['minimum', 'maximum']) {
    const bound: unknown = schema[key];
    if (bound !== undefined && (!['number', 'integer'].includes(schemaType) || typeof bound !== 'number' || !Number.isFinite(bound))) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
  }
  const minimum: unknown = schema.minimum;
  const maximum: unknown = schema.maximum;
  if (typeof minimum === 'number' && typeof maximum === 'number' && minimum > maximum) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
  const typeCode: number | undefined = types[schemaType];
  if (typeCode === undefined) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
  const out: Buffer[] = [v(1, typeCode)];
  if (schema.description !== undefined) out.push(s(3, string(schema.description)));
  if (schema.nullable !== undefined) { if (typeof schema.nullable !== 'boolean') rejectTool('UNSUPPORTED_TOOL_SCHEMA'); out.push(v(4, Number(schema.nullable))); }
  const enumValue: unknown = schema.enum;
  if (enumValue !== undefined) {
    if (schemaType !== 'string' || !Array.isArray(enumValue) || !enumValue.length || enumValue.length > 128 || new Set(enumValue).size !== enumValue.length) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
    const enumItems: readonly unknown[] = enumValue;
    for (const item of enumItems) out.push(s(5, string(item)));
  }
  const itemsValue: unknown = schema.items;
  if (schemaType === 'array') { if (!itemsValue) rejectTool('UNSUPPORTED_TOOL_SCHEMA'); out.push(m(6, schemaWire(itemsValue, budget, depth + 1))); }
  else if (itemsValue !== undefined) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
  if (schemaType === 'object') {
    const propsValue: unknown = schema.properties === undefined ? {} : schema.properties;
    if (!object(propsValue)) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
    const props: Record<string, unknown> = propsValue;
    for (const [name, child] of Object.entries(props)) out.push(m(7, cat(s(1, string(name, 256, false)), m(2, schemaWire(child, budget, depth + 1)))));
    const requiredValue: unknown = schema.required;
    if (requiredValue !== undefined) {
      if (!Array.isArray(requiredValue) || new Set(requiredValue).size !== requiredValue.length) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
      const requiredItems: readonly unknown[] = requiredValue;
      for (const name of requiredItems) { if (typeof name !== 'string' || !Object.hasOwn(props, name)) rejectTool('UNSUPPORTED_TOOL_SCHEMA'); out.push(s(8, name)); }
    }
    // No guessed wire flag: this restriction is checked locally on every call.
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
  } else if (schema.properties !== undefined || schema.required !== undefined || schema.additionalProperties !== undefined) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
  return Buffer.concat(out);
}
/** Current-image Beyond_Schema encoder shared by the legacy Mac facade. */
export function encodeConsumerToolSchema(schema: unknown): Buffer {
  const bytes = schemaWire(schema, { nodes: 0 });
  if (bytes.length > TOOL_LIMITS.bytes) rejectTool('TOOL_SIZE_LIMIT');
  return bytes;
}
export interface CompiledConsumerTool {
  name: string;
  parameters: unknown;
  declaration: Buffer;
}
export type ConsumerToolRegistry = Map<string, CompiledConsumerTool>;

export function compileConsumerTools(tools: readonly unknown[] = [], toolChoice: string = 'auto'): ConsumerToolRegistry {
  if (!['auto', 'none'].includes(toolChoice)) rejectTool('UNSUPPORTED_TOOL_CHOICE');
  if (!Array.isArray(tools) || tools.length > TOOL_LIMITS.tools) rejectTool('TOOL_SIZE_LIMIT');
  const registry: ConsumerToolRegistry = new Map(), seenNames = new Set<string>(), budget: ToolBudget = { nodes: 0 }; let size = 0;
  const skipRegistry = toolChoice === 'none';
  for (const tool of tools) {
    checkAllowedKeys(tool, TOOL_OUTER_KEYS);
    if (!object(tool)) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
    if (tool.type !== 'function') rejectTool('UNSUPPORTED_TOOL_TYPE');
    const fnValue: unknown = tool.function; checkAllowedKeys(fnValue, TOOL_FN_KEYS);
    if (!object(fnValue)) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
    const fn: Record<string, unknown> = fnValue;
    const toolName: unknown = fn.name;
    if (typeof toolName !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(toolName) || seenNames.has(toolName)) rejectTool('INVALID_TOOL_DECLARATION');
    seenNames.add(toolName);
    if (fn.strict !== undefined && fn.strict !== false) rejectTool('UNSUPPORTED_TOOL_SCHEMA');
    const parameters: unknown = fn.parameters === undefined ? { type: 'object', properties: {} } : fn.parameters;
    if (!object(parameters) || parameters.type !== 'object') rejectTool('UNSUPPORTED_TOOL_SCHEMA');
    const parameterBytes = schemaWire(parameters, budget);
    const declaration = cat(s(1, toolName), ...(fn.description === undefined ? [] : [s(2, string(fn.description))]), m(3, parameterBytes));
    size += declaration.length; if (size > TOOL_LIMITS.bytes) rejectTool('TOOL_SIZE_LIMIT');
    if (skipRegistry) continue;
    const clonedParameters: unknown = JSON.parse(JSON.stringify(parameters));
    registry.set(toolName, { name: toolName, parameters: clonedParameters, declaration });
  }
  return skipRegistry ? new Map<string, CompiledConsumerTool>() : registry;
}
function safeParse(bytes: Uint8Array, code: string): ProtoField[] {
  try {
    return parse(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  } catch {
    rejectTool(code, 502);
  }
}
function findOneField(fields: readonly ProtoField[], number: number, wire = 2, required = true): Buffer | undefined {
  let match: ProtoField | undefined;
  for (const field of fields) {
    if (field.number !== number) continue;
    if (match !== undefined || field.wire !== wire) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
    match = field;
  }
  if (required && match === undefined) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
  return match?.payload;
}
function nativeTextFromFields(fields: readonly ProtoField[], number: number, max = TOOL_LIMITS.bytes, empty = false): string {
  try { return string(utf8.decode(findOneField(fields, number)), max, empty); } catch { rejectTool('INVALID_NATIVE_TOOL_EVENT', 502); }
}
function scalar(bytes: Buffer): number { let value = 0n; for (const [i, byte] of bytes.entries()) value |= BigInt(byte & 127) << BigInt(7 * i); if (value > BigInt(Number.MAX_SAFE_INTEGER)) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502); return Number(value); }
function googleValue(bytes: Buffer, budget: ToolBudget, depth: number): unknown {
  tick(budget, depth); const fields = safeParse(bytes, 'INVALID_NATIVE_ARGUMENTS');
  if (fields.length !== 1) rejectTool('INVALID_NATIVE_ARGUMENTS', 502);
  const f = fields[0];
  if (f === undefined) rejectTool('INVALID_NATIVE_ARGUMENTS', 502);
  if (f.number === 1 && f.wire === 0 && scalar(f.payload) === 0) return null;
  if (f.number === 2 && f.wire === 1) { const n = f.payload.readDoubleLE(); if (!Number.isFinite(n)) rejectTool('INVALID_NATIVE_ARGUMENTS', 502); return n; }
  if (f.number === 3 && f.wire === 2) { try { return utf8.decode(f.payload); } catch { rejectTool('INVALID_NATIVE_ARGUMENTS', 502); } }
  if (f.number === 4 && f.wire === 0) { const n = scalar(f.payload); if (n > 1) rejectTool('INVALID_NATIVE_ARGUMENTS', 502); return n === 1; }
  if (f.number === 5 && f.wire === 2) return googleStruct(f.payload, budget, depth + 1);
  if (f.number === 6 && f.wire === 2) return safeParse(f.payload, 'INVALID_NATIVE_ARGUMENTS').map(item => { if (item.number !== 1 || item.wire !== 2) rejectTool('INVALID_NATIVE_ARGUMENTS', 502); return googleValue(item.payload, budget, depth + 1); });
  rejectTool('INVALID_NATIVE_ARGUMENTS', 502);
}
function googleStruct(bytes: Buffer, budget: ToolBudget = { nodes: 0 }, depth = 0): Record<string, unknown> {
  tick(budget, depth); const result: Record<string, unknown> = {};
  for (const item of safeParse(bytes, 'INVALID_NATIVE_ARGUMENTS')) {
    if (item.number !== 1 || item.wire !== 2) rejectTool('INVALID_NATIVE_ARGUMENTS', 502);
    const itemFields = safeParse(item.payload, 'INVALID_NATIVE_TOOL_EVENT');
    const name = nativeTextFromFields(itemFields, 1, 256, true);
    if (Object.hasOwn(result, name)) rejectTool('INVALID_NATIVE_ARGUMENTS', 502);
    const valueBytes = findOneField(itemFields, 2);
    if (valueBytes === undefined) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
    Object.defineProperty(result, name, { value: googleValue(valueBytes, budget, depth + 1), enumerable: true, writable: true, configurable: true });
  }
  return result;
}
function validateArguments(value: unknown, inputSchema: unknown, depth = 0): void {
  if (depth > TOOL_LIMITS.depth) rejectTool('TOOL_SIZE_LIMIT');
  const schema: Record<string, unknown> = literalSchema(inputSchema);
  if (value === null && (schema.nullable || schema.type === 'null')) return;
  const good = schema.type === 'object' ? object(value) : schema.type === 'array' ? Array.isArray(value) : schema.type === 'integer' ? Number.isSafeInteger(value) : schema.type === 'number' ? typeof value === 'number' && Number.isFinite(value) : schema.type === 'null' ? value === null : typeof value === schema.type;
  const enumValue = schema.enum as readonly unknown[] | undefined;
  if (!good || (enumValue && !enumValue.includes(value))) rejectTool('NATIVE_ARGUMENT_SCHEMA_MISMATCH', 502);
  if (typeof value === 'number' && ((schema.minimum !== undefined && value < (schema.minimum as number)) || (schema.maximum !== undefined && value > (schema.maximum as number)))) rejectTool('NATIVE_ARGUMENT_SCHEMA_MISMATCH', 502);
  if (schema.type === 'object') {
    const props = (schema.properties ?? {}) as Record<string, unknown>;
    const requiredItems = (schema.required ?? []) as readonly string[];
    const valueRecord = value as Record<string, unknown>;
    for (const key of requiredItems) if (!Object.hasOwn(valueRecord, key)) rejectTool('NATIVE_ARGUMENT_SCHEMA_MISMATCH', 502);
    for (const [key, child] of Object.entries(valueRecord)) {
      if (Object.hasOwn(props, key)) validateArguments(child, props[key], depth + 1);
      else if (schema.additionalProperties === false) rejectTool('NATIVE_ARGUMENT_SCHEMA_MISMATCH', 502);
    }
  }
  if (schema.type === 'array') for (const item of value as readonly unknown[]) validateArguments(item, schema.items, depth + 1);
}
/** Shared schema validation for already structured legacy IPC arguments. */
export function validateConsumerToolArguments(value: unknown, schema: unknown): void {
  validateArguments(value, schema);
}
export interface DecodedToolCall {
  name: string;
  functionId: string;
  argumentsJson: string;
}
export interface DecodedConsumerOperationEnded {
  ended: true;
}
export interface DecodedConsumerOperationActive {
  ended: false;
  operationId: Buffer;
  calls: DecodedToolCall[];
}
export type DecodedConsumerOperation = DecodedConsumerOperationEnded | DecodedConsumerOperationActive;
/** PRIVATE result: operationId/functionId are never consumer-visible/loggable. */
export function decodeConsumerOperation(bytes: Buffer, registry: ConsumerToolRegistry): DecodedConsumerOperation {
  if (!Buffer.isBuffer(bytes) || bytes.length > TOOL_LIMITS.frameBytes) rejectTool('TOOL_SIZE_LIMIT', 502);
  const outerFields = safeParse(bytes, 'INVALID_NATIVE_TOOL_EVENT');
  const request = findOneField(outerFields, 1, 2, false), end = findOneField(outerFields, 2, 2, false);
  if (request !== undefined && end !== undefined) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
  if (request === undefined) { if (end?.length === 0) return { ended: true }; rejectTool('INVALID_NATIVE_TOOL_EVENT', 502); }
  const requestFields = safeParse(request, 'INVALID_NATIVE_TOOL_EVENT');
  const id = findOneField(requestFields, 1);
  if (id === undefined) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
  const idFields = safeParse(id, 'INVALID_NATIVE_TOOL_EVENT'), binary = findOneField(idFields, 1);
  if (binary === undefined) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
  if (idFields.length !== 1 || !binary.length || binary.length > 4096) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
  if (requestFields.some(field => field.number === 2)) rejectTool('UNSUPPORTED_OPERATION_DEPENDENCIES', 502);
  const skip = findOneField(requestFields, 4, 0, false);
  if (skip && scalar(skip) !== 0) rejectTool('UNSUPPORTED_SKIP_RESULTS', 502);
  const argsBytes = findOneField(requestFields, 3);
  if (argsBytes === undefined) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
  const argsFields = safeParse(argsBytes, 'INVALID_NATIVE_TOOL_EVENT');
  const callBytes = findOneField(argsFields, 1082);
  if (callBytes === undefined) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
  const calls = decodeClientFunctionCallArgs(callBytes, registry);
  return { ended: false, operationId: Buffer.from(id), calls };
}
/** PRIVATE common payload for ProcessQuery and Notify; never log returned IDs/args. */
export function decodeClientFunctionCallArgs(bytes: Buffer, registry: ConsumerToolRegistry): DecodedToolCall[] {
  if (!Buffer.isBuffer(bytes) || bytes.length > TOOL_LIMITS.frameBytes) rejectTool('TOOL_SIZE_LIMIT', 502);
  const callFields = safeParse(bytes, 'INVALID_NATIVE_TOOL_EVENT');
  if (!callFields.length || callFields.length > TOOL_LIMITS.calls || callFields.some(field => field.number !== 1 || field.wire !== 2)) rejectTool('INVALID_NATIVE_TOOL_EVENT', 502);
  const ids = new Set<string>();
  return callFields.map(field => {
    const entryFields = safeParse(field.payload, 'INVALID_NATIVE_TOOL_EVENT');
    const name = nativeTextFromFields(entryFields, 1, 64), functionId = nativeTextFromFields(entryFields, 2, 4096);
    if (!registry.has(name)) rejectTool('UNDECLARED_NATIVE_TOOL', 502);
    if (ids.has(functionId)) rejectTool('DUPLICATE_NATIVE_TOOL_ID', 502); ids.add(functionId);
    const argumentsValue = googleStruct(findOneField(entryFields, 3, 2, false) ?? Buffer.alloc(0));
    const entry = registry.get(name);
    if (entry === undefined) rejectTool('UNDECLARED_NATIVE_TOOL', 502);
    validateArguments(argumentsValue, entry.parameters);
    const argumentsJson = JSON.stringify(argumentsValue);
    if (Buffer.byteLength(argumentsJson) > TOOL_LIMITS.bytes) rejectTool('TOOL_SIZE_LIMIT', 502);
    return { name, functionId, argumentsJson };
  });
}
function sequence(value: unknown): Buffer {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 0x7fffffff) rejectTool('INVALID_TURN_SEQUENCE');
  return v(1, value as number);
}
/** Standard role:tool content is encoded verbatim as Beyond_Struct { output: string }
 * using Beyond Value string field 3.
 */
export interface ConsumerOperationForResults {
  ended?: boolean | undefined;
  operationId?: Buffer | undefined;
  calls?: unknown;
}

export function encodeConsumerResults(operation: ConsumerOperationForResults | null | undefined, contents: unknown, turnSequence: unknown): Buffer {
  if (!operation || operation.ended || !Buffer.isBuffer(operation.operationId)) rejectTool('INVALID_TOOL_RESULTS');
  const responses = encodeClientFunctionCallResult(operation.calls, contents);
  const result = cat(m(1, operation.operationId), m(2, m(1, m(1002, responses))));
  return cat(sequence(turnSequence), m(1011, m(1, result)));
}
/** PRIVATE common result; names/IDs are copied from a decoded call, never minted. */
export function encodeClientFunctionCallResult(calls: unknown, contents: unknown): Buffer {
  if (!Array.isArray(calls) || !calls.length || calls.length > TOOL_LIMITS.calls || !Array.isArray(contents) || contents.length !== calls.length) rejectTool('INVALID_TOOL_RESULTS');
  const callList: readonly unknown[] = calls;
  const contentList: readonly unknown[] = contents;
  const ids = new Set<string>();
  return cat(...callList.map((call: unknown, i: number): Buffer => {
    const callRecord: Readonly<Record<string, unknown>> | null = typeof call === 'object' && call !== null ? call as Readonly<Record<string, unknown>> : null;
    const name = string(callRecord?.name, 64, false), functionId = string(callRecord?.functionId, 4096, false);
    if (ids.has(functionId)) rejectTool('INVALID_TOOL_RESULTS'); ids.add(functionId);
    return m(1, cat(s(1, name), s(2, functionId), m(3, m(1, cat(s(1, 'output'), m(2, s(3, string(contentList[i]))))))));
  }));
}
export const encodeConsumerResultsEnd = (turnSequence: unknown): Buffer => cat(sequence(turnSequence), m(1011, m(2, Buffer.alloc(0))));
export interface ConsumerToolInitialOptions {
  userText?: string | undefined;
  images?: readonly NativeImageAttachmentInput[] | undefined;
  systemText?: string | undefined;
  tools?: readonly unknown[] | undefined;
  toolChoice?: string | undefined;
  turnSequence?: number | undefined;
  clientMetadata?: RequestMetadataOptions | undefined;
  identifiers?: ClientGenerateIdentifiers | undefined;
  continuation?: Buffer | undefined;
  agentChat?: boolean | undefined;
  clientToolsFeature?: boolean | undefined;
  operationFeature?: boolean | undefined;
  halfCloseFeature?: boolean | undefined;
  localSession?: boolean | undefined;
  clientToolsCapability?: boolean | undefined;
  clientFunctionCapabilities?: boolean | undefined;
  ownedDeviceId?: string | undefined;
  modeCategory?: number | null | undefined;
  thinkingLevel?: number | null | undefined;
  temporaryChat?: boolean | undefined;
  allowNativeTools?: boolean | undefined;
  nativeToolMode?: string | null | undefined;
  smartModelSelection?: boolean | undefined;
  videoAspectRatio?: string | undefined;
  videoFormat?: string | undefined;
}

export function buildConsumerToolInitial({ userText, images = [], systemText, tools = [], toolChoice = 'auto', turnSequence = 1, clientMetadata, identifiers, continuation, agentChat = false, clientToolsFeature = false, operationFeature = true, halfCloseFeature = false, localSession = false, clientToolsCapability = false, clientFunctionCapabilities = false, ownedDeviceId, modeCategory, thinkingLevel = ARGON_THINKING_LEVEL, temporaryChat = true, allowNativeTools = false, nativeToolMode = null, smartModelSelection = false, videoAspectRatio = '16:9', videoFormat = 'mp4' }: ConsumerToolInitialOptions = {}, { maxInputBytes = TOOL_LIMITS.bytes }: { maxInputBytes?: number | undefined } = {}): Buffer {
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || maxInputBytes > MAX_MESSAGE_BYTES) rejectTool('INVALID_NATIVE_INPUT_LIMIT');
  string(userText, maxInputBytes); if (systemText !== undefined) string(systemText); if (typeof allowNativeTools !== 'boolean') rejectTool('INVALID_NATIVE_TOOLS_PERMISSION'); if (nativeToolMode !== null && nativeToolMode !== 'google' && nativeToolMode !== 'youtube_tool' && nativeToolMode !== 'image_generation' && nativeToolMode !== 'music_generation' && nativeToolMode !== 'video_generation') rejectTool('INVALID_NATIVE_TOOL_MODE'); if (nativeToolMode !== null && !allowNativeTools) rejectTool('INVALID_NATIVE_TOOL_MODE'); if (allowNativeTools && tools.length) rejectTool('NATIVE_TOOLS_WITH_DECLARATIONS'); if (typeof agentChat !== 'boolean') rejectTool('INVALID_AGENT_CONTEXT'); if (typeof clientToolsFeature !== 'boolean') rejectTool('INVALID_CLIENT_TOOLS_FEATURE'); if (typeof operationFeature !== 'boolean') rejectTool('INVALID_OPERATION_FEATURE'); if (typeof halfCloseFeature !== 'boolean') rejectTool('INVALID_HALF_CLOSE_FEATURE'); if (typeof localSession !== 'boolean') rejectTool('INVALID_LOCAL_SESSION'); if (typeof clientToolsCapability !== 'boolean') rejectTool('INVALID_CLIENT_TOOLS_CAPABILITY'); if (typeof clientFunctionCapabilities !== 'boolean') rejectTool('INVALID_CLIENT_FUNCTION_CAPABILITIES');
  if (typeof smartModelSelection !== 'boolean') rejectTool('INVALID_SMART_MODEL_SELECTION');
  if (allowNativeTools) {
    if (!Array.isArray(images)) rejectTool('NATIVE_SEARCH_MEDIA_UNSUPPORTED');
    const imageList: readonly unknown[] = images;
    if (imageList.length) {
      if (nativeToolMode !== 'google' && nativeToolMode !== 'image_generation' && nativeToolMode !== 'video_generation') {
        rejectTool(
          nativeToolMode === 'youtube_tool'
            ? 'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED'
            : nativeToolMode === 'music_generation'
              ? 'NATIVE_MUSIC_GENERATION_MEDIA_UNSUPPORTED'
              : 'NATIVE_SEARCH_IMAGES_UNSUPPORTED',
        );
      }
      if (imageList.some(img => !object(img) || attachmentKindForMime(img.mimeType) !== 'image')) {
        rejectTool(
          nativeToolMode === 'image_generation'
            ? 'NATIVE_IMAGE_GENERATION_MEDIA_UNSUPPORTED'
            : nativeToolMode === 'video_generation'
              ? 'NATIVE_VIDEO_GENERATION_MEDIA_UNSUPPORTED'
              : 'NATIVE_SEARCH_MEDIA_UNSUPPORTED',
        );
      }
    }
  }
  if(ownedDeviceId!==undefined&&(typeof ownedDeviceId!=='string'||!/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(ownedDeviceId)))rejectTool('INVALID_OWNED_DEVICE_ID');if(ownedDeviceId!==undefined&&!localSession)rejectTool('OWNED_DEVICE_REQUIRES_LOCAL_SESSION');
  const registry = compileConsumerTools(tools, toolChoice);if(localSession&&!registry.size)rejectTool('LOCAL_TOOLS_REQUIRED');if((clientToolsCapability||clientFunctionCapabilities)&&!registry.size)rejectTool('TOOL_CAPABILITY_REQUIRES_DECLARATIONS');
  if (halfCloseFeature && (!registry.size || !clientToolsFeature)) rejectTool('HALF_CLOSE_REQUIRES_CLIENT_TOOLS');
  if (!operationFeature && (!registry.size || !clientToolsFeature)) rejectTool('OPERATION_OMISSION_REQUIRES_CLIENT_TOOLS');
  if (halfCloseFeature && !operationFeature) rejectTool('HALF_CLOSE_REQUIRES_OPERATION_FEATURE');
  const imageGenerationCapabilities = nativeToolMode === 'image_generation';
  const musicGenerationCapabilities = nativeToolMode === 'music_generation';
  const videoGenerationCapabilities = nativeToolMode === 'video_generation';
  const metadata: RequestMetadataOptions = { ...(clientMetadata ?? { clientType: 21, languageCode: 'en', interfaceLanguageCode: 'en', clientVersion: NATIVE_VERSION, clientInstanceId: crypto.randomUUID(), triggerType: 1, uiSource: 1 }), clientFunctionCapabilities, imageGenerationCapabilities, musicGenerationCapabilities, videoGenerationCapabilities };
  const omitThinking = smartModelSelection && thinkingLevel === null;
  if (!omitThinking && (thinkingLevel === null || !Number.isSafeInteger(thinkingLevel) || thinkingLevel < 0 || thinkingLevel > 4)) rejectTool('INVALID_THINKING_LEVEL');
  if (typeof temporaryChat !== 'boolean') rejectTool('INVALID_TEMPORARY_CHAT');
  const disableNativeTools = !(registry.size || allowNativeTools);
  const base = buildClientGenerate({ userText, images, systemText, identifiers, clientMetadata: metadata, temporaryChat, smartModelSelection, disableNativeTools, generateMessageTree: imageGenerationCapabilities || musicGenerationCapabilities || videoGenerationCapabilities, musicGeneration: musicGenerationCapabilities, videoGeneration: videoGenerationCapabilities, videoAspectRatio, videoFormat });
  const desktopInfo = cat(...[...registry.values()].map(tool => m(2, tool.declaration)), ...(ownedDeviceId===undefined?[]:[s(6,ownedDeviceId)]), ...(clientToolsCapability ? [m(7, unsignedVarint(CLIENT_TOOLS_CAPABILITY))] : []));
  const musicDesktopInfo = musicGenerationCapabilities ? m(3, m(7, Buffer.concat(MUSIC_DESKTOP_CAPABILITIES.map(unsignedVarint)))) : null;
  const omitMode = smartModelSelection && (modeCategory === undefined || modeCategory === null);
  const requestedMode = omitMode ? null : (modeCategory === undefined ? ARGON_MODE_CATEGORY : modeCategory);
  if (!omitMode && (requestedMode === null || !Number.isSafeInteger(requestedMode) || requestedMode < 0 || requestedMode > 255)) rejectTool('INVALID_MODE_CATEGORY');
  const template = cat(base, ...(omitMode ? [] : [v(47, requestedMode as number)]), ...(omitThinking ? [] : [v(48, thinkingLevel as number)]), ...(agentChat ? [v(49, 1)] : []), ...(registry.size ? [m(51, cat(...(ownedDeviceId===undefined?[]:[s(1,ownedDeviceId)]),m(3, desktopInfo), ...(localSession ? [v(5, 1)] : [])))] : musicDesktopInfo ? [m(51, musicDesktopInfo)] : []));
  if (continuation !== undefined && !Buffer.isBuffer(continuation)) rejectTool('INVALID_OWN_CONTINUATION');
  // Proven empty InitialRequest.ext1013 marker; NOT an outer update carrier or declaration list.
  const initial = cat(m(1, buildRequestMetadata(metadata)), ...(continuation === undefined ? [] : [m(6, continuation)]), m(1001, m(1, template)), m(1004, Buffer.alloc(0)), ...(registry.size && operationFeature ? [m(1009, Buffer.alloc(0))] : []), ...(halfCloseFeature ? [m(1010, Buffer.alloc(0))] : []), ...(clientToolsFeature ? [m(1013, Buffer.alloc(0))] : []));
  return cat(sequence(turnSequence), m(1000, initial));
}

import crypto from 'node:crypto';
import { hasControlChars } from './text-guards.ts';

// Lib ES2023 lacks String.prototype.isWellFormed (ES2024); Node 24 provides it at runtime.
// Input: none. Output: global String augmentation. Expected: .isWellFormed() callable typedly.
declare global {
  interface String {
    isWellFormed(): boolean;
  }
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
export type SchemaValue = boolean | JsonObject;
export interface ToolSchemaError extends Error {
  code: string;
  status: number;
  param?: string | null;
}
export interface CompiledTool {
  name: string;
  parameters: SchemaValue;
}
interface JsonTreeState {
  nodes: number;
  bytes?: number;
}
interface JsonTreeLimits {
  maxNodes?: number;
  maxBytes?: number;
  paramPrefix?: string | null;
}

export const DEFAULT_MAX_PROMPT_TOOLS = 256;
export const MIN_PROMPT_TOOLS = 1;
export const MAX_PROMPT_TOOLS = 512;
export const DEFAULT_MAX_TOOL_DECLARATION_BYTES = 512 * 1024;
export const MIN_TOOL_DECLARATION_BYTES = 16 * 1024;
export const MAX_TOOL_DECLARATION_BYTES = 1024 * 1024;
export const MAX_TOOL_DECLARATION_NODES = 32768;

export interface PromptToolLimits {
  readonly bytes: number;
  readonly declarationBytes: number;
  readonly depth: number;
  readonly nodes: number;
  readonly declarationNodes: number;
  readonly tools: number;
  readonly work: number;
}
export interface PromptToolLimitsInput {
  maxTools?: unknown;
  tools?: unknown;
  maxDeclarationBytes?: unknown;
  declarationBytes?: unknown;
}

export const PROMPT_TOOL_LIMITS: PromptToolLimits = Object.freeze({
  bytes: 256 * 1024,
  declarationBytes: DEFAULT_MAX_TOOL_DECLARATION_BYTES,
  depth: 16,
  nodes: 4096,
  declarationNodes: Math.floor(DEFAULT_MAX_TOOL_DECLARATION_BYTES / 32),
  tools: DEFAULT_MAX_PROMPT_TOOLS,
  work: 65536,
});
const LIMITS = PROMPT_TOOL_LIMITS;

function error(code: string, message: string = code, status: number = 400, param: string | null = null): ToolSchemaError {
  const e = new Error(message) as ToolSchemaError;
  e.code = code; e.status = status;
  if (param !== null) e.param = param;
  return e;
}

export function resolvePromptToolLimits(options?: PromptToolLimitsInput | PromptToolLimits | null): PromptToolLimits {
  if (options === undefined || options === null) return LIMITS;
  if (options === LIMITS) return LIMITS;
  if (typeof options !== 'object' || Array.isArray(options)) throw error('INVALID_TOOL_LIMITS');
  const opts = options as PromptToolLimitsInput;
  const rawTools = opts.maxTools !== undefined ? opts.maxTools : opts.tools;
  const rawBytes = opts.maxDeclarationBytes !== undefined ? opts.maxDeclarationBytes : opts.declarationBytes;
  const tools = rawTools === undefined ? DEFAULT_MAX_PROMPT_TOOLS : rawTools;
  const declarationBytes = rawBytes === undefined ? DEFAULT_MAX_TOOL_DECLARATION_BYTES : rawBytes;
  if (typeof tools !== 'number' || !Number.isSafeInteger(tools) || tools < MIN_PROMPT_TOOLS || tools > MAX_PROMPT_TOOLS) {
    throw error('INVALID_MAX_TOOLS');
  }
  if (typeof declarationBytes !== 'number' || !Number.isSafeInteger(declarationBytes) || declarationBytes < MIN_TOOL_DECLARATION_BYTES || declarationBytes > MAX_TOOL_DECLARATION_BYTES) {
    throw error('INVALID_MAX_TOOL_DECLARATION_BYTES');
  }
  if (tools === LIMITS.tools && declarationBytes === LIMITS.declarationBytes) return LIMITS;
  const declarationNodes = Math.min(MAX_TOOL_DECLARATION_NODES, Math.floor(declarationBytes / 32));
  return Object.freeze({
    ...LIMITS,
    tools,
    declarationBytes,
    declarationNodes,
  });
}

const declaration = (message: string): ToolSchemaError => error('INVALID_TOOL_DECLARATION', message);
const badSchema = (message: string): ToolSchemaError => error('UNSUPPORTED_TOOL_SCHEMA', message);
export const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
export function errorStringProp(errorValue: unknown, key: 'code' | 'message' | 'param'): string | undefined {
  if (errorValue && typeof errorValue === 'object' && key in errorValue) {
    const value = (errorValue as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}
export const errorCode = (errorValue: unknown): string | undefined => errorStringProp(errorValue, 'code');
export const errorMessage = (errorValue: unknown): string | undefined => errorStringProp(errorValue, 'message');

const DEFAULT_JSON_TREE_LIMITS: Readonly<Required<JsonTreeLimits>> = Object.freeze({
  maxNodes: LIMITS.nodes,
  maxBytes: LIMITS.bytes,
  paramPrefix: 'tools',
});

function addTreeBytes(state: JsonTreeState, n: number, maxBytes: number, paramPrefix: string): void {
  const next = (state.bytes || 0) + n;
  state.bytes = next;
  if (next > maxBytes) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, paramPrefix ? `${paramPrefix}.bytes` : null);
}

function jsonTree(
  value: unknown,
  state: JsonTreeState,
  depth: number = 0,
  seen: Set<unknown> = new Set(),
  maxDepth: number = LIMITS.depth,
  limits: JsonTreeLimits = DEFAULT_JSON_TREE_LIMITS,
): void {
  const maxNodes = limits.maxNodes ?? LIMITS.nodes;
  const maxBytes = limits.maxBytes ?? LIMITS.bytes;
  const paramPrefix = limits.paramPrefix ?? 'tools';
  if (++state.nodes > maxNodes) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, paramPrefix ? `${paramPrefix}.nodes` : null);
  if (depth > maxDepth) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, paramPrefix ? `${paramPrefix}.depth` : null);
  if (typeof value === 'string') { if (!value.isWellFormed()) throw error('INVALID_TOOL_STRING'); addTreeBytes(state, Buffer.byteLength(value), maxBytes, paramPrefix); return; }
  if (value === null || typeof value === 'boolean') { addTreeBytes(state, 4, maxBytes, paramPrefix); return; }
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw declaration('Non-finite JSON number'); addTreeBytes(state, 8, maxBytes, paramPrefix); return; }
  if (typeof value !== 'object') throw declaration('Value is not plain JSON');
  if (seen.has(value)) throw declaration('Cyclic JSON value');
  if (!Array.isArray(value)) {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw declaration('Non-plain JSON object');
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) { if (!Object.hasOwn(value, i)) throw declaration('Sparse array'); jsonTree(value[i], state, depth + 1, seen, maxDepth, limits); }
  } else {
    const record = value as Record<string, unknown>;
    const objKeys = Object.keys(record);
    for (let i = 0; i < objKeys.length; i++) { const key = objKeys[i] as string; addTreeBytes(state, Buffer.byteLength(key), maxBytes, paramPrefix); jsonTree(record[key], state, depth + 1, seen, maxDepth, limits); }
  }
  seen.delete(value);
}
function setOwnProp(out: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true });
  else out[key] = value;
}
function validateAndCloneJsonTree(
  value: unknown,
  state: JsonTreeState,
  depth: number,
  seen: Set<unknown>,
  maxDepth: number,
  maxNodes: number,
  maxBytes: number,
  paramPrefix: string,
): unknown {
  if (++state.nodes > maxNodes) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, paramPrefix ? `${paramPrefix}.nodes` : null);
  if (depth > maxDepth) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, paramPrefix ? `${paramPrefix}.depth` : null);
  if (typeof value === 'string') {
    if (!value.isWellFormed()) throw error('INVALID_TOOL_STRING');
    addTreeBytes(state, Buffer.byteLength(value), maxBytes, paramPrefix);
    return value;
  }
  if (value === null || typeof value === 'boolean') {
    addTreeBytes(state, 4, maxBytes, paramPrefix);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw declaration('Non-finite JSON number');
    addTreeBytes(state, 8, maxBytes, paramPrefix);
    return value;
  }
  if (typeof value !== 'object') throw declaration('Value is not plain JSON');
  if (seen.has(value)) throw declaration('Cyclic JSON value');
  if (Array.isArray(value)) {
    seen.add(value);
    const len = value.length;
    const out = new Array<unknown>(len);
    for (let i = 0; i < len; i++) {
      if (!Object.hasOwn(value, i)) { seen.delete(value); throw declaration('Sparse array'); }
      out[i] = validateAndCloneJsonTree(value[i], state, depth + 1, seen, maxDepth, maxNodes, maxBytes, paramPrefix);
    }
    seen.delete(value);
    return Object.freeze(out);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw declaration('Non-plain JSON object');
  seen.add(value);
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    addTreeBytes(state, Buffer.byteLength(key), maxBytes, paramPrefix);
    const cloned = validateAndCloneJsonTree(record[key], state, depth + 1, seen, maxDepth, maxNodes, maxBytes, paramPrefix);
    if (key === '__proto__') Object.defineProperty(out, key, { value: cloned, enumerable: true, configurable: true, writable: true });
    else out[key] = cloned;
  }
  seen.delete(value);
  return Object.freeze(out);
}
const own = (o: unknown, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
export const plainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Reflect.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const SCHEMA_ANNOTATIONS = new Set([
  '$schema', '$id', 'title', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly', 'format',
]);
const DIRECT_SCHEMA_STEP_KEYS = new Set(['not', 'additionalProperties', 'additionalItems']);
const MAPPED_SCHEMA_STEP_KEYS = new Set(['properties', '$defs', 'definitions', 'patternProperties']);
const ARRAY_SCHEMA_STEP_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const STRIP_DIRECT_SCHEMA_KEYS = new Set(['items', 'additionalProperties', 'additionalItems', 'not', 'if', 'then', 'else']);
const MAX_STRIP_SCHEMA_DEPTH = LIMITS.depth * 3 + 4;
export function stripSchemaAnnotations(value: unknown, seen: Map<unknown, unknown> = new Map(), depth: number = 0): unknown {
  if (depth > MAX_STRIP_SCHEMA_DEPTH) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, 'tools.depth');
  if (!plainObject(value)) return value;
  if (seen.has(value)) return seen.get(value);
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] as string;
    if (SCHEMA_ANNOTATIONS.has(key)) continue;
    const child = value[key];
    let nextValue: unknown;
    if (MAPPED_SCHEMA_STEP_KEYS.has(key) && plainObject(child)) {
      const mapped: Record<string, unknown> = {};
      const childKeys = Object.keys(child);
      for (let j = 0; j < childKeys.length; j++) {
        const name = childKeys[j] as string;
        const stripped = stripSchemaAnnotations(child[name], seen, depth + 1);
        setOwnProp(mapped, name, stripped);
      }
      nextValue = mapped;
    } else if (STRIP_DIRECT_SCHEMA_KEYS.has(key)) {
      nextValue = Array.isArray(child) ? child.map((item) => stripSchemaAnnotations(item, seen, depth + 1)) : stripSchemaAnnotations(child, seen, depth + 1);
    } else if (ARRAY_SCHEMA_STEP_KEYS.has(key) && Array.isArray(child)) {
      nextValue = child.map((item) => stripSchemaAnnotations(item, seen, depth + 1));
    } else {
      nextValue = child;
    }
    setOwnProp(out, key, nextValue);
  }
  return out;
}
const types = new Set(['null','boolean','object','array','number','integer','string']);
const SINGLE_TYPE_ARRAYS: Record<string, readonly string[]> = Object.freeze({
  null: Object.freeze(['null']),
  boolean: Object.freeze(['boolean']),
  object: Object.freeze(['object']),
  array: Object.freeze(['array']),
  number: Object.freeze(['number']),
  integer: Object.freeze(['integer']),
  string: Object.freeze(['string']),
});
function validateTypeValue(raw: unknown): readonly string[] {
  if (typeof raw === 'string') {
    const single = own(SINGLE_TYPE_ARRAYS, raw) ? SINGLE_TYPE_ARRAYS[raw] : undefined;
    if (!single) throw badSchema('Invalid schema type');
    return single;
  }
  if (!Array.isArray(raw) || !raw.length) throw badSchema('Invalid schema type');
  const arr = raw as unknown[];
  if (arr.length === 1) {
    const only = arr[0];
    const single = typeof only === 'string' && own(SINGLE_TYPE_ARRAYS, only) ? SINGLE_TYPE_ARRAYS[only] : undefined;
    if (!single) throw badSchema('Invalid schema type');
    return single;
  }
  const seenTypes = new Set<string>();
  for (let i = 0; i < arr.length; i++) {
    const t = arr[i];
    if (typeof t !== 'string' || !types.has(t) || seenTypes.has(t)) throw badSchema('Invalid schema type');
    seenTypes.add(t);
  }
  return arr as string[];
}
function schemaType(s: Record<string, unknown>): readonly string[] | null {
  if (!own(s, 'type')) return null;
  return validateTypeValue(s.type);
}
function literalValid(v: unknown): boolean { try { jsonTree(v,{nodes:0}); return true; } catch { return false; } }

function isCanonicalIndexToken(part: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(part);
}

function definition(root: unknown, ref: unknown, { strictPointer = false }: { strictPointer?: boolean } = {}): SchemaValue {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) throw badSchema('External references are unsupported');
  const parts: string[] = ref.slice(2).split('/').map((x: string) => x.replace(/~1/g, '/').replace(/~0/g, '~'));
  const firstPart = parts[0] ?? '';
  if ((firstPart !== '$defs' && firstPart !== 'definitions') || parts.length < 2 || parts.length > 36) throw badSchema('Unknown local reference');
  let target: unknown = root;
  for (let i = 0; i < parts.length;) {
    const part = parts[i] ?? '';
    if (!target || typeof target !== 'object' || Array.isArray(target) || !own(target, part)) throw badSchema('Unknown local reference');
    const targetRecord = target as Record<string, unknown>;
    if (i === 0) {
      const container = targetRecord[part];
      const defName = parts[1];
      if (defName === undefined || !container || typeof container !== 'object' || Array.isArray(container) || !own(container, defName)) throw badSchema('Unknown local reference');
      target = (container as Record<string, unknown>)[defName];
      i = 2;
      continue;
    }
    if (DIRECT_SCHEMA_STEP_KEYS.has(part)) {
      target = targetRecord[part];
      i += 1;
      continue;
    }
    if (part === 'items') {
      if (Array.isArray(targetRecord.items)) {
        const nextToken = parts[i + 1];
        if (i + 1 >= parts.length || nextToken === undefined || !isCanonicalIndexToken(nextToken)) throw badSchema('Unknown local reference');
        const idx = Number(nextToken);
        if (idx >= targetRecord.items.length) throw badSchema('Unknown local reference');
        target = targetRecord.items[idx];
        i += 2;
        continue;
      }
      target = targetRecord.items;
      i += 1;
      continue;
    }
    if (MAPPED_SCHEMA_STEP_KEYS.has(part)) {
      if (i + 1 >= parts.length) throw badSchema('Unknown local reference');
      const key = parts[i + 1] ?? '';
      if (part === 'patternProperties' && strictPointer && key !== '^(.*)$' && key !== '^.*$') {
        throw badSchema('Unsupported patternProperties pattern');
      }
      const map = targetRecord[part];
      if (!map || typeof map !== 'object' || Array.isArray(map) || !own(map, key)) throw badSchema('Unknown local reference');
      target = (map as Record<string, unknown>)[key];
      i += 2;
      continue;
    }
    if (ARRAY_SCHEMA_STEP_KEYS.has(part)) {
      const nextToken = parts[i + 1];
      if (i + 1 >= parts.length || nextToken === undefined || !isCanonicalIndexToken(nextToken)) throw badSchema('Unknown local reference');
      const arr = targetRecord[part];
      const idx = Number(nextToken);
      if (!Array.isArray(arr) || idx >= arr.length) throw badSchema('Unknown local reference');
      target = arr[idx];
      i += 2;
      continue;
    }
    throw badSchema('Invalid reference target');
  }
  if (typeof target !== 'boolean' && (!target || typeof target !== 'object' || Array.isArray(target))) throw badSchema('Invalid reference target');
  return target as SchemaValue;
}

const OUTPUT_SCHEMA_KEYWORDS = new Set([
  '$ref', '$defs', 'definitions',
  'type', 'nullable', 'const', 'enum',
  'allOf', 'anyOf', 'oneOf', 'not',
  'minLength', 'maxLength',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minItems', 'maxItems', 'uniqueItems', 'items', 'prefixItems', 'additionalItems',
  'minProperties', 'maxProperties', 'required', 'properties', 'additionalProperties', 'patternProperties',
]);
const OUTPUT_SCHEMA_METADATA = new Set([
  ...SCHEMA_ANNOTATIONS,
  'description',
  '$comment',
]);

const COMBINATOR_KEYS = ['anyOf', 'oneOf', 'allOf'] as const;
const MAP_SCHEMA_KEYS = ['properties', '$defs', 'definitions'] as const;
const DIRECT_CHILD_KEYS = ['items', 'additionalProperties', 'additionalItems', 'not'] as const;

function checkSchema(root: unknown, { rejectUnsupportedKeywords = false, acyclicTree = false }: { rejectUnsupportedKeywords?: boolean; acyclicTree?: boolean } = {}): void {
  let walkedHeight: WeakMap<object, number> | null = acyclicTree ? null : new WeakMap<object, number>();
  const refState = { sawRef: false };
  function walk(sInput: unknown, depth: number, visited: Set<unknown> | null): number {
    if (depth > LIMITS.depth) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, 'tools.depth');
    if (typeof sInput === 'boolean') return 0;
    if (!sInput || typeof sInput !== 'object' || Array.isArray(sInput)) throw badSchema('Schema must be an object');
    if (visited !== null && visited.has(sInput)) throw badSchema('Cyclic schema');
    if (walkedHeight !== null) {
      const cachedHeight = walkedHeight.get(sInput);
      if (cachedHeight !== undefined) {
        if (depth + cachedHeight > LIMITS.depth) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, 'tools.depth');
        return cachedHeight;
      }
    }
    visited?.add(sInput);
    const s = sInput as Record<string, unknown>;
    let hasAdditionalItems = false;
    let hasPrefixItems = false;
    let hasTupleItems = false;
    let maxHeight = 0;
    const nextDepth = depth + 1;
    for (const k in s) {
      if (!own(s, k)) continue;
      const v = s[k];
      switch (k) {
        case 'type':
          validateTypeValue(v);
          break;
        case 'description':
          if (rejectUnsupportedKeywords && typeof v !== 'string') throw badSchema('Invalid schema description');
          break;
        case '$comment':
          if (rejectUnsupportedKeywords && typeof v !== 'string') throw badSchema('Invalid schema $comment');
          break;
        case '$ref':
          refState.sawRef = true;
          break;
        case 'nullable':
          if (typeof v !== 'boolean') throw badSchema('Invalid nullable');
          break;
        case 'uniqueItems':
          if (typeof v !== 'boolean') throw badSchema('Invalid uniqueItems');
          break;
        case 'const':
          if (!literalValid(v)) throw badSchema('Invalid const');
          break;
        case 'enum':
          if (!Array.isArray(v) || !v.length) throw badSchema('Invalid enum');
          for (let i = 0; i < v.length; i++) if (!literalValid(v[i])) throw badSchema('Invalid enum');
          break;
        case 'minLength':
        case 'maxLength':
        case 'minItems':
        case 'maxItems':
        case 'minProperties':
        case 'maxProperties':
          if (!Number.isSafeInteger(v) || (v as number) < 0) throw badSchema(`Invalid ${k}`);
          break;
        case 'minimum':
        case 'maximum':
        case 'exclusiveMinimum':
        case 'exclusiveMaximum':
          if (typeof v !== 'number' || !Number.isFinite(v)) throw badSchema(`Invalid ${k}`);
          break;
        case 'multipleOf':
          if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw badSchema('Invalid multipleOf');
          break;
        case 'required': {
          if (!Array.isArray(v)) throw badSchema('Invalid required');
          const req = v as unknown[];
          const rlen = req.length;
          if (rlen === 1) {
            if (typeof req[0] !== 'string') throw badSchema('Invalid required');
          } else if (rlen === 2) {
            if (typeof req[0] !== 'string' || typeof req[1] !== 'string' || req[0] === req[1]) throw badSchema('Invalid required');
          } else if (rlen > 2) {
            const seenReq = new Set<string>();
            for (let i = 0; i < rlen; i++) {
              const item = req[i];
              if (typeof item !== 'string' || seenReq.has(item)) throw badSchema('Invalid required');
              seenReq.add(item);
            }
          }
          break;
        }
        case 'properties': {
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw badSchema('Invalid properties');
          const mapObj = v as Record<string, unknown>;
          for (const pk in mapObj) {
            if (!own(mapObj, pk)) continue;
            const h = walk(mapObj[pk], nextDepth, visited) + 1;
            if (h > maxHeight) maxHeight = h;
          }
          break;
        }
        case '$defs':
        case 'definitions': {
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw badSchema('Invalid definitions');
          const mapObj = v as Record<string, unknown>;
          for (const dk in mapObj) {
            if (!own(mapObj, dk)) continue;
            const h = walk(mapObj[dk], nextDepth, visited) + 1;
            if (h > maxHeight) maxHeight = h;
          }
          break;
        }
        case 'additionalProperties': {
          if (typeof v !== 'boolean' && (!v || typeof v !== 'object' || Array.isArray(v))) throw badSchema('Invalid additionalProperties');
          const h = walk(v, nextDepth, visited) + 1;
          if (h > maxHeight) maxHeight = h;
          break;
        }
        case 'additionalItems': {
          hasAdditionalItems = true;
          const h = walk(v, nextDepth, visited) + 1;
          if (h > maxHeight) maxHeight = h;
          break;
        }
        case 'not': {
          const h = walk(v, nextDepth, visited) + 1;
          if (h > maxHeight) maxHeight = h;
          break;
        }
        case 'items': {
          if (typeof v !== 'boolean' && (!v || typeof v !== 'object')) throw badSchema('Invalid items');
          if (Array.isArray(v)) {
            hasTupleItems = true;
            for (let i = 0; i < v.length; i++) {
              const h = walk(v[i], nextDepth, visited) + 1;
              if (h > maxHeight) maxHeight = h;
            }
          } else {
            const h = walk(v, nextDepth, visited) + 1;
            if (h > maxHeight) maxHeight = h;
          }
          break;
        }
        case 'prefixItems': {
          hasPrefixItems = true;
          if (!Array.isArray(v)) throw badSchema('Invalid prefixItems');
          for (let i = 0; i < v.length; i++) {
            const h = walk(v[i], nextDepth, visited) + 1;
            if (h > maxHeight) maxHeight = h;
          }
          break;
        }
        case 'anyOf':
        case 'oneOf':
        case 'allOf': {
          if (!Array.isArray(v) || !v.length) throw badSchema(`Invalid ${k}`);
          for (let i = 0; i < v.length; i++) {
            const h = walk(v[i], nextDepth, visited) + 1;
            if (h > maxHeight) maxHeight = h;
          }
          break;
        }
        case 'patternProperties': {
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw badSchema('Invalid patternProperties');
          const pp = v as Record<string, unknown>;
          for (const pat in pp) {
            if (!own(pp, pat)) continue;
            if (pat !== '^(.*)$' && pat !== '^.*$') {
              if (rejectUnsupportedKeywords) throw badSchema('Unsupported patternProperties pattern');
              continue;
            }
            const h = walk(pp[pat], nextDepth, visited) + 1;
            if (h > maxHeight) maxHeight = h;
          }
          break;
        }
        default:
          if (rejectUnsupportedKeywords && !OUTPUT_SCHEMA_KEYWORDS.has(k) && !OUTPUT_SCHEMA_METADATA.has(k)) {
            throw badSchema(`Unsupported output schema keyword: ${/^[A-Za-z0-9_$-]{1,64}$/.test(k) ? k : 'unknown'}`);
          }
          break;
      }
    }
    if (rejectUnsupportedKeywords) {
      if (hasAdditionalItems && !hasTupleItems) throw badSchema('additionalItems requires tuple items array');
      if (hasPrefixItems && hasTupleItems) throw badSchema('Cannot combine prefixItems with tuple items array');
    }
    visited?.delete(s);
    walkedHeight?.set(s, maxHeight);
    return maxHeight;
  }
  walk(root, 0, acyclicTree ? null : new Set());
  if (!refState.sawRef) return;
  const refHeights = walkedHeight ?? (walkedHeight = new WeakMap<object, number>());
  // Validate all local references syntactically and resolve only known definition pointers.
  function refs(sInput: unknown, seen: Set<unknown> = new Set()): void {
    if (!sInput || typeof sInput!=='object' || seen.has(sInput)) return; seen.add(sInput);
    const s = sInput as Record<string, unknown>;
    if (own(s,'$ref')) {
      const target = definition(root, s.$ref, { strictPointer: rejectUnsupportedKeywords });
      if (target && typeof target === 'object' && !refHeights.has(target)) walk(target, 0, new Set());
      refs(target, seen);
    }
    for (const k of MAP_SCHEMA_KEYS) if (s[k] && typeof s[k] === 'object') for (const v of Object.values(s[k] as Record<string, unknown>)) refs(v, seen);
    for (const k of DIRECT_CHILD_KEYS) if (own(s, k)) { const val = s[k]; if (k === 'items' && Array.isArray(val)) { for (const child of val) refs(child, seen); } else refs(val, seen); }
    if (s.prefixItems) for (const child of s.prefixItems as unknown[]) refs(child, seen);
    for (const k of COMBINATOR_KEYS) if (s[k]) for (const v of s[k] as unknown[]) refs(v, seen);
    if(s.patternProperties && typeof s.patternProperties==='object') for(const [p,v] of Object.entries(s.patternProperties as Record<string, unknown>)) if(p==='^(.*)$'||p==='^.*$') refs(v,seen);
  }
  refs(root);
}

// Unknown optional metadata/validation keywords are ignored deliberately; known
// constraints above are checked strictly. Arbitrary regex/pattern hints are never executed.
const compiledToolSchemas = new WeakSet();
const compiledOutputSchemas = new WeakSet();
export const HISTORICAL_OBJECT_SCHEMA: SchemaValue = Object.freeze({ type: 'object' });
compiledToolSchemas.add(HISTORICAL_OBJECT_SCHEMA);

export function compilePromptToolsWithMeta(tools: unknown = [], toolLimits?: PromptToolLimitsInput | PromptToolLimits | null): { registry: Map<string, CompiledTool>; serializedTools: string } {
  if (!Array.isArray(tools)) throw declaration('Tools must be an array');
  const limits = toolLimits === undefined ? LIMITS : resolvePromptToolLimits(toolLimits);
  if (tools.length > limits.tools) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, 'tools.count');
  const declState: JsonTreeState = { nodes: 1, bytes: 0 };
  const addDecl = (nodes: number, bytes: number): void => {
    declState.nodes += nodes;
    if (declState.nodes > limits.declarationNodes) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, 'tools.nodes');
    declState.bytes = (declState.bytes || 0) + bytes;
    if (declState.bytes > limits.declarationBytes) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, 'tools.bytes');
  };
  const out = new Map<string, CompiledTool>();
  const sharedSeen = new Set<unknown>([tools]);
  const maxParamDepth = LIMITS.depth * 3 + 1;
  for (let i = 0; i < tools.length; i++) {
    if (!Object.hasOwn(tools, i)) throw declaration('Sparse array');
    const toolRaw: unknown = tools[i];
    if (toolRaw === tools) throw declaration('Cyclic JSON value');
    if (toolRaw === null || typeof toolRaw !== 'object' || Array.isArray(toolRaw)) throw error('UNSUPPORTED_TOOL_TYPE');
    if (!plainObject(toolRaw)) throw declaration('Non-plain JSON object');
    const tool: Record<string, unknown> = toolRaw;
    if (tool.type !== 'function') throw error('UNSUPPORTED_TOOL_TYPE');
    for (const k of Object.keys(tool)) if (k !== 'type' && k !== 'function') throw declaration(`Unexpected tool key ${k}`);
    const fnRaw = tool.function;
    if (fnRaw === tools || fnRaw === toolRaw) throw declaration('Cyclic JSON value');
    if (!fnRaw || typeof fnRaw !== 'object' || Array.isArray(fnRaw)) throw declaration('Invalid function declaration');
    if (!plainObject(fnRaw)) throw declaration('Non-plain JSON object');
    const fn: Record<string, unknown> = fnRaw;
    for (const k of Object.keys(fn)) if (k !== 'name' && k !== 'description' && k !== 'parameters' && k !== 'strict') throw declaration(`Unexpected function key ${k}`);
    if (typeof fn.name !== 'string' || !TOOL_NAME_RE.test(fn.name)) throw declaration('Invalid function name');
    if (out.has(fn.name)) throw declaration('Duplicate function name');
    addDecl(4, 4 + 8 + 8 + 4 + Buffer.byteLength(fn.name));
    if (own(fn, 'description')) {
      if (typeof fn.description !== 'string') throw declaration('Invalid description');
      if (!fn.description.isWellFormed()) throw error('INVALID_TOOL_STRING');
      addDecl(1, 11 + Buffer.byteLength(fn.description));
    }
    if (own(fn, 'strict')) {
      if (typeof fn.strict !== 'boolean') throw declaration('Invalid strict hint');
      addDecl(1, 6 + 4);
    }
    let compiledParameters: SchemaValue;
    if (own(fn, 'parameters')) {
      const parameters: unknown = fn.parameters;
      const paramState: JsonTreeState = { nodes: 0, bytes: 0 };
      sharedSeen.add(toolRaw);
      sharedSeen.add(fnRaw);
      try {
        compiledParameters = validateAndCloneJsonTree(
          parameters,
          paramState,
          0,
          sharedSeen,
          maxParamDepth,
          LIMITS.nodes,
          LIMITS.bytes,
          'tools',
        ) as SchemaValue;
      } finally {
        sharedSeen.delete(fnRaw);
        sharedSeen.delete(toolRaw);
      }
      addDecl(paramState.nodes, 10 + (paramState.bytes || 0));
      checkSchema(compiledParameters, { acyclicTree: true });
      if (compiledParameters && typeof compiledParameters === 'object') {
        compiledToolSchemas.add(compiledParameters);
      }
    } else {
      compiledParameters = HISTORICAL_OBJECT_SCHEMA;
    }
    out.set(fn.name, Object.freeze({ name: fn.name, parameters: compiledParameters }));
  }
  let text: unknown;
  try { text = JSON.stringify(tools); } catch { throw declaration('Tools are not JSON serializable'); }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > limits.declarationBytes) {
    throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, 'tools.bytes');
  }
  return { registry: out, serializedTools: text };
}

function mapOutputSchemaError(e: unknown): ToolSchemaError {
  if (errorCode(e) === 'TOOL_SIZE_LIMIT') return error('OUTPUT_SCHEMA_SIZE_LIMIT', errorMessage(e) || 'Output schema exceeds size limit', 400);
  if (errorCode(e) === 'UNSUPPORTED_TOOL_SCHEMA') return error('UNSUPPORTED_OUTPUT_SCHEMA', errorMessage(e) || 'Unsupported output schema', 400);
  return error('INVALID_RESPONSE_FORMAT', errorMessage(e) || 'Invalid output schema', 400);
}

/** Validate and clone a standalone structured output JSON Schema object. */
export function compileOutputSchema(schema: unknown): SchemaValue {
  if (schema && typeof schema === 'object' && compiledOutputSchemas.has(schema)) {
    return schema as SchemaValue;
  }
  if (!plainObject(schema)) throw error('INVALID_RESPONSE_FORMAT', 'Output schema must be a plain JSON object', 400);
  let compiled: JsonObject;
  try {
    compiled = validateAndCloneJsonTree(
      schema,
      { nodes: 0 },
      0,
      new Set(),
      LIMITS.depth * 3 + 4,
      LIMITS.nodes,
      LIMITS.bytes,
      'tools',
    ) as JsonObject;
  } catch (e) {
    throw mapOutputSchemaError(e);
  }
  let text;
  try { text = JSON.stringify(compiled); } catch { throw error('INVALID_RESPONSE_FORMAT', 'Output schema is not JSON serializable', 400); }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > LIMITS.bytes) {
    throw error('OUTPUT_SCHEMA_SIZE_LIMIT', 'Output schema exceeds 256 KiB budget', 400);
  }
  try {
    checkSchema(compiled, { rejectUnsupportedKeywords: true, acyclicTree: true });
  } catch (e) {
    throw mapOutputSchemaError(e);
  }
  compiledOutputSchemas.add(compiled);
  return compiled;
}

function parseFiniteDecimal(num: number): { coeff: bigint; exp: number } {
  if (num === 0) return { coeff: 0n, exp: 0 };
  const raw = Math.abs(num).toString();
  const eIdx = raw.indexOf('e');
  const mantissa = eIdx >= 0 ? raw.slice(0, eIdx) : raw;
  const baseExp = eIdx >= 0 ? Number.parseInt(raw.slice(eIdx + 1), 10) : 0;
  const dotIdx = mantissa.indexOf('.');
  const fracLen = dotIdx >= 0 ? mantissa.length - dotIdx - 1 : 0;
  const digits = dotIdx >= 0 ? mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1) : mantissa;
  return { coeff: BigInt(digits), exp: baseExp - fracLen };
}

function isExactMultipleOf(value: number, multiple: number): boolean {
  if (value === 0) return true;
  if (!Number.isFinite(value) || !Number.isFinite(multiple) || multiple <= 0) return false;
  const v = parseFiniteDecimal(value);
  const m = parseFiniteDecimal(multiple);
  const expDiff = Math.abs(v.exp - m.exp);
  if (expDiff > 1000) return false;
  const scale = 10n ** BigInt(expDiff);
  const vCoeff = v.exp > m.exp ? v.coeff * scale : v.coeff;
  const mCoeff = m.exp > v.exp ? m.coeff * scale : m.coeff;
  return mCoeff !== 0n && vCoeff % mCoeff === 0n;
}

const HIGH_SURROGATE_RE = /[\ud800-\udbff]/;
export function codePointLength(value: string): number {
  if (!HIGH_SURROGATE_RE.test(value)) return value.length;
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

function validateValueAgainstSchema(value: unknown, schema: SchemaValue, mismatchCode: string, mismatchMessage: string, { strictApplicability = false }: { strictApplicability?: boolean } = {}): boolean {
  let work=LIMITS.work, exhausted=false;
  const mismatch=(): never=>{ throw error(mismatchCode,mismatchMessage,502); };
  const take=(n: number = 1): void=>{ work-=n; if(work<0){exhausted=true;mismatch();} };
  function equal(a: unknown,b: unknown): boolean {
    take();
    if(typeof a==='string'&&typeof b==='string') take(Math.ceil((a.length+b.length)/64));
    if(a===b)return true;
    if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
    const aRec = a as Record<string, unknown>, bRec = b as Record<string, unknown>;
    const ak=Object.keys(aRec),bk=Object.keys(bRec);
    return ak.length===bk.length&&ak.every((k: string)=>own(bRec,k)&&equal(aRec[k],bRec[k]));
  }
  function canonical(v: unknown): string {
    take();
    if(typeof v==='string')take(Math.ceil(v.length/64));
    if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';
    if(v&&typeof v==='object')return '{'+Object.keys(v).sort().map((k: string)=>JSON.stringify(k)+':'+canonical((v as Record<string, unknown>)[k])).join(',')+'}';
    return JSON.stringify(v);
  }
  try { jsonTree(value,{nodes:0}); } catch { mismatch(); }
  const root=schema;
  const refCache = new Map<string, SchemaValue>();
  const enumIndexCache = new WeakMap<readonly unknown[], { primitives: Set<unknown>; objects: unknown[] }>();
  function visit(v: unknown,sInput: SchemaValue,depth: number = 0): void {
    take(); if(depth>LIMITS.depth){exhausted=true;mismatch();}
    if(sInput===true)return;if(sInput===false)mismatch();
    const s = sInput as Record<string, unknown>;
    if(v===null&&s.nullable===true)return;
    if(own(s,'$ref')){
      const ref=s.$ref;
      if(typeof ref==='string'){
        let target=refCache.get(ref);
        if(target===undefined){target=definition(root,ref,{strictPointer:strictApplicability});refCache.set(ref,target);}
        visit(v,target,depth+1);
      }else{
        visit(v,definition(root,ref,{strictPointer:strictApplicability}),depth+1);
      }
    }
    if(own(s,'const')&&!equal(v,s.const))mismatch();
    if(s.enum){
      const arr=s.enum as readonly unknown[];
      let idx=enumIndexCache.get(arr);
      if(!idx){
        take(arr.length);
        const primitives=new Set<unknown>(),objects: unknown[]=[];
        for(let i=0;i<arr.length;i++){const x=arr[i];if(x!==null&&typeof x==='object')objects.push(x);else primitives.add(x);}
        idx={primitives,objects};
        enumIndexCache.set(arr,idx);
      }
      if(v!==null&&typeof v==='object'){
        if(!idx.objects.some((x: unknown)=>equal(v,x)))mismatch();
      }else{
        take(1);
        if(!idx.primitives.has(v))mismatch();
      }
    }
    if(s.allOf)for(const x of s.allOf as SchemaValue[])visit(v,x,depth+1);
    if(own(s,'not')){let matched=true;try{visit(v,s.not as SchemaValue,depth+1);}catch(e){if(errorCode(e)!==mismatchCode||exhausted)throw e;matched=false;}if(matched)mismatch();}
    if(s.anyOf){let n=0;for(const x of s.anyOf as SchemaValue[]){try{visit(v,x,depth+1);n++;break;}catch(e){if(errorCode(e)!==mismatchCode||exhausted)throw e;}}if(n<1)mismatch();}
    if(s.oneOf){let n=0;for(const x of s.oneOf as SchemaValue[]){try{visit(v,x,depth+1);n++;}catch(e){if(errorCode(e)!==mismatchCode||exhausted)throw e;}}if(n!==1)mismatch();}
    const match=(t: string): boolean=>t==='null'?v===null:t==='boolean'?typeof v==='boolean':t==='string'?typeof v==='string':t==='number'?typeof v==='number'&&Number.isFinite(v):t==='integer'?Number.isSafeInteger(v):t==='array'?Array.isArray(v):t==='object'?v!==null&&typeof v==='object'&&!Array.isArray(v):false;
    if (typeof s.type === 'string') {
      if (!types.has(s.type)) throw badSchema('Unsupported schema type');
      if (!match(s.type)) mismatch();
    } else {
      let ts: readonly string[] | null = schemaType(s);
      if (!ts && !strictApplicability) ts = s.properties || s.required || s.additionalProperties !== undefined || s.patternProperties ? ['object'] : null;
      if (ts && !ts.some(match)) mismatch();
    }
    if(typeof v==='string'&&(s.minLength!==undefined||s.maxLength!==undefined)){const n=codePointLength(v);if(s.minLength!==undefined&&n<(s.minLength as number)||s.maxLength!==undefined&&n>(s.maxLength as number))mismatch();}
    if(typeof v==='number'){if(s.minimum!==undefined&&v<(s.minimum as number)||s.maximum!==undefined&&v>(s.maximum as number)||s.exclusiveMinimum!==undefined&&v<=(s.exclusiveMinimum as number)||s.exclusiveMaximum!==undefined&&v>=(s.exclusiveMaximum as number)||s.multipleOf!==undefined&&!isExactMultipleOf(v,s.multipleOf as number))mismatch();}
    if(Array.isArray(v)){
      if(s.minItems!==undefined&&v.length<(s.minItems as number)||s.maxItems!==undefined&&v.length>(s.maxItems as number))mismatch();
      if(s.uniqueItems&&new Set(v.map(canonical)).size!==v.length)mismatch();
      const prefix=(s.prefixItems as SchemaValue[]|undefined)||(Array.isArray(s.items)?s.items as SchemaValue[]:[]);
      for(let i=0;i<Math.min(v.length,prefix.length);i++)visit(v[i],prefix[i] as SchemaValue,depth+1);
      const rest=Array.isArray(s.items)?s.additionalItems:s.items;
      if(rest!==undefined)for(let i=prefix.length;i<v.length;i++)visit(v[i],rest as SchemaValue,depth+1);
    }
    if(v&&typeof v==='object'&&!Array.isArray(v)){
      const reqList = s.required as string[] | undefined;
      if(reqList)for(let i=0;i<reqList.length;i++)if(!own(v,reqList[i] as string))mismatch();
      const checkProps = Boolean(s.properties || s.patternProperties || s.additionalProperties !== undefined);
      if(s.minProperties!==undefined||s.maxProperties!==undefined||checkProps){
        const vRec = v as Record<string, unknown>;
        const keys=Object.keys(vRec);
        if(s.minProperties!==undefined&&keys.length<(s.minProperties as number)||s.maxProperties!==undefined&&keys.length>(s.maxProperties as number))mismatch();
        if(checkProps){
          const props = s.properties as Record<string, SchemaValue> | undefined;
          const patProps = s.patternProperties as Record<string, SchemaValue> | undefined;
          const patKeys = patProps ? Object.keys(patProps) : null;
          for(let i=0;i<keys.length;i++){
            const k = keys[i] as string;
            const x = vRec[k];
            let covered=false;
            if(props&&own(props,k)){visit(x,props[k] as SchemaValue,depth+1);covered=true;}
            if(patProps&&patKeys){for(let j=0;j<patKeys.length;j++){const p=patKeys[j] as string;if(p==='^(.*)$'||p==='^.*$'){visit(x,patProps[p] as SchemaValue,depth+1);covered=true;}}}
            if(!covered&&s.additionalProperties!==undefined)visit(x,s.additionalProperties as SchemaValue,depth+1);
          }
        }
      }
    }
  }
  visit(value,schema);return true;
}

export function validatePromptToolArguments(value: unknown, schema: unknown): boolean {
  if (!schema || typeof schema !== 'object' || !compiledToolSchemas.has(schema)) {
    jsonTree(schema, { nodes: 0 }, 0, new Set(), LIMITS.depth * 3 + 4);
    checkSchema(schema);
  }
  return validateValueAgainstSchema(value, schema as SchemaValue, 'TOOL_ARGUMENT_SCHEMA_MISMATCH', 'Tool arguments do not match schema');
}

const SAFE_TOOL_CALL_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const MAX_TOOL_CALL_ID_BYTES = 65536;

/** Normalize a historical tool-call ID across OpenAI, Responses, Anthropic, and Gemini.
 * Standard safe IDs pass through unchanged (idempotent); non-standard non-empty strings
 * such as LiteLLM `call_<uuid>__thought__<base64>` signatures map deterministically to
 * a compact 33-char `call_ext_<24hex>` identifier so pairing and prefix-cache keys remain
 * stable without dumping multi-kilobyte base64 blobs into the model prompt. */
export function normalizeToolCallId(value: unknown, param: string | null = null): string {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || hasControlChars(value)) {
    throw error('INVALID_TOOL_CALL_ID', 'INVALID_TOOL_CALL_ID', 400, param);
  }
  if (SAFE_TOOL_CALL_ID_RE.test(value)) return value;
  if (Buffer.byteLength(value, 'utf8') > MAX_TOOL_CALL_ID_BYTES) {
    throw error('INVALID_TOOL_CALL_ID', 'INVALID_TOOL_CALL_ID', 400, param);
  }
  return 'call_ext_' + crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 24);
}

/** Validate parsed structured output JSON against a bounded JSON Schema. */
export function validateOutputValue(value: unknown, schema: unknown): boolean {
  if (!schema || typeof schema !== 'object' || !compiledOutputSchemas.has(schema)) {
    try {
      jsonTree(schema, { nodes: 0 }, 0, new Set(), LIMITS.depth * 3 + 4);
      checkSchema(schema, { rejectUnsupportedKeywords: true });
    } catch (e) {
      throw mapOutputSchemaError(e);
    }
  }
  return validateValueAgainstSchema(value, schema as SchemaValue, 'STRUCTURED_OUTPUT_SCHEMA_MISMATCH', 'Structured output does not match schema', { strictApplicability: true });
}

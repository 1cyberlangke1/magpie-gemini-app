// Lib ES2023 lacks String.prototype.isWellFormed (ES2024); Node 24 provides it at runtime.
// Input: none. Output: global String augmentation. Expected: .isWellFormed() callable typedly.
declare global {
  interface String {
    isWellFormed(): boolean;
    toWellFormed(): string;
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
// Input: unknown thrown value. Output: string code/message or undefined. Expected: never throws on primitives.
export function errorCode(errorValue: unknown): string | undefined {
  if (errorValue && typeof errorValue === 'object' && 'code' in errorValue) {
    const code = (errorValue as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}
export function errorMessage(errorValue: unknown): string | undefined {
  if (errorValue && typeof errorValue === 'object' && 'message' in errorValue) {
    const message = (errorValue as { message?: unknown }).message;
    return typeof message === 'string' ? message : undefined;
  }
  return undefined;
}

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
// Input: unknown JSON-ish value. Output: deeply frozen deep clone.
function cloneAndFreeze(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = new Array<unknown>(v.length);
    for (let i = 0; i < v.length; i++) out[i] = cloneAndFreeze(v[i]);
    return Object.freeze(out);
  }
  const src = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const keys = Object.keys(src);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string;
    const cloned = cloneAndFreeze(src[k]);
    setOwnProp(out, k, cloned);
  }
  return Object.freeze(out);
}
const own = (o: unknown, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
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
  if (!isPlainObject(value)) return value;
  if (seen.has(value)) return seen.get(value);
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] as string;
    if (SCHEMA_ANNOTATIONS.has(key)) continue;
    const child = value[key];
    let nextValue: unknown;
    if (MAPPED_SCHEMA_STEP_KEYS.has(key) && isPlainObject(child)) {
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
function schemaType(s: Record<string, unknown>): string[] | null {
  if (!own(s, 'type')) return null;
  const ts: unknown[] = Array.isArray(s.type) ? s.type : [s.type];
  if (!ts.length || ts.some((t: unknown) => typeof t !== 'string' || !types.has(t)) || new Set(ts).size !== ts.length) throw badSchema('Invalid schema type');
  return ts as string[];
}
function nonnegativeInt(s: Record<string, unknown>, k: string): void { const v = s[k]; if (own(s,k) && (!Number.isSafeInteger(v) || (v as number) < 0)) throw badSchema(`Invalid ${k}`); }
function finite(s: Record<string, unknown>,k: string): void { if (own(s,k) && (typeof s[k] !== 'number' || !Number.isFinite(s[k]))) throw badSchema(`Invalid ${k}`); }
function literalValid(v: unknown): boolean { try { jsonTree(v,{nodes:0}); return true; } catch { return false; } }

function isCanonicalIndexToken(part: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(part);
}

function definition(root: unknown, ref: unknown, { strictPointer = false }: { strictPointer?: boolean } = {}): SchemaValue {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) throw badSchema('External references are unsupported');
  const parts: string[] = ref.slice(2).split('/').map((x: string) => x.replace(/~1/g, '/').replace(/~0/g, '~'));
  const firstPart = parts[0] ?? '';
  if (!['$defs', 'definitions'].includes(firstPart) || parts.length < 2 || parts.length > 36) throw badSchema('Unknown local reference');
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

const NONNEG_INT_KEYS = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'] as const;
const FINITE_NUM_KEYS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'] as const;
const COMBINATOR_KEYS = ['anyOf', 'oneOf', 'allOf'] as const;
const DEF_KEYS = ['$defs', 'definitions'] as const;
const MAP_SCHEMA_KEYS = ['properties', '$defs', 'definitions'] as const;
const DIRECT_CHILD_KEYS = ['items', 'additionalProperties', 'additionalItems', 'not'] as const;

function checkSchema(root: unknown, { rejectUnsupportedKeywords = false }: { rejectUnsupportedKeywords?: boolean } = {}): void {
  const walkedHeight = new WeakMap<object, number>();
  const refState = { sawRef: false };
  function walk(sInput: unknown, depth: number = 0, visited: Set<unknown> = new Set()): number {
    if (depth > LIMITS.depth) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, 'tools.depth');
    if (typeof sInput === 'boolean') return 0;
    if (!sInput || typeof sInput !== 'object' || Array.isArray(sInput)) throw badSchema('Schema must be an object');
    if (visited.has(sInput)) throw badSchema('Cyclic schema');
    const cachedHeight = walkedHeight.get(sInput);
    if (cachedHeight !== undefined) {
      if (depth + cachedHeight > LIMITS.depth) throw error('TOOL_SIZE_LIMIT', 'TOOL_SIZE_LIMIT', 400, 'tools.depth');
      return cachedHeight;
    }
    visited.add(sInput);
    const s = sInput as Record<string, unknown>;
    if (own(s, '$ref')) refState.sawRef = true;
    if (rejectUnsupportedKeywords) {
      for (const k of Object.keys(s)) {
        if (!OUTPUT_SCHEMA_KEYWORDS.has(k) && !OUTPUT_SCHEMA_METADATA.has(k)) {
          throw badSchema(`Unsupported output schema keyword: ${/^[A-Za-z0-9_$-]{1,64}$/.test(k) ? k : 'unknown'}`);
        }
      }
      if (own(s, 'description') && typeof s.description !== 'string') throw badSchema('Invalid schema description');
      if (own(s, '$comment') && typeof s.$comment !== 'string') throw badSchema('Invalid schema $comment');
      if (own(s, 'additionalItems') && !Array.isArray(s.items)) throw badSchema('additionalItems requires tuple items array');
      if (own(s, 'prefixItems') && Array.isArray(s.items)) throw badSchema('Cannot combine prefixItems with tuple items array');
    }
    schemaType(s);
    if (own(s,'nullable') && typeof s.nullable !== 'boolean') throw badSchema('Invalid nullable');
    if (own(s,'const') && !literalValid(s.const)) throw badSchema('Invalid const');
    if (own(s,'enum') && (!Array.isArray(s.enum) || !s.enum.length || s.enum.some((v: unknown) => !literalValid(v)))) throw badSchema('Invalid enum');
    for (let i = 0; i < NONNEG_INT_KEYS.length; i++) nonnegativeInt(s, NONNEG_INT_KEYS[i] as string);
    for (let i = 0; i < FINITE_NUM_KEYS.length; i++) finite(s, FINITE_NUM_KEYS[i] as string);
    if (s.multipleOf !== undefined && (s.multipleOf as number) <= 0) throw badSchema('Invalid multipleOf');
    if (typeof s.uniqueItems === 'string' || typeof s.uniqueItems === 'number' || (own(s,'uniqueItems') && typeof s.uniqueItems !== 'boolean')) throw badSchema('Invalid uniqueItems');
    if (own(s,'required') && (!Array.isArray(s.required) || s.required.some((x: unknown) => typeof x !== 'string') || new Set(s.required).size !== s.required.length)) throw badSchema('Invalid required');
    if (own(s,'properties') && (!s.properties || typeof s.properties !== 'object' || Array.isArray(s.properties))) throw badSchema('Invalid properties');
    if (own(s,'additionalProperties') && typeof s.additionalProperties !== 'boolean' && (!s.additionalProperties || typeof s.additionalProperties !== 'object' || Array.isArray(s.additionalProperties))) throw badSchema('Invalid additionalProperties');
    for (let i = 0; i < COMBINATOR_KEYS.length; i++) { const k = COMBINATOR_KEYS[i] as string; if (own(s,k) && (!Array.isArray(s[k]) || !(s[k] as unknown[]).length)) throw badSchema(`Invalid ${k}`); }
    if (own(s,'items') && typeof s.items !== 'boolean' && (!s.items || typeof s.items !== 'object')) throw badSchema('Invalid items');
    if (own(s,'prefixItems') && !Array.isArray(s.prefixItems)) throw badSchema('Invalid prefixItems');
    for (let i = 0; i < DEF_KEYS.length; i++) { const k = DEF_KEYS[i] as string; if (own(s,k) && (!s[k] || typeof s[k] !== 'object' || Array.isArray(s[k]))) throw badSchema('Invalid definitions'); }
    if (own(s,'patternProperties') && (!s.patternProperties || typeof s.patternProperties !== 'object' || Array.isArray(s.patternProperties))) throw badSchema('Invalid patternProperties');
    let maxHeight = 0;
    const visitChild = (child: unknown): void => {
      const h = walk(child, depth + 1, visited) + 1;
      if (h > maxHeight) maxHeight = h;
    };
    for (let i = 0; i < MAP_SCHEMA_KEYS.length; i++) { const mapObj = s[MAP_SCHEMA_KEYS[i] as string]; if (mapObj && typeof mapObj === 'object') { const vals = Object.values(mapObj as Record<string, unknown>); for (let j = 0; j < vals.length; j++) visitChild(vals[j]); } }
    for (let i = 0; i < DIRECT_CHILD_KEYS.length; i++) { const k = DIRECT_CHILD_KEYS[i] as string; if (own(s, k)) { const val = s[k]; if (k === 'items' && Array.isArray(val)) { for (let j = 0; j < val.length; j++) visitChild(val[j]); } else { visitChild(val); } } }
    if (s.prefixItems) for (const child of s.prefixItems as unknown[]) visitChild(child);
    for (let i = 0; i < COMBINATOR_KEYS.length; i++) { const arr = s[COMBINATOR_KEYS[i] as string]; if (arr) { const list = arr as unknown[]; for (let j = 0; j < list.length; j++) visitChild(list[j]); } }
    if (s.patternProperties && typeof s.patternProperties==='object' && !Array.isArray(s.patternProperties)) for (const [p,v] of Object.entries(s.patternProperties as Record<string, unknown>)) { if (p !== '^(.*)$' && p !== '^.*$') { if (rejectUnsupportedKeywords) throw badSchema('Unsupported patternProperties pattern'); continue; } visitChild(v); }
    visited.delete(s);
    walkedHeight.set(s, maxHeight);
    return maxHeight;
  }
  walk(root);
  if (!refState.sawRef) return;
  // Validate all local references syntactically and resolve only known definition pointers.
  function refs(sInput: unknown, seen: Set<unknown> = new Set()): void {
    if (!sInput || typeof sInput!=='object' || seen.has(sInput)) return; seen.add(sInput);
    const s = sInput as Record<string, unknown>;
    if (own(s,'$ref')) {
      const target = definition(root, s.$ref, { strictPointer: rejectUnsupportedKeywords });
      if (target && typeof target === 'object' && !walkedHeight.has(target)) walk(target, 0, new Set());
      refs(target, seen);
    }
    for (const k of ['properties','$defs','definitions']) if (s[k] && typeof s[k]==='object') for(const v of Object.values(s[k] as Record<string, unknown>)) refs(v,seen);
    for (const k of ['items','additionalProperties','additionalItems','not']) if (own(s,k)) { const children = k === 'items' && Array.isArray(s[k]) ? (s[k] as unknown[]) : [s[k]]; for (const child of children) refs(child,seen); }
    if (s.prefixItems) for (const child of s.prefixItems as unknown[]) refs(child,seen);
    for (const k of ['anyOf','oneOf','allOf']) if(s[k]) for(const v of s[k] as unknown[]) refs(v,seen);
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
  for (let i = 0; i < tools.length; i++) {
    if (!Object.hasOwn(tools, i)) throw declaration('Sparse array');
    const toolRaw: unknown = tools[i];
    if (toolRaw === tools) throw declaration('Cyclic JSON value');
    if (toolRaw === null || typeof toolRaw !== 'object') throw error('UNSUPPORTED_TOOL_TYPE');
    if (Array.isArray(toolRaw)) throw error('UNSUPPORTED_TOOL_TYPE');
    if (Object.getPrototypeOf(toolRaw) !== Object.prototype && Object.getPrototypeOf(toolRaw) !== null) throw declaration('Non-plain JSON object');
    const tool = toolRaw as Record<string, unknown>;
    if (tool.type !== 'function') throw error('UNSUPPORTED_TOOL_TYPE');
    for (const k of Object.keys(tool)) if (k !== 'type' && k !== 'function') throw declaration(`Unexpected tool key ${k}`);
    const fnRaw = tool.function;
    if (fnRaw === tools || fnRaw === toolRaw) throw declaration('Cyclic JSON value');
    if (!fnRaw || typeof fnRaw !== 'object' || Array.isArray(fnRaw)) throw declaration('Invalid function declaration');
    if (Object.getPrototypeOf(fnRaw) !== Object.prototype && Object.getPrototypeOf(fnRaw) !== null) throw declaration('Non-plain JSON object');
    const fn = fnRaw as Record<string, unknown>;
    for (const k of Object.keys(fn)) if (k !== 'name' && k !== 'description' && k !== 'parameters' && k !== 'strict') throw declaration(`Unexpected function key ${k}`);
    if (typeof fn.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(fn.name)) throw declaration('Invalid function name');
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
      const seen = new Set<unknown>([tools, toolRaw, fnRaw]);
      jsonTree(parameters, paramState, 0, seen, LIMITS.depth * 3 + 1, DEFAULT_JSON_TREE_LIMITS);
      addDecl(paramState.nodes, 10 + (paramState.bytes || 0));
      checkSchema(parameters);
      compiledParameters = cloneAndFreeze(parameters) as SchemaValue;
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
  if (!isPlainObject(schema)) throw error('INVALID_RESPONSE_FORMAT', 'Output schema must be a plain JSON object', 400);
  try {
    jsonTree(schema, { nodes: 0 }, 0, new Set(), LIMITS.depth * 3 + 4);
  } catch (e) {
    throw mapOutputSchemaError(e);
  }
  let text;
  try { text = JSON.stringify(schema); } catch { throw error('INVALID_RESPONSE_FORMAT', 'Output schema is not JSON serializable', 400); }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > LIMITS.bytes) {
    throw error('OUTPUT_SCHEMA_SIZE_LIMIT', 'Output schema exceeds 256 KiB budget', 400);
  }
  try {
    checkSchema(schema, { rejectUnsupportedKeywords: true });
  } catch (e) {
    throw error(errorCode(e) === 'TOOL_SIZE_LIMIT' ? 'OUTPUT_SCHEMA_SIZE_LIMIT' : 'UNSUPPORTED_OUTPUT_SCHEMA', errorMessage(e) || 'Unsupported output schema', 400);
  }
  const compiled = cloneAndFreeze(schema) as SchemaValue;
  if (compiled && typeof compiled === 'object') {
    compiledOutputSchemas.add(compiled);
  }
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
      let ts: string[] | null = schemaType(s);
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

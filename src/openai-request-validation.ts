import { codePointLength } from './prompt-tool-schema.ts';
import { plainObject, protocolError } from './tool-protocol.ts';
import { MAX_IMAGES, MAX_IMAGE_URL_BYTES, MAX_TOTAL_IMAGE_URL_BYTES, normalizeImageUrl, normalizeAudioInput, normalizeVideoUrl, normalizeDocumentFile, resolveMaxImages } from './image-input.ts';
import type { ValidatedImageCache } from './image-input.ts';
import { DEFAULT_THINKING_LEVEL, NATIVE_MODELS, canonicalModel, fixedThinkingLevelFor, ignoresThinkingInput, isSynchronousThinkingLevel, REASONING_EFFORT_LEVELS, resolveDefaultThinkingLevel } from './openai-models.ts';
import type { CanonicalContentPart, RequestRecord } from './openai-canonical-types.ts';
import { isSafeWebUrl } from './image-url.ts';

export const MAX_ANNOTATIONS = 64;

export const fail = (code: string, status: number = 400, param: string | null = null): never => { throw protocolError(code, status, param); };
export const PROMPT_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES = 16 * 1024;
export const NATIVE_YOUTUBE_PROMPT_MAX_BYTES = 16 * 1024;
function invalidSearchPromptLimit(): never {
  throw Object.assign(
    new RangeError(
      `Invalid GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES: expected integer in [${String(DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES)}, ${String(PROMPT_MAX_BYTES)}]`,
    ),
    { code: 'INVALID_NATIVE_SEARCH_MAX_PROMPT_BYTES', status: 400 },
  );
}
export function resolveNativeSearchMaxPromptBytes(value: unknown = process.env.GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES): number {
  if (value === undefined || value === null) return DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES;
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES;
    if (!/^\d+$/.test(trimmed)) invalidSearchPromptLimit();
    parsed = Number(trimmed);
  } else {
    invalidSearchPromptLimit();
  }
  if (!Number.isSafeInteger(parsed) || parsed < DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES || parsed > PROMPT_MAX_BYTES) {
    invalidSearchPromptLimit();
  }
  return parsed;
}
export const MAX_STRIPPED_REASONING_BYTES = 16 * 1024 * 1024;
export const MAX_MESSAGES = 8192;
const REQUEST_MAX_NODES = 131072;
export function resolveMaxPromptChars(env: NodeJS.ProcessEnv | null | undefined = process.env): number {
  const configured = Number(env?.GEMINI_PROMPT_MAX_CHARS);
  return Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, PROMPT_MAX_BYTES) : PROMPT_MAX_BYTES;
}
function thinkingSettings(body: RequestRecord, { defaultThinkingLevel }: { defaultThinkingLevel?: number | undefined } = {}): number {
  const controls: number[] = [];
  for (const effort of [body.reasoning_effort, (body.reasoning as Record<string, unknown> | undefined)?.effort]) {
    if (effort === undefined) continue;
    if (typeof effort !== 'string' || !Object.hasOwn(REASONING_EFFORT_LEVELS, effort)) fail('INVALID_REASONING_EFFORT');
    controls.push(REASONING_EFFORT_LEVELS[effort as string] as number);
  }
  if (body.thinking_level !== undefined) {
    if (!Number.isSafeInteger(body.thinking_level) || (body.thinking_level as number) < 0 || (body.thinking_level as number) > 4) fail('INVALID_THINKING_LEVEL');
    controls.push(body.thinking_level as number);
  }
  if (controls.some(level => level !== controls[0])) fail('CONFLICTING_THINKING_SETTINGS');
  const fallbackLevel = isSynchronousThinkingLevel(defaultThinkingLevel)
    ? defaultThinkingLevel
    : resolveDefaultThinkingLevel();
  const level = controls[0] ?? fallbackLevel;
  if (level === 3) fail('NATIVE_DEEP_THINK_UNSUPPORTED', 422);
  return level;
}
export function keys(value: unknown, allowed: readonly string[], prefix: string = ''): void {
  if (!plainObject(value)) fail('INVALID_REQUEST');
  const unexpected = Object.keys(value as Record<string, unknown>).find((key: string) => !allowed.includes(key));
  if (unexpected !== undefined) {
    const safeParam = /^[A-Za-z0-9_.-]{1,64}$/.test(unexpected)
      ? prefix ? `${prefix}.${unexpected}` : unexpected
      : null;
    fail('UNSUPPORTED_PARAMETER', 400, safeParam);
  }
}
// Bound work before compiling schemas, cloning tools or joining text blocks.
// This is independent of the gateway's raw HTTP body limit.
export function requestBudget(root: unknown, { maxImages = MAX_IMAGES }: { maxImages?: number | null } = {}): void {
  const imageLimit = resolveMaxImages(maxImages);
  let nodes = 0, bytes = 0, imageBytes = 0, strippedReasoningBytes = 0, imageCount = 0;
  // Only declared user-image URL slots and stripped reasoning fields get separate budgets.
  const imageSlots = new WeakMap<object, { key: string; kind: string }>();
  const strippedSlots = new WeakMap<object, Set<string>>();
  const markStripped = (obj: object, key: string): void => {
    let keySet = strippedSlots.get(obj);
    if (!keySet) {
      keySet = new Set<string>();
      strippedSlots.set(obj, keySet);
    }
    keySet.add(key);
  };
  const mark = (part: unknown): void => {
    if (!plainObject(part) || typeof part.type !== 'string' || !Object.hasOwn(MEDIA_PART_SPECS, part.type)) return;
    const spec = MEDIA_PART_SPECS[part.type as MediaPartType];
    if (++imageCount > imageLimit) fail('IMAGE_COUNT_EXCEEDED', 413);
    const payload = part[part.type];
    if (plainObject(payload)) imageSlots.set(payload, spec.slot);
  };
  const rootRecord: Record<string, unknown> = plainObject(root) ? root : {};
  const rawMessages = Array.isArray(rootRecord.messages) ? (rootRecord.messages as unknown[]) : null;
  const messageScanLimit = rawMessages ? Math.min(rawMessages.length, MAX_MESSAGES) : 0;
  for (let mi = 0; mi < messageScanLimit; mi++) {
    const message = rawMessages?.[mi];
    if (!plainObject(message)) continue;
    if (message.role === 'user' && Array.isArray(message.content) && message.content.length <= 1024) for (const part of message.content) mark(part);
    if (message.role === 'assistant') {
      if (Object.hasOwn(message, 'reasoning_content')) markStripped(message, 'reasoning_content');
      if (Object.hasOwn(message, 'reasoning')) markStripped(message, 'reasoning');
      if (Array.isArray(message.tool_calls) && message.tool_calls.length <= 32) {
        for (const call of message.tool_calls) {
          if (plainObject(call) && plainObject(call.extra_content) && plainObject(call.extra_content.google)) {
            markStripped(call.extra_content.google, 'thought_signature');
          }
        }
      }
    }
  }
  const ancestors = new Set<unknown>();
  const visit = (value: unknown, depth: number, slot: string | null = null): void => {
    if (++nodes > REQUEST_MAX_NODES || depth > 32) fail('REQUEST_TOO_LARGE', 413);
    if (typeof value === 'string') {
      if (slot === 'image' || slot === 'media') {
        const len = Buffer.byteLength(value);
        if (len > MAX_IMAGE_URL_BYTES) fail(slot === 'media' ? 'MEDIA_TOO_LARGE' : 'IMAGE_TOO_LARGE', 413);
        imageBytes += len;
      } else if (slot === 'stripped') {
        strippedReasoningBytes += Buffer.byteLength(value);
      } else bytes += Buffer.byteLength(value);
    }
    else if (value === null || value === undefined || typeof value === 'boolean') bytes += 4;
    else if (typeof value === 'number' && Number.isFinite(value)) bytes += 8;
    else {
      if (!Array.isArray(value) && !plainObject(value)) fail('INVALID_REQUEST');
      if (ancestors.has(value)) fail('INVALID_REQUEST');
      ancestors.add(value);
      if (Array.isArray(value)) {
        if (value.length > 32768) fail('REQUEST_TOO_LARGE', 413);
        for (let i = 0; i < value.length; i++) {
          if (!Object.hasOwn(value, i)) fail('INVALID_REQUEST');
          visit(value[i], depth + 1);
        }
      } else {
        const record = value as Record<string, unknown>;
        const recordKeys = Object.keys(record);
        if (recordKeys.length > 4096) fail('REQUEST_TOO_LARGE', 413);
        const attachmentSlot = imageSlots.get(value);
        const strippedSet = strippedSlots.get(value);
        for (let i = 0; i < recordKeys.length; i++) {
          const key = recordKeys[i] as string;
          bytes += Buffer.byteLength(key);
          const childSlot = attachmentSlot?.key === key ? attachmentSlot.kind : strippedSet?.has(key) ? 'stripped' : null;
          visit(record[key], depth + 1, childSlot);
        }
      }
      ancestors.delete(value);
    }
    if (bytes > PROMPT_MAX_BYTES || imageBytes > MAX_TOTAL_IMAGE_URL_BYTES || strippedReasoningBytes > MAX_STRIPPED_REASONING_BYTES) fail('REQUEST_TOO_LARGE', 413);
  };
  visit(root, 0);
}
type MediaPartType = 'image_url' | 'input_audio' | 'video_url' | 'file';
interface MediaPartSpec {
  readonly slot: { readonly key: string; readonly kind: 'image' | 'media' };
  readonly roleError: string;
  readonly allowedKeys: readonly string[];
  readonly normalize: (payload: unknown, imageCache?: ValidatedImageCache) => CanonicalContentPart;
}
const MEDIA_PART_SPECS: Readonly<Record<MediaPartType, MediaPartSpec>> = Object.freeze({
  image_url: {
    slot: Object.freeze({ key: 'url', kind: 'image' }),
    roleError: 'UNSUPPORTED_IMAGE_ROLE',
    allowedKeys: ['url', 'detail'],
    normalize: (payload, imageCache) => {
      const imageUrl = payload as Record<string, unknown>;
      return { type: 'image_url', image_url: { url: normalizeImageUrl(imageUrl.url, imageUrl.detail, imageCache), detail: 'auto' } };
    },
  },
  input_audio: {
    slot: Object.freeze({ key: 'data', kind: 'media' }),
    roleError: 'UNSUPPORTED_MEDIA_ROLE',
    allowedKeys: ['data', 'format'],
    normalize: (payload, imageCache) => ({ type: 'input_audio', input_audio: normalizeAudioInput(payload, imageCache) }),
  },
  video_url: {
    slot: Object.freeze({ key: 'url', kind: 'media' }),
    roleError: 'UNSUPPORTED_MEDIA_ROLE',
    allowedKeys: ['url'],
    normalize: (payload, imageCache) => ({ type: 'video_url', video_url: { url: normalizeVideoUrl((payload as Record<string, unknown>).url, imageCache) } }),
  },
  file: {
    slot: Object.freeze({ key: 'file_data', kind: 'media' }),
    roleError: 'UNSUPPORTED_MEDIA_ROLE',
    allowedKeys: ['file_data', 'filename'],
    normalize: (payload, imageCache) => ({ type: 'file', file: normalizeDocumentFile(payload, imageCache) }),
  },
});

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.isWellFormed()) fail('INVALID_TEXT');
  const textValue = value as string;
  if (textValue.length > resolveMaxPromptChars() || (textValue.length * 3 > PROMPT_MAX_BYTES && Buffer.byteLength(textValue) > PROMPT_MAX_BYTES)) fail('PROMPT_TOO_LARGE', 413);
  return textValue;
}
// Validate UTF-8 and hard byte bounds for stripped replay scratchpad fields
// without enforcing GEMINI_PROMPT_MAX_CHARS (which bounds rendered prompt text).
export function strippedText(value: unknown, param: string | null = null): string {
  if (typeof value !== 'string') fail('INVALID_TEXT', 400, param);
  if ((value as string).length * 3 > PROMPT_MAX_BYTES && Buffer.byteLength(value as string) > PROMPT_MAX_BYTES) fail('REQUEST_TOO_LARGE', 413, param);
  if (!(value as string).isWellFormed()) fail('INVALID_TEXT', 400, param);
  return value as string;
}
export function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) fail('INVALID_TOOL_CALL_ID');
  return value as string;
}
function validateUrlCitation(citation: unknown): void {
  if (!plainObject(citation)) fail('UNSUPPORTED_ANNOTATIONS');
  const citationRecord = citation as Record<string, unknown>;
  const keysPresent = Object.keys(citationRecord);
  if (keysPresent.length !== 4 || !['url', 'title', 'start_index', 'end_index'].every((k: string) => Object.hasOwn(citationRecord, k))) {
    fail('UNSUPPORTED_ANNOTATIONS');
  }
  if (!isSafeWebUrl(citationRecord.url)) fail('UNSUPPORTED_ANNOTATIONS');
  if (typeof citationRecord.title !== 'string' || !citationRecord.title.isWellFormed() || citationRecord.title.length > 512) {
    fail('UNSUPPORTED_ANNOTATIONS');
  }
  if (!Number.isSafeInteger(citationRecord.start_index) || !Number.isSafeInteger(citationRecord.end_index) || (citationRecord.start_index as number) < 0 || (citationRecord.end_index as number) < (citationRecord.start_index as number)) {
    fail('UNSUPPORTED_ANNOTATIONS');
  }
}
export function validateReplayAnnotations(annotations: unknown): void {
  if (!Array.isArray(annotations) || annotations.length > MAX_ANNOTATIONS) fail('UNSUPPORTED_ANNOTATIONS');
  for (const itemRaw of annotations as unknown[]) {
    if (!plainObject(itemRaw) || itemRaw.type !== 'url_citation') fail('UNSUPPORTED_ANNOTATIONS');
    const item = itemRaw as Record<string, unknown>;
    if (Object.keys(item).length !== 2 || !Object.hasOwn(item, 'url_citation')) fail('UNSUPPORTED_ANNOTATIONS');
    validateUrlCitation(item.url_citation);
  }
}
export function content(value: unknown, { assistant = false, user = false, imageCache }: { assistant?: boolean; user?: boolean; imageCache?: ValidatedImageCache } = {}): string | CanonicalContentPart[] | null {
  if (value === null && assistant) return null;
  if (typeof value === 'string') return text(value);
  if (!Array.isArray(value) || !value.length || value.length > 1024) fail('INVALID_MESSAGE_CONTENT');
  const parts = (value as unknown[]).map((partRaw: unknown): CanonicalContentPart => {
    if (!plainObject(partRaw)) fail('INVALID_REQUEST');
    const part = partRaw as Record<string, unknown>;
    const type = part.type;
    if (typeof type === 'string' && Object.hasOwn(MEDIA_PART_SPECS, type)) {
      const spec = MEDIA_PART_SPECS[type as MediaPartType];
      if (!user) fail(spec.roleError);
      keys(part, ['type', type], 'messages.content');
      keys(part[type], spec.allowedKeys, `messages.content.${type}`);
      return spec.normalize(part[type], imageCache);
    }
    keys(part, ['type', 'text'], 'messages.content');
    if (type !== 'text') fail('UNSUPPORTED_CONTENT_TYPE');
    return { type: 'text', text: text(part.text) };
  });
  return parts.some((part: CanonicalContentPart) => part.type !== 'text')
    ? parts
    : parts.map((part: CanonicalContentPart) => (part as { text: string }).text).join('');
}
export interface CanonicalSettings {
  model: string;
  thinking_level: number | null;
  stream: boolean;
  native_search?: true | 'auto' | undefined;
  native_youtube?: true | undefined;
  [key: string]: unknown;
}
export function requestedModel(body: RequestRecord): { search: boolean; nativeTool: boolean; model: unknown; alias: unknown } {
  const search = body.native_search === true || body.native_search === 'auto';
  const model = body.model === undefined ? (search ? 'gemini-auto' : 'gemini-neon') : body.model;
  return {
    search,
    nativeTool: search || body.native_youtube === true,
    model,
    alias: typeof model === 'string' ? canonicalModel(model) : model,
  };
}
export function settings(body: RequestRecord, { allowAutoModel = true, defaultThinkingLevel }: { allowAutoModel?: boolean; defaultThinkingLevel?: number | undefined } = {}): CanonicalSettings {
  const allowedModels: readonly string[] = allowAutoModel ? NATIVE_MODELS : NATIVE_MODELS;
  const { nativeTool, model, alias } = requestedModel(body);
  if (typeof model !== 'string') fail('UNSUPPORTED_MODEL', 400, 'model');
  const aliasStr = alias as string;
  if (!allowedModels.includes(aliasStr)) fail('UNSUPPORTED_MODEL', 400, 'model');
  // A fixed-level model (or Auto smart selection) carries a fixed/absent wire level, so caller
  // thinking hints are ignored rather than rejected. Native tool modes keep strict validation,
  // and native_youtube keeps its safe default (high/2) unless the caller specifies a level.
  const fixedLevel = fixedThinkingLevelFor(aliasStr);
  const thinking = fixedLevel ?? (ignoresThinkingInput(aliasStr, { nativeTool })
    ? null
    : thinkingSettings(body, {
        defaultThinkingLevel: body.native_youtube === true ? DEFAULT_THINKING_LEVEL : defaultThinkingLevel,
      }));
  if (body.stream !== undefined && typeof body.stream !== 'boolean') fail('INVALID_STREAM', 400, 'stream');
  if (body.native_search !== undefined && typeof body.native_search !== 'boolean' && body.native_search !== 'auto') fail('INVALID_NATIVE_SEARCH', 400, 'native_search');
  if (body.native_youtube !== undefined && typeof body.native_youtube !== 'boolean') fail('INVALID_NATIVE_YOUTUBE', 400, 'native_youtube');
  return {
    model: aliasStr,
    thinking_level: thinking,
    stream: (body.stream as boolean | undefined) ?? false,
    ...(body.native_search === true || body.native_search === 'auto' ? { native_search: body.native_search } : {}),
    ...(body.native_youtube === true ? { native_youtube: true as const } : {}),
  };
}
// Known sampling/format hints are inert and deliberately omitted from the
// canonical body, prompt and native request. Token hints remain disclosed below.
export function compatibility(payload: RequestRecord, { ignoreEffort = false }: { ignoreEffort?: boolean } = {}): Record<string, unknown> {
  if (payload.store !== undefined && payload.store !== false && payload.store !== null) fail('UNSUPPORTED_STORE', 400, 'store');
  if (payload.parallel_tool_calls !== undefined && typeof payload.parallel_tool_calls !== 'boolean') fail('INVALID_PARALLEL_TOOL_CALLS', 400, 'parallel_tool_calls');
  let reasoning: Record<string, unknown> | undefined;
  if (payload.reasoning !== undefined) {
    keys(payload.reasoning, ['summary', 'effort'], 'reasoning');
    const reasoningRecord = payload.reasoning as Record<string, unknown>;
    if (reasoningRecord.summary !== undefined && reasoningRecord.summary !== 'none') fail('UNSUPPORTED_REASONING');
    reasoning = { ...(reasoningRecord.summary === undefined ? {} : {summary:'none'}), ...(reasoningRecord.effort === undefined || ignoreEffort ? {} : {effort:reasoningRecord.effort}) };
  }
  if (payload.include !== undefined) fail('UNSUPPORTED_INCLUDE');
  let prompt_cache_key: string | undefined;
  if (payload.prompt_cache_key !== undefined) {
    if (typeof payload.prompt_cache_key !== 'string' || !payload.prompt_cache_key.length || Buffer.byteLength(payload.prompt_cache_key) > 128) fail('INVALID_PROMPT_CACHE_KEY');
    prompt_cache_key = payload.prompt_cache_key as string;
  }
  let client_metadata: Record<string, unknown> | undefined;
  if (payload.client_metadata !== undefined) {
    const m = payload.client_metadata;
    const entries: Array<[string, unknown]> = plainObject(m) ? Object.entries(m) : [];
    const bytes = entries.reduce((total: number, [k, v]: [string, unknown]) => total + Buffer.byteLength(k) + (typeof v === 'string' ? Buffer.byteLength(v) : 0), 0);
    if (!plainObject(m) || entries.length > 16 || entries.some(([k,v]: [string, unknown]) => !k.length || Buffer.byteLength(k) > 64 || typeof v !== 'string' || Buffer.byteLength(v) > 2048) || bytes > 8192) fail('INVALID_CLIENT_METADATA');
    client_metadata = { ...(m as Record<string, unknown>) };
  }
  const tokenHints: Record<string, boolean> = {};
  for (const key of ['max_tokens', 'max_completion_tokens']) {
    if (payload[key] === undefined) continue;
    // Only retain that a hint was supplied, never its ignored value.
    tokenHints[key] = true;
  }
  return { ...tokenHints, ...(payload.store === false ? { store: false } : {}), ...(payload.parallel_tool_calls === undefined ? {} : { parallel_tool_calls: payload.parallel_tool_calls }), ...(payload.reasoning_effort === undefined || ignoreEffort ? {} : {reasoning_effort:payload.reasoning_effort}), ...(reasoning ? { reasoning } : {}), ...(prompt_cache_key !== undefined ? { prompt_cache_key } : {}), ...(client_metadata ? { client_metadata } : {}) };
}

const SERVICE_TIERS = new Set(['auto', 'default', 'flex', 'priority', 'scale']);
const VERBOSITY_VALUES = new Set(['low', 'medium', 'high']);
function validBoundedUtf8(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value, 'utf8') <= maxBytes;
}
export function validBoundedChars(value: unknown, maxChars: number, maxBytes: number = maxChars * 4): value is string {
  return validBoundedUtf8(value, maxBytes) && codePointLength(value) <= maxChars;
}
export function validateInertOpenAIFields(payload: RequestRecord): void {
  if (payload.user !== undefined && payload.user !== null && !validBoundedUtf8(payload.user, 256)) {
    fail('INVALID_USER', 400, 'user');
  }
  if (payload.metadata !== undefined && payload.metadata !== null) {
    if (!plainObject(payload.metadata)) fail('INVALID_METADATA', 400, 'metadata');
    const entries = Object.entries(payload.metadata as Record<string, unknown>);
    if (entries.length > 16) fail('INVALID_METADATA', 400, 'metadata');
    for (const [k, v] of entries) {
      if (!k.length || !validBoundedChars(k, 64, 256)) fail('INVALID_METADATA', 400, 'metadata');
      const ok = v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || validBoundedChars(v, 512, 2048);
      if (!ok) fail('INVALID_METADATA', 400, 'metadata');
    }
  }
  if (payload.service_tier !== undefined && payload.service_tier !== null && (typeof payload.service_tier !== 'string' || !SERVICE_TIERS.has(payload.service_tier))) {
    fail('UNSUPPORTED_PARAMETER', 400, 'service_tier');
  }
  if (payload.n !== undefined && payload.n !== null && payload.n !== 1) fail('UNSUPPORTED_PARAMETER', 400, 'n');
  if (payload.stop !== undefined && payload.stop !== null) {
    if (Array.isArray(payload.stop)) {
      if (payload.stop.length > 16 || (payload.stop as unknown[]).some((s: unknown) => !validBoundedUtf8(s, 256))) fail('INVALID_STOP', 400, 'stop');
    } else if (!validBoundedUtf8(payload.stop, 256)) {
      fail('INVALID_STOP', 400, 'stop');
    }
  }
  if (payload.logit_bias !== undefined && payload.logit_bias !== null) {
    if (!plainObject(payload.logit_bias)) fail('INVALID_LOGIT_BIAS', 400, 'logit_bias');
    const entries = Object.entries(payload.logit_bias as Record<string, unknown>);
    if (entries.length > 256 || entries.some(([k, v]: [string, unknown]) => !k.length || k.length > 32 || typeof v !== 'number' || !Number.isFinite(v) || v < -100 || v > 100)) {
      fail('INVALID_LOGIT_BIAS', 400, 'logit_bias');
    }
  }
  if (payload.verbosity !== undefined && payload.verbosity !== null && (typeof payload.verbosity !== 'string' || !VERBOSITY_VALUES.has(payload.verbosity))) {
    fail('INVALID_VERBOSITY', 400, 'verbosity');
  }
  if (payload.modalities !== undefined && payload.modalities !== null) {
    if (!Array.isArray(payload.modalities) || payload.modalities.length !== 1 || payload.modalities[0] !== 'text') {
      fail('UNSUPPORTED_PARAMETER', 400, 'modalities');
    }
  }
}

export function validateToolCallExtraContent(extraContent: unknown): void {
  if (extraContent === undefined || extraContent === null) return;
  if (!plainObject(extraContent)) fail('UNSUPPORTED_PARAMETER', 400, 'messages.tool_calls.extra_content');
  keys(extraContent, ['google'], 'messages.tool_calls.extra_content');
  const { google } = extraContent as Record<string, unknown>;
  if (google === undefined || google === null) return;
  if (!plainObject(google)) fail('UNSUPPORTED_PARAMETER', 400, 'messages.tool_calls.extra_content.google');
  keys(google, ['thought_signature'], 'messages.tool_calls.extra_content.google');
  const sig = (google as Record<string, unknown>).thought_signature;
  if (sig === undefined || sig === null) return;
  if (typeof sig !== 'string') fail('UNSUPPORTED_PARAMETER', 400, 'messages.tool_calls.extra_content.google.thought_signature');
  strippedText(sig, 'messages.tool_calls.extra_content.google.thought_signature');
}

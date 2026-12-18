import { plainObject, protocolError } from './tool-protocol.ts';
import { MAX_IMAGES, MAX_IMAGE_URL_BYTES, MAX_TOTAL_IMAGE_URL_BYTES, normalizeImageUrl, normalizeAudioInput, normalizeVideoUrl, normalizeDocumentFile, resolveMaxImages } from './image-input.ts';
import type { ValidatedImageCache } from './image-input.ts';
import { NATIVE_MODELS, canonicalModel, REASONING_EFFORT_LEVELS } from './openai-models.ts';
import type { CanonicalContentPart, RequestRecord } from './openai-canonical-types.ts';
import { isSafeWebUrl } from './image-url.ts';
import { hasControlChars } from './text-guards.ts';

export const MAX_ANNOTATIONS = 64;
export const MAX_REASONING_PARTS = 256;
export const TOOL_IDENTIFIER_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Lib ES2023 lacks String.prototype.isWellFormed (ES2024); Node 24 provides it at runtime.
declare global {
  interface String {
    isWellFormed(): boolean;
  }
}

export const fail = (code: string, status: number = 400, param: string | null = null): never => { throw protocolError(code, status, param); };
export const PROMPT_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES = 16 * 1024;
export const NATIVE_YOUTUBE_PROMPT_MAX_BYTES = 16 * 1024;
export function resolveNativeSearchMaxPromptBytes(value: unknown = process.env.GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES): number {
  if (value === undefined || value === null) return DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES;
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES;
    if (!/^\d+$/.test(trimmed)) {
      throw Object.assign(
        new RangeError(
          `Invalid GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES: expected integer in [${String(DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES)}, ${String(PROMPT_MAX_BYTES)}]`,
        ),
        { code: 'INVALID_NATIVE_SEARCH_MAX_PROMPT_BYTES', status: 400 },
      );
    }
    parsed = Number(trimmed);
  } else {
    throw Object.assign(
      new RangeError(
        `Invalid GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES: expected integer in [${String(DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES)}, ${String(PROMPT_MAX_BYTES)}]`,
      ),
      { code: 'INVALID_NATIVE_SEARCH_MAX_PROMPT_BYTES', status: 400 },
    );
  }
  if (!Number.isSafeInteger(parsed) || parsed < DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES || parsed > PROMPT_MAX_BYTES) {
    throw Object.assign(
      new RangeError(
        `Invalid GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES: expected integer in [${String(DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES)}, ${String(PROMPT_MAX_BYTES)}]`,
      ),
      { code: 'INVALID_NATIVE_SEARCH_MAX_PROMPT_BYTES', status: 400 },
    );
  }
  return parsed;
}
export const REQUEST_MAX_NON_IMAGE_BYTES = PROMPT_MAX_BYTES;
export const MAX_STRIPPED_REASONING_BYTES = 16 * 1024 * 1024;
export const MAX_MESSAGES = 8192;
const REQUEST_MAX_NODES = 131072;
export function resolveMaxPromptChars(env: NodeJS.ProcessEnv | null | undefined = process.env): number {
  const configured = Number(env?.GEMINI_PROMPT_MAX_CHARS);
  return Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, PROMPT_MAX_BYTES) : PROMPT_MAX_BYTES;
}
function thinkingSettings(body: RequestRecord): number {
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
  const level = controls[0] ?? 2;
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
  const mark = (part: unknown, responses: boolean = false): void => {
    if (!plainObject(part)) return;
    if ((responses && part.type === 'input_image') || (!responses && part.type === 'image_url')) {
      if (++imageCount > imageLimit) fail('IMAGE_COUNT_EXCEEDED', 413);
      if (responses) imageSlots.set(part, { key: 'image_url', kind: 'image' });
      else if (plainObject(part.image_url)) imageSlots.set(part.image_url, { key: 'url', kind: 'image' });
    } else if (!responses && part.type === 'input_audio') {
      if (++imageCount > imageLimit) fail('IMAGE_COUNT_EXCEEDED', 413);
      if (plainObject(part.input_audio)) imageSlots.set(part.input_audio, { key: 'data', kind: 'media' });
    } else if (!responses && part.type === 'video_url') {
      if (++imageCount > imageLimit) fail('IMAGE_COUNT_EXCEEDED', 413);
      if (plainObject(part.video_url)) imageSlots.set(part.video_url, { key: 'url', kind: 'media' });
    } else if (!responses && part.type === 'file') {
      if (++imageCount > imageLimit) fail('IMAGE_COUNT_EXCEEDED', 413);
      if (plainObject(part.file)) imageSlots.set(part.file, { key: 'file_data', kind: 'media' });
    } else if (responses && part.type === 'input_file') {
      if (++imageCount > imageLimit) fail('IMAGE_COUNT_EXCEEDED', 413);
      imageSlots.set(part, { key: 'file_data', kind: 'media' });
    }
  };
  const rootRecord: Record<string, unknown> = plainObject(root) ? root : {};
  for (const message of Array.isArray(rootRecord.messages) ? (rootRecord.messages as unknown[]).slice(0, MAX_MESSAGES) : []) {
    if (!plainObject(message)) continue;
    if (message.role === 'user' && Array.isArray(message.content) && message.content.length <= 1024) for (const part of message.content) mark(part);
    if (message.role === 'assistant') {
      markStripped(message, 'reasoning_content');
      markStripped(message, 'reasoning');
      if (Array.isArray(message.tool_calls) && message.tool_calls.length <= 32) {
        for (const call of message.tool_calls) {
          if (plainObject(call) && plainObject(call.extra_content) && plainObject(call.extra_content.google)) {
            markStripped(call.extra_content.google, 'thought_signature');
          }
        }
      }
    }
  }
  for (const item of Array.isArray(rootRecord.input) ? (rootRecord.input as unknown[]).slice(0, MAX_MESSAGES) : []) {
    if (!plainObject(item)) continue;
    if (item.type === 'input_image' || item.type === 'input_file') mark(item, true);
    if (item.role === 'user' && Array.isArray(item.content) && item.content.length <= 1024) for (const part of item.content) mark(part, true);
    if ((item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && Array.isArray(item.output) && item.output.length <= 1024) for (const part of item.output) mark(part, true);
    if (item.type === 'reasoning') markStripped(item, 'encrypted_content');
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
    if (bytes > REQUEST_MAX_NON_IMAGE_BYTES || imageBytes > MAX_TOTAL_IMAGE_URL_BYTES || strippedReasoningBytes > MAX_STRIPPED_REASONING_BYTES) fail('REQUEST_TOO_LARGE', 413);
  };
  visit(root, 0);
}
export function text(value: unknown, options?: { nullable?: false | undefined }): string;
export function text(value: unknown, options: { nullable: true }): string | null;
// 输入：unknown 值与可空标记；输出：校验后的字符串（可空时可为 null）；预期：非法文本抛 INVALID_TEXT。
export function text(value: unknown, { nullable = false }: { nullable?: boolean | undefined } = {}): string | null {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || !value.isWellFormed()) fail('INVALID_TEXT');
  const textValue = value as string;
  if (textValue.length > resolveMaxPromptChars() || Buffer.byteLength(textValue) > PROMPT_MAX_BYTES) fail('PROMPT_TOO_LARGE', 413);
  return textValue;
}
// Validate UTF-8 and hard byte bounds for stripped replay scratchpad fields
// without enforcing GEMINI_PROMPT_MAX_CHARS (which bounds rendered prompt text).
export function strippedText(value: unknown, param: string | null = null): string {
  if (typeof value !== 'string') fail('INVALID_TEXT', 400, param);
  if (Buffer.byteLength(value as string) > PROMPT_MAX_BYTES) fail('REQUEST_TOO_LARGE', 413, param);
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
export function validateReplayAnnotations(annotations: unknown, { chat = false }: { chat?: boolean } = {}): void {
  if (!Array.isArray(annotations) || annotations.length > MAX_ANNOTATIONS) fail('UNSUPPORTED_ANNOTATIONS');
  for (const itemRaw of annotations as unknown[]) {
    if (!plainObject(itemRaw) || itemRaw.type !== 'url_citation') fail('UNSUPPORTED_ANNOTATIONS');
    const item = itemRaw as Record<string, unknown>;
    if (chat) {
      if (Object.keys(item).length !== 2 || !Object.hasOwn(item, 'url_citation')) fail('UNSUPPORTED_ANNOTATIONS');
      validateUrlCitation(item.url_citation);
    } else {
      if (Object.keys(item).some((k: string) => !['type', 'url', 'title', 'start_index', 'end_index'].includes(k))) fail('UNSUPPORTED_ANNOTATIONS');
      const citation: Record<string, unknown> = { ...item };
      delete citation.type;
      validateUrlCitation(citation);
    }
  }
}
export function content(value: unknown, { assistant = false, responses = false, user = false, toolOutput = false, prefix = 'messages.content', imageCache }: { assistant?: boolean; responses?: boolean; user?: boolean; toolOutput?: boolean; prefix?: string; imageCache?: ValidatedImageCache } = {}): string | CanonicalContentPart[] | null {
  if (value === null && assistant) return null;
  if (typeof value === 'string') return text(value);
  if (!Array.isArray(value) || !value.length || value.length > 1024) fail('INVALID_MESSAGE_CONTENT');
  const parts = (value as unknown[]).map((partRaw: unknown): CanonicalContentPart => {
    const part = partRaw as Record<string, unknown>;
    if (plainObject(part) && part.type === (responses ? 'input_image' : 'image_url')) {
      if (!user) fail('UNSUPPORTED_IMAGE_ROLE');
      keys(part, responses ? ['type', 'image_url', 'detail'] : ['type', 'image_url'], prefix);
      if (!responses) keys(part.image_url, ['url', 'detail'], `${prefix}.image_url`);
      const url = responses ? part.image_url : (part.image_url as Record<string, unknown>).url;
      const detail = responses ? part.detail : (part.image_url as Record<string, unknown>).detail;
      return { type: 'image_url', image_url: { url: normalizeImageUrl(url, detail, imageCache), detail: 'auto' } };
    }
    if (!responses && plainObject(part) && part.type === 'input_audio') {
      if (!user) fail('UNSUPPORTED_MEDIA_ROLE');
      keys(part, ['type', 'input_audio'], prefix);
      keys(part.input_audio, ['data', 'format'], `${prefix}.input_audio`);
      return { type: 'input_audio', input_audio: normalizeAudioInput(part.input_audio, imageCache) };
    }
    if (!responses && plainObject(part) && part.type === 'video_url') {
      if (!user) fail('UNSUPPORTED_MEDIA_ROLE');
      keys(part, ['type', 'video_url'], prefix);
      keys(part.video_url, ['url'], `${prefix}.video_url`);
      return { type: 'video_url', video_url: { url: normalizeVideoUrl((part.video_url as Record<string, unknown>).url, imageCache) } };
    }
    if (!responses && plainObject(part) && part.type === 'file') {
      if (!user) fail('UNSUPPORTED_MEDIA_ROLE');
      keys(part, ['type', 'file'], prefix);
      keys(part.file, ['file_data', 'filename'], `${prefix}.file`);
      return { type: 'file', file: normalizeDocumentFile(part.file, imageCache) };
    }
    if (responses && plainObject(part) && part.type === 'input_file') {
      if (toolOutput) fail('UNSUPPORTED_CONTENT_TYPE');
      if (!user) fail('UNSUPPORTED_MEDIA_ROLE');
      keys(part, ['type', 'file_data', 'filename'], prefix);
      return {
        type: 'file',
        file: normalizeDocumentFile(
          { file_data: part.file_data, ...(part.filename !== undefined ? { filename: part.filename } : {}) },
          imageCache,
        ),
      };
    }
    if (toolOutput) {
      keys(part, ['type', 'text'], prefix);
      if (part.type !== 'input_text') fail('UNSUPPORTED_CONTENT_TYPE');
      return { type: 'text', text: text(part.text) };
    }
    keys(part, responses ? ['type', 'text', 'annotations', 'logprobs', 'parsed'] : ['type', 'text'], prefix);
    if (part.parsed !== undefined && (part.parsed !== null || !assistant)) fail('UNSUPPORTED_PARAMETER', 400, `${prefix}.parsed`);
    if (!(responses ? ['input_text', 'output_text', 'text'] : ['text']).includes(part.type as string)) fail('UNSUPPORTED_CONTENT_TYPE');
    if (part.annotations !== undefined) {
      if (!assistant || !['output_text', 'text'].includes(part.type as string)) fail('UNSUPPORTED_ANNOTATIONS');
      validateReplayAnnotations(part.annotations, { chat: false });
    }
    if (part.logprobs !== undefined && part.logprobs !== null && (!Array.isArray(part.logprobs) || part.logprobs.length)) fail('UNSUPPORTED_PARAMETER', 400, `${prefix}.logprobs`);
    return { type: 'text', text: text(part.text) };
  });
  const hasMediaPart = parts.some((part: CanonicalContentPart) => part.type === 'image_url' || part.type === 'input_audio' || part.type === 'video_url' || part.type === 'file');
  return hasMediaPart ? parts : parts.map((part: CanonicalContentPart) => (part as { text: string }).text).join('');
}
export interface CanonicalSettings {
  model: string;
  thinking_level: number;
  stream: boolean;
  native_search?: true | 'auto' | undefined;
  native_youtube?: true | undefined;
  [key: string]: unknown;
}
export function settings(body: RequestRecord, { allowAutoModel = false }: { allowAutoModel?: boolean } = {}): CanonicalSettings {
  const model = body.model === undefined ? 'gemini-neon' : body.model;
  if (typeof model !== 'string') fail('UNSUPPORTED_MODEL', 400, 'model');
  const alias = canonicalModel(model);
  const allowedModels: readonly string[] = allowAutoModel ? [...NATIVE_MODELS, 'gemini-auto'] : NATIVE_MODELS;
  if (!allowedModels.includes(alias)) fail('UNSUPPORTED_MODEL', 400, 'model');
  const thinking = thinkingSettings(body);
  if (body.stream !== undefined && typeof body.stream !== 'boolean') fail('INVALID_STREAM', 400, 'stream');
  if (body.native_search !== undefined && typeof body.native_search !== 'boolean' && body.native_search !== 'auto') fail('INVALID_NATIVE_SEARCH', 400, 'native_search');
  if (body.native_youtube !== undefined && typeof body.native_youtube !== 'boolean') fail('INVALID_NATIVE_YOUTUBE', 400, 'native_youtube');
  return {
    model: alias,
    thinking_level: thinking,
    stream: (body.stream as boolean | undefined) ?? false,
    ...(body.native_search === true || body.native_search === 'auto' ? { native_search: body.native_search } : {}),
    ...(body.native_youtube === true ? { native_youtube: true as const } : {}),
  };
}
// Known sampling/format hints are inert and deliberately omitted from the
// canonical body, prompt and native request. Token hints remain disclosed below.
export function compatibility(payload: RequestRecord, responses: boolean = false): Record<string, unknown> {
  if (payload.store !== undefined && payload.store !== false && payload.store !== null) fail('UNSUPPORTED_STORE', 400, 'store');
  if (payload.parallel_tool_calls !== undefined && typeof payload.parallel_tool_calls !== 'boolean') fail('INVALID_PARALLEL_TOOL_CALLS', 400, 'parallel_tool_calls');
  let reasoning: Record<string, unknown> | undefined;
  if (payload.reasoning !== undefined) {
    keys(payload.reasoning, ['summary', 'effort'], 'reasoning');
    const reasoningRecord = payload.reasoning as Record<string, unknown>;
    if (reasoningRecord.summary !== undefined && (responses ? !['none', 'auto', 'concise', 'detailed'].includes(reasoningRecord.summary as string) : reasoningRecord.summary !== 'none')) fail('UNSUPPORTED_REASONING');
    // Responses summary modes beyond none are accepted but no summary text is produced.
    reasoning = { ...(reasoningRecord.summary === undefined || (responses && reasoningRecord.summary !== 'none') ? {} : {summary:'none'}), ...(reasoningRecord.effort === undefined ? {} : {effort:reasoningRecord.effort}) };
  }
  let include: unknown[] | undefined;
  if (payload.include !== undefined) {
    if (!responses || !Array.isArray(payload.include) || (payload.include as unknown[]).some((v: unknown) => v !== 'reasoning.encrypted_content') || new Set(payload.include as unknown[]).size !== (payload.include as unknown[]).length) fail('UNSUPPORTED_INCLUDE');
    include = [...(payload.include as unknown[])];
  }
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
  return { ...tokenHints, ...(payload.store === false ? { store: false } : {}), ...(payload.parallel_tool_calls === undefined ? {} : { parallel_tool_calls: payload.parallel_tool_calls }), ...(payload.reasoning_effort === undefined ? {} : {reasoning_effort:payload.reasoning_effort}), ...(reasoning ? { reasoning } : {}), ...(include ? { include } : {}), ...(prompt_cache_key !== undefined ? { prompt_cache_key } : {}), ...(client_metadata ? { client_metadata } : {}) };
}

const SERVICE_TIERS = new Set(['auto', 'default', 'flex', 'priority', 'scale']);
const VERBOSITY_VALUES = new Set(['low', 'medium', 'high']);
const TRUNCATION_VALUES = new Set(['auto', 'disabled']);
function validBoundedUtf8(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value, 'utf8') <= maxBytes;
}
export function validBoundedChars(value: unknown, maxChars: number, maxBytes: number = maxChars * 4): value is string {
  return validBoundedUtf8(value, maxBytes) && Array.from(value).length <= maxChars;
}
export function validateInertOpenAIFields(payload: RequestRecord, { responses = false }: { responses?: boolean } = {}): void {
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
  if (responses) {
    if (payload.truncation !== undefined && payload.truncation !== null && (typeof payload.truncation !== 'string' || !TRUNCATION_VALUES.has(payload.truncation))) {
      fail('UNSUPPORTED_PARAMETER', 400, 'truncation');
    }
    return;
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

function validateReplayItemId(value: unknown): void {
  if (value === undefined || value === null) return;
  if (!validBoundedChars(value, 256, 256) || hasControlChars(value)) {
    fail('INVALID_INPUT_ITEM', 400, 'input.id');
  }
}
export function validateReplayItemMeta(item: unknown, { allowCaller = false, allowAsync = false }: { allowCaller?: boolean; allowAsync?: boolean } = {}): void {
  const itemRecord = item as Record<string, unknown>;
  validateReplayItemId(itemRecord.id);
  if (itemRecord.status !== undefined && itemRecord.status !== null && itemRecord.status !== 'completed') {
    fail('INVALID_INPUT_STATUS', 400, 'input.status');
  }
  if (allowCaller && itemRecord.caller !== undefined && itemRecord.caller !== null) {
    const caller = itemRecord.caller as Record<string, unknown>;
    if (!plainObject(caller) || Object.keys(caller).some((k: string) => k !== 'type') || caller.type !== 'direct') {
      fail('UNSUPPORTED_PARAMETER', 400, 'input.caller');
    }
  }
  if (allowAsync && itemRecord.async !== undefined && itemRecord.async !== null && itemRecord.async !== false) {
    fail('UNSUPPORTED_PARAMETER', 400, 'input.async');
  }
}
export function validateReasoningItem(item: unknown): void {
  const itemRecord = item as Record<string, unknown>;
  keys(itemRecord, ['type', 'id', 'status', 'summary', 'content', 'encrypted_content'], 'input');
  validateReplayItemMeta(itemRecord);
  if (itemRecord.summary !== undefined && itemRecord.summary !== null) {
    if (!Array.isArray(itemRecord.summary) || itemRecord.summary.length > MAX_REASONING_PARTS) fail('INVALID_REASONING_ITEM', 400, 'input.summary');
    for (const partRaw of itemRecord.summary as unknown[]) {
      const part = partRaw as Record<string, unknown>;
      keys(part, ['type', 'text'], 'input.summary');
      if (part.type !== 'summary_text') fail('UNSUPPORTED_CONTENT_TYPE', 400, 'input.summary');
      strippedText(part.text, 'input.summary');
    }
  }
  if (itemRecord.content !== undefined && itemRecord.content !== null) {
    if (!Array.isArray(itemRecord.content) || itemRecord.content.length > MAX_REASONING_PARTS) fail('INVALID_REASONING_ITEM', 400, 'input.content');
    for (const partRaw of itemRecord.content as unknown[]) {
      const part = partRaw as Record<string, unknown>;
      keys(part, ['type', 'text'], 'input.content');
      if (part.type !== 'reasoning_text') fail('UNSUPPORTED_CONTENT_TYPE', 400, 'input.content');
      strippedText(part.text, 'input.content');
    }
  }
  if (itemRecord.encrypted_content !== undefined && itemRecord.encrypted_content !== null) {
    strippedText(itemRecord.encrypted_content, 'input.encrypted_content');
  }
}


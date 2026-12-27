import crypto from "node:crypto";
import { MAX_CONTINUATION_BYTES, MAX_CONVERSATION_ID_LENGTH } from "./native-response-limits.ts";
import { parseBoundedJson, compileToolPolicy, isCompiledToolPolicy, getCompiledSerializedTools, formatCallerToolResult, buildToolInstruction } from "../tool-protocol.ts";
import { NATIVE_MODELS, MODEL_MODES, PROMPT_MAX_BYTES, CANONICAL_BUILT, canonicalModel, buildToolTailReminder, temporaryChatForMode } from "../openai-contract.ts";
import { formatAttachmentMarker } from "../image-input.ts";
import type { ContinuationStore, PersistedContinuationEntry, PersistedContinuationState, PersistedContinuationStats } from "./continuation-store.ts";

export const DEFAULT_MAX_CONTINUATION_ENTRIES = 512;
export const DEFAULT_MAX_CONTINUATION_PER_OWNER = 256;
// Empirical probes show temporaryChat continuation handles remain resumable for 17h+;
// default to pure LRU eviction (no wall-clock expiry) while keeping explicit TTL options supported.
export const DEFAULT_CONTINUATION_IDLE_TTL_MS = Number.POSITIVE_INFINITY;
export const DEFAULT_CONTINUATION_MAX_AGE_MS = Number.POSITIVE_INFINITY;
export const DEFAULT_MAX_TURNS_PER_CONVERSATION = 72;
const PREFIX_CACHE_IDLE_TTL_MINUTES_ENV = "GEMINI_PREFIX_CACHE_IDLE_TTL_MINUTES";
const PREFIX_CACHE_MAX_AGE_MINUTES_ENV = "GEMINI_PREFIX_CACHE_MAX_AGE_MINUTES";
const MIN_CONTINUATION_TTL_MINUTES = 1;
const MAX_CONTINUATION_TTL_MINUTES = 1440;

function parseBoundedTtlMinutesEnv(raw: unknown, code: string): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !/^\d{1,5}$/.test(raw.trim())) {
    throw Object.assign(new Error(code), { code, status: 400 });
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < MIN_CONTINUATION_TTL_MINUTES || value > MAX_CONTINUATION_TTL_MINUTES) {
    throw Object.assign(new Error(code), { code, status: 400 });
  }
  return value;
}

export function resolvePrefixCacheTtlEnv(
  env: Record<string, string | undefined> | null | undefined = {},
): { idleTtlMs?: number; maxAgeMs?: number } {
  const idleMinutes = parseBoundedTtlMinutesEnv(env?.[PREFIX_CACHE_IDLE_TTL_MINUTES_ENV], "INVALID_PREFIX_CACHE_IDLE_TTL_MINUTES");
  const maxAgeMinutes = parseBoundedTtlMinutesEnv(env?.[PREFIX_CACHE_MAX_AGE_MINUTES_ENV], "INVALID_PREFIX_CACHE_MAX_AGE_MINUTES");
  if (idleMinutes !== undefined && maxAgeMinutes !== undefined && idleMinutes > maxAgeMinutes) {
    throw Object.assign(new Error("INVALID_PREFIX_CACHE_TTL_RANGE"), {
      code: "INVALID_PREFIX_CACHE_TTL_RANGE",
      status: 400,
    });
  }
  return {
    ...(idleMinutes !== undefined ? { idleTtlMs: idleMinutes * 60 * 1000 } : {}),
    ...(maxAgeMinutes !== undefined ? { maxAgeMs: maxAgeMinutes * 60 * 1000 } : {}),
  };
}
export type PrefixCacheBypassReason =
  | "invalid_request"
  | "native_search"
  | "native_youtube"
  | "response_format"
  | "unsupported_model"
  | "media"
  | "tool_id_collision"
  | "trailing_assistant";
export { MAX_CONTINUATION_BYTES, MAX_CONVERSATION_ID_LENGTH };

export interface ContinuationToolCallView {
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown } | undefined;
}

export interface ContinuationMessageView {
  role?: unknown;
  content?: unknown;
  tool_call_id?: unknown;
  tool_calls?: ContinuationToolCallView[] | undefined;
}

export interface ContinuationImageView {
  kind?: unknown;
  mimeType?: unknown;
}

export interface ContinuationBodyView {
  store?: unknown;
  native_search?: unknown;
  native_youtube?: unknown;
  response_format?: unknown;
  model?: unknown;
  messages?: ContinuationMessageView[] | undefined;
  tools?: unknown;
  tool_choice?: unknown;
  thinking_level?: unknown;
  parallel_tool_calls?: unknown;
  [CANONICAL_BUILT]?: { images?: readonly ContinuationImageView[] | undefined; messages?: Array<{ content?: string | undefined }> | undefined; policy?: unknown } | undefined;
  [key: string]: unknown;
}

export interface ContinuationPlan {
  eligible: boolean;
  bypassReason: PrefixCacheBypassReason | null;
  canHit: boolean;
  canSeed: boolean;
  lastAssistantIdx: number;
  prefixHash: string | null;
  deltaMessages: Array<{ role: string; content: string }> | null;
  deltaPrompt: string | null;
  fullPromptChars: number;
  deltaPromptChars: number;
  deltaImageOffset: number;
  deltaImageCount: number;
  renderDeltaMessages: (images: readonly ContinuationImageView[]) => Array<{ role: string; content: string }>;
  computeNextPrefixHash: (assistantMessage: ContinuationMessageView | null | undefined) => string | null;
}

type NormalizedContentPart =
  | { type: "text"; text: string }
  | { type: "media"; mediaType: string; digest: string }
  | { type: "other"; digest: string };
type NormalizedContent = string | NormalizedContentPart[];
type NormalizedMessage =
  | { role: unknown; tool_call_id: string; content: NormalizedContent }
  | { role: unknown; content: NormalizedContent; tool_calls?: Array<{ id: string; name: unknown; arguments: string }> | undefined };

const NATIVE_MODEL_IDS: readonly string[] = NATIVE_MODELS;

function canonicalJsonValue(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJsonValue).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJsonValue(record[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

const GATEWAY_STRICT_TOOL_CALL_ID_RE = /^call([0-9a-f]{24})$/;

function normalizeToolCallIdForPrefixKey(id: unknown): string {
  if (typeof id !== "string") return "";
  // Canonicalize OpenClaw `toolCallIdMode: "strict"` (`call<24hex>`) back to
  // the gateway's exact emitted `call_<24hex>` form; keep all other caller IDs verbatim.
  return GATEWAY_STRICT_TOOL_CALL_ID_RE.test(id) ? `call_${id.slice(4)}` : id;
}

const MEDIA_CONTENT_PART_TYPES = new Set(["image_url", "input_image", "input_audio", "video_url", "file", "input_file"]);

function contentPartType(part: unknown): string {
  if (part === null || typeof part !== "object") return "";
  const type = (part as { type?: unknown }).type;
  return typeof type === "string" ? type : "";
}

function isTextContentPart(part: unknown): part is { type: "text"; text: string } {
  if (part === null || typeof part !== "object") return false;
  const record = part as { type?: unknown; text?: unknown };
  return record.type === "text" && typeof record.text === "string";
}

function isMediaContentPart(part: unknown): boolean {
  return MEDIA_CONTENT_PART_TYPES.has(contentPartType(part));
}

// eslint-disable-next-line no-control-regex
const NEEDS_JSON_ESCAPE_RE = /["\\\x00-\x1f\uD800-\uDFFF]/;

function hashCanonicalJson(hash: crypto.Hash, value: unknown): void {
  if (typeof value === "string") {
    if (!NEEDS_JSON_ESCAPE_RE.test(value)) {
      hash.update('"');
      hash.update(value);
      hash.update('"');
    } else {
      hash.update(JSON.stringify(value));
    }
    return;
  }
  if (Array.isArray(value)) {
    hash.update("[");
    for (let i = 0; i < value.length; i++) {
      if (i > 0) hash.update(",");
      hashCanonicalJson(hash, value[i]);
    }
    hash.update("]");
    return;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    hash.update("{");
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) hash.update(",");
      const k = keys[i] as string;
      hash.update(JSON.stringify(k));
      hash.update(":");
      hashCanonicalJson(hash, record[k]);
    }
    hash.update("}");
    return;
  }
  const serialized = JSON.stringify(value) as string | undefined;
  hash.update(serialized ?? "undefined");
}

function digestValue(value: unknown): string {
  const hash = crypto.createHash("sha256");
  hashCanonicalJson(hash, value);
  return hash.digest("hex");
}

function normalizeContentForPrefixKey(content: unknown): NormalizedContent {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: NormalizedContentPart[] = [];
  for (const partRaw of content as unknown[]) {
    if (isTextContentPart(partRaw)) {
      parts.push({ type: "text", text: partRaw.text });
      continue;
    }
    const mediaType = contentPartType(partRaw);
    if (MEDIA_CONTENT_PART_TYPES.has(mediaType)) {
      parts.push({ type: "media", mediaType, digest: digestValue(partRaw) });
      continue;
    }
    parts.push({ type: "other", digest: digestValue(partRaw) });
  }
  return parts;
}

function countMediaParts(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const partRaw of content as unknown[]) {
    if (isMediaContentPart(partRaw)) count++;
  }
  return count;
}

function normalizeMessageForPrefixKey(message: ContinuationMessageView, prevalidatedArgs = false): NormalizedMessage {
  const role = message.role;
  const content = normalizeContentForPrefixKey(message.content);
  if (role === "tool") {
    return { role, tool_call_id: normalizeToolCallIdForPrefixKey(message.tool_call_id), content };
  }
  if (role === "assistant") {
    const calls = (message.tool_calls ?? []).map((call) => {
      const rawArgs = call.function?.arguments;
      const parsedArgs: unknown = prevalidatedArgs && typeof rawArgs === "string" ? (JSON.parse(rawArgs) as unknown) : parseBoundedJson(rawArgs);
      return {
        id: normalizeToolCallIdForPrefixKey(call.id),
        name: call.function?.name,
        arguments: canonicalJsonValue(parsedArgs),
      };
    });
    const contentEmpty = typeof content === "string" ? !content.trim() : content.length === 0;
    const normalizedContent = calls.length && contentEmpty ? "" : content;
    return calls.length ? { role, content: normalizedContent, tool_calls: calls } : { role, content };
  }
  return { role, content };
}

function createContinuationPrefixHash(policyHash: string): crypto.Hash {
  const h = crypto.createHash("sha256");
  h.update("v1\0");
  h.update(policyHash);
  return h;
}

function appendNormalizedMessageToHash(hash: crypto.Hash, msg: NormalizedMessage): void {
  hash.update("\0");
  hash.update(JSON.stringify(msg));
}

/**
 * Shared single-source-of-truth planner for opt-in stateless-client Robin
 * continuation prefix caching (`temporaryChat: true`, Gateway Only).
 */
export function buildContinuationPlan(
  body: ContinuationBodyView | null | undefined,
  { compiledPolicy }: { compiledPolicy?: unknown } = {},
): ContinuationPlan {
  const makeIneligible = (bypassReason: PrefixCacheBypassReason): ContinuationPlan => ({
    eligible: false, bypassReason, canHit: false, canSeed: false, lastAssistantIdx: -1, prefixHash: null,
    deltaMessages: null, deltaPrompt: null, fullPromptChars: 0, deltaPromptChars: 0,
    deltaImageOffset: 0, deltaImageCount: 0, renderDeltaMessages: () => [], computeNextPrefixHash: () => null,
  });
  if (!body || typeof body !== "object") return makeIneligible("invalid_request");
  // `store: false` only declines OpenAI-style stored responses (which this plugin never
  // offers); it does not opt out of the ephemeral RAM continuation cursor.
  if (body.native_search) return makeIneligible("native_search");
  if (body.native_youtube) return makeIneligible("native_youtube");
  if (body.response_format) return makeIneligible("response_format");
  const resolvedModel = canonicalModel(body.model);
  if (!NATIVE_MODEL_IDS.includes(resolvedModel)) return makeIneligible("unsupported_model");
  if (!Array.isArray(body.messages) || body.messages.length === 0) return makeIneligible("invalid_request");
  const built = body[CANONICAL_BUILT] ?? null;
  const prevalidatedArgs = built !== null;
  const builtImages = built?.images ?? [];
  let totalMediaParts = 0;
  let lastAssistantIdx = -1;
  let deltaImageOffset = 0;
  let hasToolIdCollision = false;
  let seenNormalizedCallIds: Map<string, string> | null = null;
  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i] as ContinuationMessageView;
    totalMediaParts += countMediaParts(msg.content);
    if (msg.role === "assistant") {
      lastAssistantIdx = i;
      deltaImageOffset = totalMediaParts;
      if (!hasToolIdCollision && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        seenNormalizedCallIds ??= new Map();
        for (const call of msg.tool_calls) {
          const rawId = call.id;
          if (typeof rawId !== "string") continue;
          const normId = normalizeToolCallIdForPrefixKey(rawId);
          const prior = seenNormalizedCallIds.get(normId);
          if (prior !== undefined && prior !== rawId) { hasToolIdCollision = true; break; }
          seenNormalizedCallIds.set(normId, rawId);
        }
      }
    }
  }
  if (builtImages.length !== totalMediaParts) return makeIneligible("media");
  if (hasToolIdCollision) return makeIneligible("tool_id_collision");
  if (lastAssistantIdx === body.messages.length - 1) return makeIneligible("trailing_assistant");

  const candidatePolicy = compiledPolicy ?? built?.policy;
  const policy = isCompiledToolPolicy(candidatePolicy)
    ? candidatePolicy
    : compileToolPolicy(body.tools ?? [], body.tool_choice ?? "auto");
  const serializedTools = getCompiledSerializedTools(policy) ?? "[]";
  const policyHash = crypto.createHash("sha256")
    .update(JSON.stringify({
      model: resolvedModel,
      temporaryChat: temporaryChatForMode(resolvedModel === "gemini-auto" ? null : MODEL_MODES[resolvedModel]),
      thinkingLevel: body.thinking_level ?? null,
      parallelToolCalls: body.parallel_tool_calls ?? true,
      toolChoice: policy.choice,
    }))
    .update("\0")
    .update(serializedTools)
    .digest("hex");

  const fullPromptChars = typeof built?.messages?.[0]?.content === 'string'
    ? Buffer.byteLength(built.messages[0].content, 'utf8')
    : 0;

  const deltaImageCount = Math.max(0, totalMediaParts - deltaImageOffset);

  const runningHash = createContinuationPrefixHash(policyHash);
  const messages = body.messages;
  const appendNormalizedRange = (start: number, end: number): void => {
    if (start >= end) return;
    const chunks = new Array<string>(end - start);
    for (let i = start; i < end; i++) {
      chunks[i - start] = JSON.stringify(normalizeMessageForPrefixKey(messages[i] as ContinuationMessageView, prevalidatedArgs));
    }
    runningHash.update("\0" + chunks.join("\0"));
  };
  const prefixEnd = lastAssistantIdx >= 0 ? lastAssistantIdx + 1 : 0;
  appendNormalizedRange(0, prefixEnd);

  let canHit = false;
  let prefixHash: string | null = null;
  let deltaPrompt: string | null = null;
  let deltaMessages: Array<{ role: string; content: string }> | null = null;
  let renderDeltaMessages: ContinuationPlan["renderDeltaMessages"] = () => [];

  if (lastAssistantIdx >= 0) {
    const rawDelta = body.messages.slice(lastAssistantIdx + 1);
    const deltaRolesSafe = rawDelta.length > 0 && rawDelta.every((m) => m.role === "user" || m.role === "tool");
    if (deltaRolesSafe) {
      const prevAssistant = body.messages[lastAssistantIdx];
      const callIndexById = new Map<string, { index: number; name: string }>();
      (prevAssistant?.tool_calls ?? []).forEach((call, index) => {
        const callName = typeof call.function?.name === 'string' ? call.function.name : '';
        if (typeof call.id === 'string' && call.id) callIndexById.set(call.id, { index, name: callName });
      });
      const renderPrompt = (images: readonly ContinuationImageView[]): string => {
        let imageCursor = 0;
        const renderedParts: string[] = [];
        let hasToolResults = false;
        for (const msg of rawDelta) {
          let content = "";
          if (typeof msg.content === "string") {
            content = msg.content;
          } else if (Array.isArray(msg.content)) {
            for (const partRaw of msg.content as unknown[]) {
              if (isTextContentPart(partRaw)) {
                content += partRaw.text;
                continue;
              }
              if (isMediaContentPart(partRaw)) {
                const imageMeta = images[imageCursor];
                const kind = typeof imageMeta?.kind === "string" && imageMeta.kind ? imageMeta.kind : "image";
                content += formatAttachmentMarker(kind, imageCursor + 1, imageMeta?.mimeType);
                imageCursor++;
              }
            }
          }
          if (msg.role === "user") {
            renderedParts.push("[User]\n" + content);
          } else {
            hasToolResults = true;
            const linked = callIndexById.get(msg.tool_call_id as string);
            renderedParts.push(formatCallerToolResult({
              toolCallId: msg.tool_call_id,
              content,
              ...(linked ? { callIndex: linked.index, name: linked.name } : {}),
            }));
          }
        }
        const tail = policy.enabled
          ? buildToolTailReminder(policy, false)
          : (hasToolResults ? "\n\n" + buildToolInstruction([], "none") : "");
        return renderedParts.join("\n\n") + tail;
      };
      const initialDeltaPrompt = renderPrompt(builtImages.slice(deltaImageOffset));
      if (Buffer.byteLength(initialDeltaPrompt, "utf8") <= PROMPT_MAX_BYTES) {
        canHit = true;
        prefixHash = runningHash.copy().digest("hex");
        deltaPrompt = initialDeltaPrompt;
        deltaMessages = [{ role: "user", content: initialDeltaPrompt }];
        renderDeltaMessages = (images) => [{ role: "user", content: renderPrompt(images) }];
      }
    }
  }

  appendNormalizedRange(prefixEnd, body.messages.length);

  return {
    eligible: true,
    bypassReason: null,
    canHit,
    canSeed: true,
    lastAssistantIdx,
    prefixHash,
    deltaMessages,
    deltaPrompt,
    fullPromptChars,
    deltaPromptChars: deltaPrompt ? Buffer.byteLength(deltaPrompt, 'utf8') : 0,
    deltaImageOffset,
    deltaImageCount,
    renderDeltaMessages,
    computeNextPrefixHash(assistantMessage: ContinuationMessageView | null | undefined) {
      if (!assistantMessage || assistantMessage.role !== "assistant") return null;
      const nextHash = runningHash.copy();
      appendNormalizedMessageToHash(nextHash, normalizeMessageForPrefixKey(assistantMessage));
      return nextHash.digest("hex");
    },
  };
}

function validHandle(convId: unknown, contBytes: unknown): boolean {
  return (
    typeof convId === "string" &&
    convId.length > 0 &&
    convId.length <= MAX_CONVERSATION_ID_LENGTH &&
    Buffer.isBuffer(contBytes) &&
    contBytes.length > 0 &&
    contBytes.length <= MAX_CONTINUATION_BYTES
  );
}

/**
 * Bounded LRU single-writer leased conversation cursor store for
 * stateless-client Robin continuation prefix caching (`temporaryChat: true`),
 * with optional `ContinuationStore` persistence across restarts.
 *
 * Security & correctness invariants:
 * - Keys are process-local HMAC-SHA256 digests over (owner, partition, prefixHash) in memory-only mode,
 *   or deterministic SHA-256 digests when backed by a `ContinuationStore`.
 * - Strictly 1 head per `conversationId` (no branching/fork reuse of a single cursor).
 * - Synchronous `available -> leased` lock; concurrent forks miss immediately with zero wait.
 * - Late commits after disable, owner revoke, account removal, or generation change are ignored.
 * - Never exposes hashes, conversationIds, tokens, or prompts in stats, and only persists when a `ContinuationStore` is configured.
 */
export interface ContinuationGuard {
  epoch: number;
}

export interface ContinuationLeaseCommitInput {
  nextPrefixHash?: string | null | undefined;
  nextContBytes?: Buffer | null | undefined;
  nextConvId?: string | null | undefined;
  savedWireBytes?: number | undefined;
  accountLabel?: string | null | undefined;
}

export interface ContinuationLease {
  accountId: string;
  convId: string;
  contBytes: Buffer;
  turns: number;
  epoch: number;
  commit: (input?: ContinuationLeaseCommitInput) => boolean;
  invalidate: () => void;
  releaseWithoutCommit: () => void;
}

export type ContinuationRetireReason =
  | "expired"
  | "evicted"
  | "replaced"
  | "invalidated"
  | "account_evicted"
  | "owner_evicted"
  | "clear";

export interface ContinuationRetireEvent {
  accountId: string;
  conversationId: string;
  reason: ContinuationRetireReason;
}

export interface ContinuationCacheOptions {
  maxEntries?: number | undefined;
  maxEntriesPerOwner?: number | undefined;
  idleTtlMs?: number | undefined;
  maxAgeMs?: number | undefined;
  maxTurnsPerConversation?: number | undefined;
  now?: (() => number) | undefined;
  store?: ContinuationStore | null | undefined;
  onRetire?: ((event: ContinuationRetireEvent) => void) | null | undefined;
}

type ContinuationEntryMetadata = Omit<PersistedContinuationEntry, "contBytes">;

function normalizeAccountLabel(label: unknown): string | undefined {
  if (typeof label !== "string") return undefined;
  const trimmed = label.trim();
  return trimmed || undefined;
}

export interface ContinuationAccountSnapshot {
  accountId: string;
  entries: number;
  available: number;
  leased: number;
  turns: number;
}

export interface ContinuationSnapshot extends PersistedContinuationStats {
  enabled: boolean;
  entries: number;
  available: number;
  maxEntries: number;
  maxEntriesPerOwner: number;
  idleTtlMs: number;
  maxAgeMs: number;
  maxTurnsPerConversation: number;
  leased: number;
  retirements: { idle: number; maxAge: number; maxTurns: number };
  accounts?: ContinuationAccountSnapshot[] | undefined;
}

export interface ContinuationEntryView extends ContinuationEntryMetadata {
  leased: boolean;
  contBytesLength: number;
}

interface ContinuationEntry extends ContinuationEntryMetadata {
  contBytes: Buffer;
  contBytesBase64: string;
  leased: boolean;
  generation: number;
  alive: boolean;
}

export class ContinuationCache {
  readonly maxEntries: number;
  readonly maxEntriesPerOwner: number;
  readonly idleTtlMs: number;
  readonly maxAgeMs: number;
  readonly maxTurnsPerConversation: number;
  readonly now: () => number;

  #secret: Buffer | null = null;
  #store: ContinuationStore | null = null;
  #byKey = new Map<string, ContinuationEntry>();
  #byConvId = new Map<string, ContinuationEntry>();
  #byOwner = new Map<string, Set<ContinuationEntry>>();
  #byCreatedAt = new Set<ContinuationEntry>();
  #byKeyOrderDirty = false;
  #byCreatedAtOrderDirty = false;
  #lastKeyTs = Number.NEGATIVE_INFINITY;
  #lastCreatedTs = Number.NEGATIVE_INFINITY;
  #epoch = 0;
  #hits = 0;
  #misses = 0;
  #seeds = 0;
  #fallbacks = 0;
  #bypasses = 0;
  #evictions = 0;
  #retirements = { idle: 0, maxAge: 0, maxTurns: 0 };
  #savedWireBytes = 0;
  #leasedCount = 0;
  #listeners = new Set<() => void>();
  #onRetire: ((event: ContinuationRetireEvent) => void) | null = null;

  constructor({
    maxEntries = DEFAULT_MAX_CONTINUATION_ENTRIES,
    maxEntriesPerOwner = DEFAULT_MAX_CONTINUATION_PER_OWNER,
    idleTtlMs = DEFAULT_CONTINUATION_IDLE_TTL_MS,
    maxAgeMs = DEFAULT_CONTINUATION_MAX_AGE_MS,
    maxTurnsPerConversation = DEFAULT_MAX_TURNS_PER_CONVERSATION,
    now = Date.now,
    store = null,
    onRetire = null,
  }: ContinuationCacheOptions = {}) {
    this.maxEntries = maxEntries;
    this.maxEntriesPerOwner = maxEntriesPerOwner;
    this.idleTtlMs = idleTtlMs;
    this.maxAgeMs = maxAgeMs;
    this.maxTurnsPerConversation = maxTurnsPerConversation;
    this.now = now;
    this.#store = store ?? null;
    this.#onRetire = typeof onRetire === "function" ? onRetire : null;
    if (this.#store) {
      this.#hydrateFromStore();
    }
  }

  get epoch(): number {
    return this.#epoch;
  }

  captureGuard(): ContinuationGuard {
    return { epoch: this.#epoch };
  }

  #guardValid(guard: ContinuationGuard | null | undefined): boolean {
    return Boolean(guard && guard.epoch === this.#epoch);
  }

  #hmac(owner: string, partition: string | null | undefined, prefixHash: string): string {
    const payload = `${owner}\0${partition ?? ""}\0${prefixHash}`;
    if (this.#store) {
      return crypto.createHash("sha256").update(`v2\0${payload}`).digest("hex");
    }
    this.#secret ??= crypto.randomBytes(32);
    return crypto.createHmac("sha256", this.#secret).update(payload).digest("hex");
  }

  #entryMetadata(entry: ContinuationEntry): ContinuationEntryMetadata {
    return {
      key: entry.key,
      owner: entry.owner,
      partition: entry.partition,
      accountId: entry.accountId,
      ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {}),
      convId: entry.convId,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
      turns: entry.turns,
    };
  }

  #statsSnapshot(): PersistedContinuationStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      seeds: this.#seeds,
      fallbacks: this.#fallbacks,
      bypasses: this.#bypasses,
      evictions: this.#evictions,
      savedWireBytes: this.#savedWireBytes,
    };
  }

  #hydrateFromStore(): void {
    if (!this.#store) return;
    const loaded = typeof this.#store.loadStateSync === "function"
      ? this.#store.loadStateSync()
      : { entries: this.#store.loadSync() };
    if (loaded.stats) {
      this.#hits = loaded.stats.hits;
      this.#misses = loaded.stats.misses;
      this.#seeds = loaded.stats.seeds;
      this.#fallbacks = loaded.stats.fallbacks;
      this.#bypasses = loaded.stats.bypasses;
      this.#evictions = loaded.stats.evictions;
      this.#savedWireBytes = loaded.stats.savedWireBytes;
    }
    const now = this.now();
    for (const e of loaded.entries) {
      const contBuf = Buffer.from(e.contBytes, "base64");
      if (!validHandle(e.convId, contBuf)) continue;
      const entry: ContinuationEntry = {
        key: e.key,
        owner: e.owner,
        partition: e.partition,
        accountId: e.accountId,
        ...(normalizeAccountLabel(e.accountLabel) ? { accountLabel: normalizeAccountLabel(e.accountLabel) } : {}),
        convId: e.convId,
        contBytes: contBuf,
        contBytesBase64: contBuf.toString("base64"),
        createdAt: e.createdAt,
        lastUsedAt: e.lastUsedAt,
        turns: e.turns,
        leased: false,
        generation: 0,
        alive: true,
      };
      if (this.#isExpired(entry, now)) continue;
      if (this.#byKey.has(entry.key) || this.#byConvId.has(entry.convId)) continue;
      while ((this.#byOwner.get(entry.owner)?.size ?? 0) >= this.maxEntriesPerOwner) {
        if (!this.#evictOldest(entry.owner)) break;
      }
      if ((this.#byOwner.get(entry.owner)?.size ?? 0) >= this.maxEntriesPerOwner) continue;
      while (this.#byKey.size >= this.maxEntries) {
        if (!this.#evictOldest(null)) break;
      }
      if (this.#byKey.size >= this.maxEntries) continue;
      this.#insertEntry(entry);
    }
  }

  #exportPersistedEntries(): PersistedContinuationEntry[] {
    const now = this.now();
    const entries: PersistedContinuationEntry[] = [];
    for (const entry of this.#byKey.values()) {
      if (!entry.alive || this.#isExpired(entry, now)) continue;
      entries.push({ ...this.#entryMetadata(entry), contBytes: entry.contBytesBase64 });
    }
    return entries;
  }

  #exportPersistedState(): PersistedContinuationState {
    return {
      entries: this.#exportPersistedEntries(),
      stats: this.#statsSnapshot(),
    };
  }

  #schedulePersist(): void {
    this.#store?.scheduleSave(() => this.#exportPersistedState());
    this.#notify();
  }

  #notify(): void {
    if (this.#listeners.size === 0) return;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // Observer errors must never break request handling.
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }

  // Returns live entries ordered from MRU (most recently used) to LRU (oldest / next to evict).
  listEntries(): ContinuationEntryView[] {
    const out: ContinuationEntryView[] = [];
    for (const entry of this.#byKey.values()) {
      if (!entry.alive) continue;
      out.push({ ...this.#entryMetadata(entry), leased: entry.leased, contBytesLength: entry.contBytes.length });
    }
    out.reverse();
    return out;
  }

  #expiryReason(entry: ContinuationEntry, now: number = this.now()): "idle" | "maxAge" | "maxTurns" | null {
    if (entry.turns >= this.maxTurnsPerConversation) return "maxTurns";
    const idleAt = entry.lastUsedAt + this.idleTtlMs;
    const maxAgeAt = entry.createdAt + this.maxAgeMs;
    const idleExpired = now > idleAt;
    const maxAgeExpired = now > maxAgeAt;
    if (idleExpired && maxAgeExpired) return idleAt <= maxAgeAt ? "idle" : "maxAge";
    if (idleExpired) return "idle";
    if (maxAgeExpired) return "maxAge";
    return null;
  }

  #isExpired(entry: ContinuationEntry, now: number = this.now()): boolean {
    return this.#expiryReason(entry, now) !== null;
  }

  #addOwnerEntry(entry: ContinuationEntry): void {
    let bucket = this.#byOwner.get(entry.owner);
    if (!bucket) {
      bucket = new Set();
      this.#byOwner.set(entry.owner, bucket);
    }
    bucket.add(entry);
  }

  #touchOwnerEntry(entry: ContinuationEntry): void {
    const bucket = this.#byOwner.get(entry.owner);
    if (bucket) {
      bucket.delete(entry);
      bucket.add(entry);
    }
  }

  #deleteOwnerEntry(entry: ContinuationEntry): void {
    const bucket = this.#byOwner.get(entry.owner);
    if (!bucket) return;
    bucket.delete(entry);
    if (bucket.size === 0) this.#byOwner.delete(entry.owner);
  }

  #insertEntry(entry: ContinuationEntry): void {
    if (entry.lastUsedAt < this.#lastKeyTs) this.#byKeyOrderDirty = true;
    else this.#lastKeyTs = entry.lastUsedAt;
    if (entry.createdAt < this.#lastCreatedTs) this.#byCreatedAtOrderDirty = true;
    else this.#lastCreatedTs = entry.createdAt;
    this.#byKey.set(entry.key, entry);
    this.#byConvId.set(entry.convId, entry);
    this.#byCreatedAt.add(entry);
    this.#addOwnerEntry(entry);
  }

  #releaseLease(entry: ContinuationEntry): void {
    if (!entry.leased) return;
    entry.leased = false;
    this.#leasedCount = Math.max(0, this.#leasedCount - 1);
  }

  #notifyRetire(accountId: string, conversationId: string, reason: ContinuationRetireReason): void {
    if (!this.#onRetire || !accountId || !conversationId) return;
    if (this.#byConvId.has(conversationId)) return;
    try {
      this.#onRetire({ accountId, conversationId, reason });
    } catch {
      // Best-effort retire hook must never disrupt cache state transitions.
    }
  }

  #deleteEntry(
    entry: ContinuationEntry,
    countEviction = false,
    reason: ContinuationRetireReason | null = null,
    { suppressRetire = false }: { suppressRetire?: boolean } = {},
  ): void {
    const existed = this.#byKey.get(entry.key) === entry;
    if (existed) { this.#byKey.delete(entry.key); this.#byCreatedAt.delete(entry); }
    const removedConvId = this.#byConvId.get(entry.convId) === entry;
    if (removedConvId) this.#byConvId.delete(entry.convId);
    if (existed) {
      this.#releaseLease(entry);
      this.#deleteOwnerEntry(entry);
      if (countEviction) this.#evictions++;
    }
    entry.alive = false;
    if (removedConvId && !suppressRetire && reason) {
      this.#notifyRetire(entry.accountId, entry.convId, reason);
    }
  }

  #purgeExpired(now: number = this.now()): number {
    if (this.idleTtlMs === Number.POSITIVE_INFINITY && this.maxAgeMs === Number.POSITIVE_INFINITY) return 0;
    let purged = 0;
    if (this.#byKeyOrderDirty || this.#byCreatedAtOrderDirty) {
      for (const entry of [...this.#byKey.values()]) {
        if (entry.leased) continue;
        const reason = this.#expiryReason(entry, now);
        if (reason) {
          this.#retirements[reason]++;
          this.#deleteEntry(entry, true, "expired");
          purged++;
        }
      }
      return purged;
    }
    if (this.idleTtlMs !== Number.POSITIVE_INFINITY) {
      for (const entry of [...this.#byKey.values()]) {
        if (now - entry.lastUsedAt <= this.idleTtlMs) break;
        if (!entry.leased) {
          const reason = this.#expiryReason(entry, now) ?? "idle";
          this.#retirements[reason]++;
          this.#deleteEntry(entry, true, "expired");
          purged++;
        }
      }
    }
    if (this.maxAgeMs !== Number.POSITIVE_INFINITY) {
      for (const entry of [...this.#byCreatedAt.values()]) {
        if (now - entry.createdAt <= this.maxAgeMs) break;
        if (!entry.leased) {
          const reason = this.#expiryReason(entry, now) ?? "maxAge";
          this.#retirements[reason]++;
          this.#deleteEntry(entry, true, "expired");
          purged++;
        }
      }
    }
    return purged;
  }

  #evictOldest(owner: string | null = null): boolean {
    const iter = owner === null ? this.#byKey.values() : (this.#byOwner.get(owner)?.values() ?? []);
    for (const entry of iter) {
      if (entry.leased) continue;
      this.#deleteEntry(entry, false, "evicted", { suppressRetire: true });
      return true;
    }
    return false;
  }

  purgeExpired(now: number = this.now()): number {
    const purged = this.#purgeExpired(now);
    if (purged > 0) this.#schedulePersist();
    return purged;
  }

  hasActiveConversation(accountId: string | null | undefined, convId: string): boolean {
    if (typeof convId !== "string" || !convId) return false;
    const entry = this.#byConvId.get(convId);
    if (!entry || !entry.alive) return false;
    if (accountId !== undefined && accountId !== null && entry.accountId !== accountId) return false;
    if (entry.leased) return true;
    return !this.#isExpired(entry);
  }

  getLeasedConversationIds(accountId?: string | null): string[] {
    const ids: string[] = [];
    for (const entry of this.#byConvId.values()) {
      if (!entry.alive || !entry.leased) continue;
      if (accountId && entry.accountId !== accountId) continue;
      ids.push(entry.convId);
    }
    return ids;
  }

  evictAccount(accountId: string, { notifyRetire = true }: { notifyRetire?: boolean } = {}): number {
    let removed = 0;
    for (const entry of [...this.#byKey.values()]) {
      if (entry.accountId === accountId && !entry.leased) {
        this.#deleteEntry(entry, true, "account_evicted", { suppressRetire: !notifyRetire });
        removed++;
      }
    }
    if (removed > 0) this.#schedulePersist();
    return removed;
  }

  /**
   * Read-only affinity hint for admission/pool selection before acquiring a lease.
   * Returns null if no unleased, unexpired entry exists for this key.
   */
  peekAccountId(owner: string, partition: string | null | undefined, prefixHash: string): string | null {
    if (!owner || !prefixHash) return null;
    const key = this.#hmac(owner, partition, prefixHash);
    const entry = this.#byKey.get(key);
    if (!entry || entry.leased || this.#isExpired(entry)) return null;
    return entry.accountId;
  }

  /**
   * Synchronously acquire an exclusive lease for an existing conversation head.
   * Returns a lease object on hit, or null on miss (never blocks).
   */
  acquireLease({ owner, partition, prefixHash, availableAccountIds }: { owner: string; partition?: string | null | undefined; prefixHash: string; availableAccountIds?: ReadonlySet<string> | null | undefined }): ContinuationLease | null {
    const miss = (): null => {
      this.#misses++;
      this.#schedulePersist();
      return null;
    };
    if (!owner || !prefixHash) return miss();
    const now = this.now();
    this.#purgeExpired(now);
    const key = this.#hmac(owner, partition, prefixHash);
    const entry = this.#byKey.get(key);
    if (!entry) return miss();
    if (entry.leased) return miss();
    const expiryReason = this.#expiryReason(entry, now);
    if (expiryReason) {
      this.#retirements[expiryReason]++;
      this.#deleteEntry(entry, true, "expired");
      return miss();
    }
    if (availableAccountIds && !availableAccountIds.has(entry.accountId)) return miss();

    entry.leased = true;
    this.#leasedCount++;
    entry.generation++;
    const generation = entry.generation;
    const leaseGuard = this.captureGuard();
    this.#hits++;
    this.#notify();

    let finished = false;
    return {
      accountId: entry.accountId,
      convId: entry.convId,
      contBytes: Buffer.from(entry.contBytes),
      turns: entry.turns,
      epoch: leaseGuard.epoch,
      commit: ({ nextPrefixHash, nextContBytes, nextConvId, savedWireBytes = 0, accountLabel }: ContinuationLeaseCommitInput = {}): boolean => {
        if (finished) return false;
        finished = true;
        if (
          !entry.alive ||
          entry.generation !== generation ||
          !this.#guardValid(leaseGuard) ||
          !nextPrefixHash ||
          !validHandle(nextConvId, nextContBytes) ||
          nextConvId !== entry.convId
        ) {
          if (entry.alive && entry.generation === generation) {
            this.#deleteEntry(entry, false, "invalidated");
            this.#schedulePersist();
          }
          return false;
        }
        const commitNow = this.now();
        const nextTurns = entry.turns + 1;
        // Check expiry BEFORE removing old key from #byKey so #deleteEntry
        // accurately removes the entry from #byOwner without leaking owner quota.
        if (Number.isFinite(savedWireBytes) && savedWireBytes > 0) {
          this.#savedWireBytes += Math.floor(savedWireBytes);
        }
        const commitExpiry = commitNow - entry.createdAt > this.maxAgeMs
          ? "maxAge"
          : nextTurns >= this.maxTurnsPerConversation
            ? "maxTurns"
            : null;
        if (commitExpiry) {
          this.#retirements[commitExpiry]++;
          this.#deleteEntry(entry, true, "expired");
          this.#schedulePersist();
          return false;
        }
        const nextKey = this.#hmac(owner, partition, nextPrefixHash);
        const collision = this.#byKey.get(nextKey);
        if (collision && collision !== entry) {
          this.#deleteEntry(collision, true, "replaced");
        }
        this.#byKey.delete(entry.key);
        entry.key = nextKey;
        const nextContBuf = Buffer.from(nextContBytes as Buffer);
        entry.contBytes = nextContBuf;
        entry.contBytesBase64 = nextContBuf.toString("base64");
        entry.turns = nextTurns;
        if (commitNow < this.#lastKeyTs) this.#byKeyOrderDirty = true;
        else this.#lastKeyTs = commitNow;
        entry.lastUsedAt = commitNow;
        this.#releaseLease(entry);
        const nextLabel = normalizeAccountLabel(accountLabel);
        if (nextLabel) entry.accountLabel = nextLabel;
        this.#byKey.set(nextKey, entry);
        this.#touchOwnerEntry(entry);
        this.#schedulePersist();
        return true;
      },
      invalidate: () => {
        if (finished) return;
        finished = true;
        if (entry.alive && entry.generation === generation) {
          this.#deleteEntry(entry, false, "invalidated");
          this.#schedulePersist();
        }
      },
      releaseWithoutCommit: () => {
        if (finished) return;
        finished = true;
        if (entry.alive && entry.generation === generation) {
          this.#releaseLease(entry);
          this.#schedulePersist();
        }
      },
    };
  }

  commitSeed({ owner, partition, accountId, accountLabel, nextPrefixHash, contBytes, convId, enabledEpoch = null, guard = null }: { owner: string; partition?: string | null | undefined; accountId: string; accountLabel?: string | null | undefined; nextPrefixHash: string; contBytes: Buffer; convId: string; enabledEpoch?: number | null | undefined; guard?: ContinuationGuard | null | undefined }): boolean {
    if (guard) {
      if (!this.#guardValid(guard)) return false;
    } else if (enabledEpoch !== this.#epoch) {
      return false;
    }
    if (!owner || !accountId || !nextPrefixHash || !validHandle(convId, contBytes)) return false;
    if (this.maxEntriesPerOwner <= 0 || this.maxEntries <= 0 || this.maxTurnsPerConversation <= 1) return false;
    const now = this.now();
    const evictionsBefore = this.#evictions;
    this.#purgeExpired(now);
    const persistIfPurged = (): false => {
      if (this.#evictions > evictionsBefore) this.#schedulePersist();
      return false;
    };

    const existingConv = this.#byConvId.get(convId);
    const key = this.#hmac(owner, partition, nextPrefixHash);
    const existingKey = this.#byKey.get(key);
    if (existingConv?.leased || existingKey?.leased) return persistIfPurged();

    const replaced = new Set<ContinuationEntry>();
    if (existingConv) replaced.add(existingConv);
    if (existingKey) replaced.add(existingKey);

    let replacedOwnerCount = 0;
    for (const entry of replaced) {
      if (entry.owner === owner) replacedOwnerCount++;
    }

    const ownerBucket = this.#byOwner.get(owner);
    const ownerCountAfterReplace = (ownerBucket?.size ?? 0) - replacedOwnerCount;
    const ownerEvictNeeded = Math.max(0, ownerCountAfterReplace - (this.maxEntriesPerOwner - 1));
    const toEvict = new Set<ContinuationEntry>();
    if (ownerEvictNeeded > 0) {
      for (const candidate of ownerBucket?.values() ?? []) {
        if (candidate.leased || replaced.has(candidate)) continue;
        toEvict.add(candidate);
        if (toEvict.size >= ownerEvictNeeded) break;
      }
      if (toEvict.size < ownerEvictNeeded) return persistIfPurged();
    }

    const totalCountAfterOwnerEvict = this.#byKey.size - replaced.size - toEvict.size;
    const globalEvictNeeded = Math.max(0, totalCountAfterOwnerEvict - (this.maxEntries - 1));
    if (globalEvictNeeded > 0) {
      const targetEvictCount = toEvict.size + globalEvictNeeded;
      for (const candidate of this.#byKey.values()) {
        if (candidate.leased || replaced.has(candidate) || toEvict.has(candidate)) continue;
        toEvict.add(candidate);
        if (toEvict.size >= targetEvictCount) break;
      }
      if (toEvict.size < targetEvictCount) return persistIfPurged();
    }

    for (const entry of replaced) {
      if (entry === existingConv) {
        this.#deleteEntry(entry, false, null, { suppressRetire: true });
      } else {
        this.#deleteEntry(entry, false, "replaced");
      }
    }
    for (const entry of toEvict) {
      this.#deleteEntry(entry, true, "evicted");
    }

    const normalizedLabel = normalizeAccountLabel(accountLabel);
    const contBuf = Buffer.from(contBytes);
    const entry: ContinuationEntry = {
      key,
      owner,
      partition: partition ?? "",
      accountId,
      ...(normalizedLabel ? { accountLabel: normalizedLabel } : {}),
      convId,
      contBytes: contBuf,
      contBytesBase64: contBuf.toString("base64"),
      createdAt: now,
      lastUsedAt: now,
      turns: 1,
      leased: false,
      generation: 0,
      alive: true,
    };
    this.#insertEntry(entry);
    this.#seeds++;
    this.#schedulePersist();
    return true;
  }

  recordFallback(): void {
    this.#fallbacks++;
    this.#schedulePersist();
  }

  recordBypass(): void {
    this.#bypasses++;
    this.#schedulePersist();
  }

  clear({ persist = true, notifyRetire = true }: { persist?: boolean; notifyRetire?: boolean } = {}): number {
    const removed = this.#byKey.size;
    const hadEntries = removed > 0 || this.#leasedCount > 0;
    const retired = notifyRetire
      ? [...this.#byConvId.values()].map((entry) => ({ accountId: entry.accountId, convId: entry.convId }))
      : [];
    this.#epoch++;
    for (const entry of this.#byKey.values()) {
      entry.alive = false;
      entry.leased = false;
    }
    this.#leasedCount = 0;
    this.#byKey.clear();
    this.#byConvId.clear();
    this.#byOwner.clear();
    this.#byCreatedAt.clear();
    this.#byKeyOrderDirty = false;
    this.#byCreatedAtOrderDirty = false;
    this.#lastKeyTs = Number.NEGATIVE_INFINITY;
    this.#lastCreatedTs = Number.NEGATIVE_INFINITY;
    for (const item of retired) {
      this.#notifyRetire(item.accountId, item.convId, "clear");
    }
    if (persist) this.#schedulePersist();
    else if (hadEntries) this.#notify();
    return removed;
  }

  async flushPersistence(): Promise<void> {
    await this.#store?.flush();
  }

  dispose(): void {
    this.#store?.dispose();
  }

  snapshot({ enabled = false, includeAccounts = false }: { enabled?: boolean | undefined; includeAccounts?: boolean | undefined } = {}): ContinuationSnapshot {
    this.#purgeExpired(this.now());
    const entries = this.#byKey.size;
    const leased = this.#leasedCount;
    const byAccount = includeAccounts ? new Map<string, ContinuationAccountSnapshot>() : null;
    if (byAccount) {
      for (const entry of this.#byKey.values()) {
        let bucket = byAccount.get(entry.accountId);
        if (!bucket) {
          bucket = { accountId: entry.accountId, entries: 0, available: 0, leased: 0, turns: 0 };
          byAccount.set(entry.accountId, bucket);
        }
        bucket.entries++;
        if (entry.leased) bucket.leased++;
        else bucket.available++;
        bucket.turns += entry.turns;
      }
    }
    return {
      enabled,
      entries,
      available: entries - leased,
      maxEntries: this.maxEntries,
      maxEntriesPerOwner: this.maxEntriesPerOwner,
      idleTtlMs: this.idleTtlMs,
      maxAgeMs: this.maxAgeMs,
      maxTurnsPerConversation: this.maxTurnsPerConversation,
      leased,
      retirements: { ...this.#retirements },
      ...this.#statsSnapshot(),
      ...(byAccount
        ? {
            accounts: [...byAccount.values()].sort(
              (a, b) => b.entries - a.entries || a.accountId.localeCompare(b.accountId),
            ),
          }
        : {}),
    };
  }
}

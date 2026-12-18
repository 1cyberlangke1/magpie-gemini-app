import crypto from "node:crypto";
import { MAX_CONTINUATION_BYTES, MAX_CONVERSATION_ID_LENGTH } from "./native-response-limits.ts";
import { parseBoundedJson, compileToolPolicy, isCompiledToolPolicy, getCompiledSerializedTools, formatCallerToolResult, buildToolInstruction } from "../tool-protocol.ts";
import { NATIVE_MODELS, PROMPT_MAX_BYTES, CANONICAL_BUILT, canonicalModel, buildToolTailReminder } from "../openai-contract.ts";
import { RESPONSE_TOOL_IDENTITIES } from "../responses-tool-namespaces.ts";
import { formatAttachmentMarker } from "../image-input.ts";
import type { ContinuationStore, PersistedContinuationEntry, PersistedContinuationState } from "./continuation-store.ts";

export const DEFAULT_MAX_CONTINUATION_ENTRIES = 512;
export const DEFAULT_MAX_CONTINUATION_PER_OWNER = 256;
// Empirical probes show temporaryChat continuation handles remain resumable for 17h+;
// default to pure LRU eviction (no wall-clock expiry) while keeping explicit TTL options supported.
export const DEFAULT_CONTINUATION_IDLE_TTL_MS = Number.POSITIVE_INFINITY;
export const DEFAULT_CONTINUATION_MAX_AGE_MS = Number.POSITIVE_INFINITY;
export const DEFAULT_MAX_TURNS_PER_CONVERSATION = 512;
export const PREFIX_CACHE_BYPASS_REASONS = Object.freeze([
  "invalid_request",
  "native_search",
  "native_youtube",
  "response_format",
  "unsupported_model",
  "media",
  "tool_id_collision",
  "trailing_assistant",
] as const);
export type PrefixCacheBypassReason = (typeof PREFIX_CACHE_BYPASS_REASONS)[number];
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
  [RESPONSE_TOOL_IDENTITIES]?: Map<string, unknown> | undefined;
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
    if (isMediaContentPart(partRaw)) {
      parts.push({ type: "media", mediaType: contentPartType(partRaw), digest: digestValue(partRaw) });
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

function normalizeMessageForPrefixKey(message: ContinuationMessageView): NormalizedMessage {
  const role = message.role;
  const content = normalizeContentForPrefixKey(message.content);
  if (role === "tool") {
    return { role, tool_call_id: normalizeToolCallIdForPrefixKey(message.tool_call_id), content };
  }
  if (role === "assistant") {
    const calls = (message.tool_calls ?? []).map((call) => ({
      id: normalizeToolCallIdForPrefixKey(call.id),
      name: call.function?.name,
      arguments: canonicalJsonValue(parseBoundedJson(call.function?.arguments)),
    }));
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
  if (resolvedModel === "gemini-auto" || !NATIVE_MODEL_IDS.includes(resolvedModel)) return makeIneligible("unsupported_model");
  if (!Array.isArray(body.messages) || body.messages.length === 0) return makeIneligible("invalid_request");
  const built = body[CANONICAL_BUILT] ?? null;
  const builtImages = built?.images ?? [];
  const mediaCounts = body.messages.map((msg) => countMediaParts(msg.content));
  const totalMediaParts = mediaCounts.reduce((sum, count) => sum + count, 0);
  if (builtImages.length !== totalMediaParts) return makeIneligible("media");
  const seenNormalizedCallIds = new Map<string, string>();
  for (const msg of body.messages) {
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        const rawId = call.id;
        if (typeof rawId !== "string") continue;
        const normId = normalizeToolCallIdForPrefixKey(rawId);
        const prior = seenNormalizedCallIds.get(normId);
        if (prior !== undefined && prior !== rawId) return makeIneligible("tool_id_collision");
        seenNormalizedCallIds.set(normId, rawId);
      }
    }
  }

  let lastAssistantIdx = -1;
  for (let i = body.messages.length - 1; i >= 0; i--) {
    if (body.messages[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx === body.messages.length - 1) return makeIneligible("trailing_assistant");

  const candidatePolicy = compiledPolicy ?? built?.policy;
  const policy = isCompiledToolPolicy(candidatePolicy)
    ? candidatePolicy
    : compileToolPolicy(body.tools ?? [], body.tool_choice ?? "auto");
  const serializedTools = getCompiledSerializedTools(policy) ?? "[]";
  const identities = body[RESPONSE_TOOL_IDENTITIES];
  const policyHash = crypto.createHash("sha256").update(JSON.stringify({
    model: resolvedModel,
    thinkingLevel: body.thinking_level ?? null,
    parallelToolCalls: body.parallel_tool_calls ?? true,
    tools: serializedTools,
    toolChoice: policy.choice,
    namespaces: identities?.size ? [...identities.entries()] : null,
  })).digest("hex");

  const fullPromptChars = built?.messages?.[0]?.content?.length ?? 0;

  let deltaImageOffset = 0;
  if (lastAssistantIdx >= 0) {
    for (let i = 0; i <= lastAssistantIdx; i++) {
      deltaImageOffset += mediaCounts[i] ?? 0;
    }
  }
  const deltaImageCount = Math.max(0, totalMediaParts - deltaImageOffset);

  const runningHash = createContinuationPrefixHash(policyHash);
  const prefixEnd = lastAssistantIdx >= 0 ? lastAssistantIdx + 1 : 0;
  for (let i = 0; i < prefixEnd; i++) {
    appendNormalizedMessageToHash(runningHash, normalizeMessageForPrefixKey(body.messages[i] as ContinuationMessageView));
  }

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

  for (let i = prefixEnd; i < body.messages.length; i++) {
    appendNormalizedMessageToHash(runningHash, normalizeMessageForPrefixKey(body.messages[i] as ContinuationMessageView));
  }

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
    deltaPromptChars: deltaPrompt ? deltaPrompt.length : 0,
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
  ownerEpoch: number;
  accountEpoch: number | null;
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

export interface ContinuationCacheOptions {
  maxEntries?: number | undefined;
  maxEntriesPerOwner?: number | undefined;
  idleTtlMs?: number | undefined;
  maxAgeMs?: number | undefined;
  maxTurnsPerConversation?: number | undefined;
  now?: (() => number) | undefined;
  store?: ContinuationStore | null | undefined;
}

export interface ContinuationSnapshot {
  enabled: boolean;
  entries: number;
  maxEntries: number;
  leased: number;
  hits: number;
  misses: number;
  seeds: number;
  fallbacks: number;
  bypasses: number;
  evictions: number;
  savedWireBytes: number;
}

export interface ContinuationEntryView {
  key: string;
  owner: string;
  partition: string;
  accountId: string;
  accountLabel?: string | undefined;
  convId: string;
  createdAt: number;
  lastUsedAt: number;
  turns: number;
  leased: boolean;
  contBytesLength: number;
}

interface ContinuationEntry {
  key: string;
  owner: string;
  partition: string;
  accountId: string;
  accountLabel?: string | undefined;
  convId: string;
  contBytes: Buffer;
  contBytesBase64: string;
  createdAt: number;
  lastUsedAt: number;
  turns: number;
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
  #ownerCounts = new Map<string, number>();
  #epoch = 0;
  #ownerEpochs = new Map<string, number>();
  #accountEpochs = new Map<string, number>();
  #hits = 0;
  #misses = 0;
  #seeds = 0;
  #fallbacks = 0;
  #bypasses = 0;
  #evictions = 0;
  #savedWireBytes = 0;
  #leasedCount = 0;
  #listeners = new Set<() => void>();

  constructor({
    maxEntries = DEFAULT_MAX_CONTINUATION_ENTRIES,
    maxEntriesPerOwner = DEFAULT_MAX_CONTINUATION_PER_OWNER,
    idleTtlMs = DEFAULT_CONTINUATION_IDLE_TTL_MS,
    maxAgeMs = DEFAULT_CONTINUATION_MAX_AGE_MS,
    maxTurnsPerConversation = DEFAULT_MAX_TURNS_PER_CONVERSATION,
    now = Date.now,
    store = null,
  }: ContinuationCacheOptions = {}) {
    this.maxEntries = maxEntries;
    this.maxEntriesPerOwner = maxEntriesPerOwner;
    this.idleTtlMs = idleTtlMs;
    this.maxAgeMs = maxAgeMs;
    this.maxTurnsPerConversation = maxTurnsPerConversation;
    this.now = now;
    this.#store = store ?? null;
    if (this.#store) {
      this.#hydrateFromStore();
    }
  }

  get epoch(): number {
    return this.#epoch;
  }

  captureGuard(owner: string, accountId: string | null = null): ContinuationGuard {
    return {
      epoch: this.#epoch,
      ownerEpoch: owner ? (this.#ownerEpochs.get(owner) ?? 0) : 0,
      accountEpoch: accountId ? (this.#accountEpochs.get(accountId) ?? 0) : null,
    };
  }

  #guardValid(guard: ContinuationGuard | null | undefined, owner: string, accountId: string | null): boolean {
    if (!guard || guard.epoch !== this.#epoch) return false;
    if (owner && guard.ownerEpoch !== (this.#ownerEpochs.get(owner) ?? 0)) return false;
    if (accountId && guard.accountEpoch !== null && guard.accountEpoch !== (this.#accountEpochs.get(accountId) ?? 0)) return false;
    return true;
  }

  #hmac(owner: string, partition: string | null | undefined, prefixHash: string): string {
    if (this.#store) {
      return crypto
        .createHash("sha256")
        .update("v2\0")
        .update(owner)
        .update("\0")
        .update(partition ?? "")
        .update("\0")
        .update(prefixHash)
        .digest("hex");
    }
    this.#secret ??= crypto.randomBytes(32);
    return crypto
      .createHmac("sha256", this.#secret)
      .update(owner)
      .update("\0")
      .update(partition ?? "")
      .update("\0")
      .update(prefixHash)
      .digest("hex");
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
        ...(typeof e.accountLabel === "string" && e.accountLabel.trim() ? { accountLabel: e.accountLabel.trim() } : {}),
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
      while ((this.#ownerCounts.get(entry.owner) ?? 0) >= this.maxEntriesPerOwner) {
        if (!this.#evictOldest(entry.owner, false)) break;
      }
      if ((this.#ownerCounts.get(entry.owner) ?? 0) >= this.maxEntriesPerOwner) continue;
      while (this.#byKey.size >= this.maxEntries) {
        if (!this.#evictOldest(null, false)) break;
      }
      if (this.#byKey.size >= this.maxEntries) continue;
      this.#byKey.set(entry.key, entry);
      this.#byConvId.set(entry.convId, entry);
      this.#ownerCounts.set(entry.owner, (this.#ownerCounts.get(entry.owner) ?? 0) + 1);
    }
  }

  #exportPersistedEntries(): PersistedContinuationEntry[] {
    const now = this.now();
    const entries: PersistedContinuationEntry[] = [];
    for (const entry of this.#byKey.values()) {
      if (!entry.alive || this.#isExpired(entry, now)) continue;
      entries.push({
        key: entry.key,
        owner: entry.owner,
        partition: entry.partition,
        accountId: entry.accountId,
        ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {}),
        convId: entry.convId,
        contBytes: entry.contBytesBase64,
        createdAt: entry.createdAt,
        lastUsedAt: entry.lastUsedAt,
        turns: entry.turns,
      });
    }
    return entries;
  }

  #exportPersistedState(): PersistedContinuationState {
    return {
      entries: this.#exportPersistedEntries(),
      stats: {
        hits: this.#hits,
        misses: this.#misses,
        seeds: this.#seeds,
        fallbacks: this.#fallbacks,
        bypasses: this.#bypasses,
        evictions: this.#evictions,
        savedWireBytes: this.#savedWireBytes,
      },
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
      out.push({
        key: entry.key,
        owner: entry.owner,
        partition: entry.partition,
        accountId: entry.accountId,
        ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {}),
        convId: entry.convId,
        createdAt: entry.createdAt,
        lastUsedAt: entry.lastUsedAt,
        turns: entry.turns,
        leased: entry.leased,
        contBytesLength: entry.contBytes.length,
      });
    }
    out.reverse();
    return out;
  }

  #isExpired(entry: ContinuationEntry, now: number = this.now()): boolean {
    return (
      now - entry.lastUsedAt > this.idleTtlMs ||
      now - entry.createdAt > this.maxAgeMs ||
      entry.turns >= this.maxTurnsPerConversation
    );
  }

  #deleteEntry(entry: ContinuationEntry, countEviction = false): void {
    const existed = this.#byKey.get(entry.key) === entry;
    if (existed) this.#byKey.delete(entry.key);
    if (this.#byConvId.get(entry.convId) === entry) this.#byConvId.delete(entry.convId);
    if (existed) {
      if (entry.leased) {
        entry.leased = false;
        this.#leasedCount = Math.max(0, this.#leasedCount - 1);
      }
      const nextCount = (this.#ownerCounts.get(entry.owner) ?? 1) - 1;
      if (nextCount <= 0) this.#ownerCounts.delete(entry.owner);
      else this.#ownerCounts.set(entry.owner, nextCount);
      if (countEviction) this.#evictions++;
    }
    entry.alive = false;
  }

  #purgeExpired(now: number = this.now()): void {
    if (this.idleTtlMs === Number.POSITIVE_INFINITY && this.maxAgeMs === Number.POSITIVE_INFINITY) return;
    for (const entry of this.#byKey.values()) {
      if (!entry.leased && this.#isExpired(entry, now)) {
        this.#deleteEntry(entry, true);
      }
    }
  }

  #evictOldest(owner: string | null = null, countEviction = true): boolean {
    for (const entry of this.#byKey.values()) {
      if (entry.leased) continue;
      if (owner !== null && entry.owner !== owner) continue;
      this.#deleteEntry(entry, countEviction);
      return true;
    }
    return false;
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
    if (!owner || !prefixHash) {
      this.#misses++;
      return null;
    }
    const now = this.now();
    this.#purgeExpired(now);
    const key = this.#hmac(owner, partition, prefixHash);
    const entry = this.#byKey.get(key);
    if (!entry) {
      this.#misses++;
      return null;
    }
    if (entry.leased) {
      // Concurrent fork on the same prefix: miss immediately, zero lock wait.
      this.#misses++;
      return null;
    }
    if (this.#isExpired(entry, now)) {
      this.#deleteEntry(entry, true);
      this.#misses++;
      return null;
    }
    if (availableAccountIds && !availableAccountIds.has(entry.accountId)) {
      // Bound account is busy/disabled/excluded -> failover via Full Replay without blocking.
      this.#misses++;
      return null;
    }

    entry.leased = true;
    this.#leasedCount++;
    entry.generation++;
    const generation = entry.generation;
    const leaseGuard = this.captureGuard(owner, entry.accountId);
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
          !this.#guardValid(leaseGuard, owner, entry.accountId) ||
          !nextPrefixHash ||
          !validHandle(nextConvId, nextContBytes) ||
          nextConvId !== entry.convId
        ) {
          if (entry.alive && entry.generation === generation) {
            this.#deleteEntry(entry, false);
            this.#schedulePersist();
          }
          return false;
        }
        const commitNow = this.now();
        const nextTurns = entry.turns + 1;
        // Check expiry BEFORE removing old key from #byKey so #deleteEntry
        // accurately decrements #ownerCounts without leaking owner quota.
        if (commitNow - entry.createdAt > this.maxAgeMs || nextTurns >= this.maxTurnsPerConversation) {
          this.#deleteEntry(entry, true);
          if (Number.isFinite(savedWireBytes) && savedWireBytes > 0) {
            this.#savedWireBytes += Math.floor(savedWireBytes);
          }
          this.#schedulePersist();
          return false;
        }
        const nextKey = this.#hmac(owner, partition, nextPrefixHash);
        const collision = this.#byKey.get(nextKey);
        if (collision && collision !== entry) {
          this.#deleteEntry(collision, true);
        }
        this.#byKey.delete(entry.key);
        entry.key = nextKey;
        const nextContBuf = Buffer.from(nextContBytes as Buffer);
        entry.contBytes = nextContBuf;
        entry.contBytesBase64 = nextContBuf.toString("base64");
        entry.turns = nextTurns;
        entry.lastUsedAt = commitNow;
        if (entry.leased) {
          entry.leased = false;
          this.#leasedCount = Math.max(0, this.#leasedCount - 1);
        }
        if (typeof accountLabel === "string" && accountLabel.trim()) {
          entry.accountLabel = accountLabel.trim();
        }
        this.#byKey.set(nextKey, entry);
        if (Number.isFinite(savedWireBytes) && savedWireBytes > 0) {
          this.#savedWireBytes += Math.floor(savedWireBytes);
        }
        this.#schedulePersist();
        return true;
      },
      invalidate: () => {
        if (finished) return;
        finished = true;
        if (entry.alive && entry.generation === generation) {
          this.#deleteEntry(entry, false);
          this.#schedulePersist();
        }
      },
      releaseWithoutCommit: () => {
        if (finished) return;
        finished = true;
        if (entry.alive && entry.generation === generation) {
          if (entry.leased) {
            entry.leased = false;
            this.#leasedCount = Math.max(0, this.#leasedCount - 1);
          }
          this.#notify();
        }
      },
    };
  }

  commitSeed({ owner, partition, accountId, accountLabel, nextPrefixHash, contBytes, convId, enabledEpoch = null, guard = null }: { owner: string; partition?: string | null | undefined; accountId: string; accountLabel?: string | null | undefined; nextPrefixHash: string; contBytes: Buffer; convId: string; enabledEpoch?: number | null | undefined; guard?: ContinuationGuard | null | undefined }): boolean {
    if (guard) {
      if (!this.#guardValid(guard, owner, accountId)) return false;
    } else if (enabledEpoch !== this.#epoch) {
      return false;
    }
    if (!owner || !accountId || !nextPrefixHash || !validHandle(convId, contBytes)) return false;
    const now = this.now();
    this.#purgeExpired(now);

    const existingConv = this.#byConvId.get(convId);
    const key = this.#hmac(owner, partition, nextPrefixHash);
    const existingKey = this.#byKey.get(key);
    if (existingConv?.leased || existingKey?.leased) return false;
    if (this.maxEntriesPerOwner <= 0 || this.maxEntries <= 0) return false;

    const replaced = new Set<ContinuationEntry>();
    if (existingConv) replaced.add(existingConv);
    if (existingKey) replaced.add(existingKey);

    let replacedOwnerCount = 0;
    for (const entry of replaced) {
      if (entry.owner === owner) replacedOwnerCount++;
    }

    const ownerCountAfterReplace = (this.#ownerCounts.get(owner) ?? 0) - replacedOwnerCount;
    const ownerEvictNeeded = Math.max(0, ownerCountAfterReplace - (this.maxEntriesPerOwner - 1));
    const toEvict = new Set<ContinuationEntry>();
    if (ownerEvictNeeded > 0) {
      for (const candidate of this.#byKey.values()) {
        if (candidate.leased || replaced.has(candidate) || candidate.owner !== owner) continue;
        toEvict.add(candidate);
        if (toEvict.size >= ownerEvictNeeded) break;
      }
      if (toEvict.size < ownerEvictNeeded) return false;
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
      if (toEvict.size < targetEvictCount) return false;
    }

    for (const entry of replaced) {
      this.#deleteEntry(entry, false);
    }
    for (const entry of toEvict) {
      this.#deleteEntry(entry, true);
    }

    const normalizedLabel = typeof accountLabel === "string" && accountLabel.trim() ? accountLabel.trim() : undefined;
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
    this.#byKey.set(key, entry);
    this.#byConvId.set(convId, entry);
    this.#ownerCounts.set(owner, (this.#ownerCounts.get(owner) ?? 0) + 1);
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

  evictByAccount(accountId: string): number {
    if (!accountId) return 0;
    this.#accountEpochs.set(accountId, (this.#accountEpochs.get(accountId) ?? 0) + 1);
    let removed = 0;
    for (const entry of this.#byKey.values()) {
      if (entry.accountId === accountId) {
        this.#deleteEntry(entry, true);
        removed++;
      }
    }
    if (removed > 0) this.#schedulePersist();
    return removed;
  }

  evictByOwner(owner: string): number {
    if (!owner) return 0;
    this.#ownerEpochs.set(owner, (this.#ownerEpochs.get(owner) ?? 0) + 1);
    let removed = 0;
    for (const entry of this.#byKey.values()) {
      if (entry.owner === owner) {
        this.#deleteEntry(entry, true);
        removed++;
      }
    }
    if (removed > 0) this.#schedulePersist();
    return removed;
  }

  clear({ persist = true }: { persist?: boolean } = {}): void {
    this.#epoch++;
    for (const entry of this.#byKey.values()) {
      entry.alive = false;
      entry.leased = false;
    }
    this.#leasedCount = 0;
    this.#byKey.clear();
    this.#byConvId.clear();
    this.#ownerCounts.clear();
    if (persist) this.#schedulePersist();
    else this.#notify();
  }

  async flushPersistence(): Promise<void> {
    await this.#store?.flush();
  }

  dispose(): void {
    this.#store?.dispose();
  }

  snapshot({ enabled = false }: { enabled?: boolean | undefined } = {}): ContinuationSnapshot {
    return {
      enabled,
      entries: this.#byKey.size,
      maxEntries: this.maxEntries,
      leased: this.#leasedCount,
      hits: this.#hits,
      misses: this.#misses,
      seeds: this.#seeds,
      fallbacks: this.#fallbacks,
      bypasses: this.#bypasses,
      evictions: this.#evictions,
      savedWireBytes: this.#savedWireBytes,
    };
  }
}

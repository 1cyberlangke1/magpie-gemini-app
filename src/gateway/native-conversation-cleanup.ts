// Bounded best-effort listing and deletion of Robin conversations.
import { decodeSafeUint, lengthDelimited as m, parse, varintField } from "../../native-wire/protobuf.ts";
import { buildRequestMetadata, NATIVE_VERSION } from "../../native-wire/robin-current.ts";
import { connectHttp2 } from "./outbound-proxy.ts";
import { hasControlChars } from '../text-guards.ts';
import { isValidUnaryAccessToken, isValidUnaryTimeoutMs, ROBIN_ORIGIN, sendUnaryGrpcRaw } from './unary-grpc-transport.ts';

export const DELETE_CONVERSATION_RPC =
  "/assistant.mobile.robin.RobinService/DeleteConversation";
export const LIST_CONVERSATIONS_RPC =
  "/assistant.mobile.robin.RobinService/ListConversations";
export const TRANSIENT_CLEANUP_FAILURE_CODES: ReadonlySet<string> = Object.freeze(new Set([
  "CLEANUP_TIMEOUT",
  "CLEANUP_CONNECTION_FAILED",
  "CLEANUP_STREAM_FAILED",
  "CLEANUP_CLOSED_EARLY",
]));

const MAX_CLEANUP_RESPONSE_BYTES = 64 * 1024;
const MAX_LIST_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TITLE_CHARS = 512;
const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

/** 输入：任意值；输出：是否为合法会话 ID；行为：仅认无空白/控制符的短字符串。 */
export function isValidConversationId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 256 &&
    !hasControlChars(value) &&
    !/\s/.test(value)
  );
}

function sanitizeConversationTitle(raw: string): string | null {
  let cleaned = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) {
      cleaned += " ";
    } else {
      cleaned += raw[i] ?? "";
    }
  }
  const normalized = cleaned.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  return normalized.length > MAX_TITLE_CHARS ? normalized.slice(0, MAX_TITLE_CHARS) : normalized;
}

function isAuthRejectedStatus(httpStatus: number | null, grpcStatus: number | null): boolean {
  return httpStatus === 401 || httpStatus === 403 || grpcStatus === 7 || grpcStatus === 16;
}

function isTermsRequiredStatus(
  httpStatus: number | null,
  grpcStatus: number | null,
  grpcMessage: string | null,
): boolean {
  return (
    httpStatus === 200 &&
    grpcStatus === 9 &&
    typeof grpcMessage === "string" &&
    /terms of service/i.test(grpcMessage)
  );
}

function mapRawFailureCode(failure: string): string {
  switch (failure) {
    case 'CANCELLED': return "CLEANUP_ABORTED";
    case 'TIMEOUT': return "CLEANUP_TIMEOUT";
    case 'CONNECTION_FAILED': return "CLEANUP_CONNECTION_FAILED";
    case 'RESPONSE_TOO_LARGE': return "CLEANUP_RESPONSE_TOO_LARGE";
    case 'INVALID_FRAME':
    case 'MULTIPLE_FRAMES': return "CLEANUP_MALFORMED_RESPONSE";
    case 'STREAM_RESET': return "CLEANUP_STREAM_RESET";
    case 'STREAM_FAILED':
    case 'STREAM_ABORTED': return "CLEANUP_STREAM_FAILED";
    default: return "CLEANUP_CLOSED_EARLY";
  }
}

/** 输入：令牌/会话 ID/选项；输出：清理结果；行为：尽力删除，失败不抛错。 */
export type DeleteNativeConversationResult = { ok: true } | { ok: false; code: string };
export interface DeleteNativeConversationOptions {
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
  signal?: AbortSignal | null | undefined;
}
export async function deleteNativeConversation(
  accessToken: unknown,
  conversationId: unknown,
  { timeoutMs = 5000, connect = connectHttp2, signal }: DeleteNativeConversationOptions = {},
): Promise<DeleteNativeConversationResult> {
  if (!isValidUnaryAccessToken(accessToken)) {
    return { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" };
  }
  if (!isValidConversationId(conversationId)) {
    return { ok: false, code: "CLEANUP_INVALID_CONVERSATION_ID" };
  }
  if (!isValidUnaryTimeoutMs(timeoutMs)) {
    return { ok: false, code: "CLEANUP_INVALID_TIMEOUT" };
  }
  if (signal?.aborted) {
    return { ok: false, code: "CLEANUP_ABORTED" };
  }

  const outcome = await sendUnaryGrpcRaw({
    origin: ROBIN_ORIGIN,
    rpcPath: DELETE_CONVERSATION_RPC,
    accessToken,
    payload: m(1, Buffer.from(conversationId, "utf8")),
    timeoutMs,
    maxRawBytes: MAX_CLEANUP_RESPONSE_BYTES,
    signal,
    connect,
  });

  if (outcome.failure) {
    return { ok: false, code: mapRawFailureCode(outcome.failure) };
  }
  if (!outcome.invalidStatus && outcome.httpStatus === 200 && outcome.grpcStatus === 0) {
    return { ok: true };
  }
  if (isAuthRejectedStatus(outcome.httpStatus, outcome.grpcStatus)) {
    return { ok: false, code: "CLEANUP_AUTH_REJECTED" };
  }
  if (isTermsRequiredStatus(outcome.httpStatus, outcome.grpcStatus, outcome.grpcMessage)) {
    return { ok: false, code: "CLEANUP_TOS_REQUIRED" };
  }
  return { ok: false, code: "CLEANUP_REJECTED" };
}

export interface NativeConversationItem {
  conversationId: string;
  title: string | null;
  updatedAtMs: number | null;
}

export interface ListNativeConversationsPageOptions {
  pageSize?: number | undefined;
  pageToken?: string | Buffer | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
  signal?: AbortSignal | null | undefined;
}

export interface ListNativeConversationsPageResult {
  ok: boolean;
  code?: string | undefined;
  conversations: NativeConversationItem[];
  nextPageToken: Buffer | null;
}

function normalizePageToken(pageToken: unknown): { ok: boolean; buffer: Buffer | null } {
  if (pageToken === null || pageToken === undefined || pageToken === "") {
    return { ok: true, buffer: null };
  }
  if (Buffer.isBuffer(pageToken)) {
    if (pageToken.length > 65536) return { ok: false, buffer: null };
    return { ok: true, buffer: pageToken.length > 0 ? pageToken : null };
  }
  if (typeof pageToken === "string") {
    if (pageToken.length > 65536) return { ok: false, buffer: null };
    const decoded = Buffer.from(pageToken, "base64");
    return { ok: true, buffer: decoded.length > 0 ? decoded : null };
  }
  return { ok: false, buffer: null };
}

function parseListConversationsFrame(frameBytes: Buffer): {
  conversations: NativeConversationItem[];
  nextPageToken: Buffer | null;
} {
  const fields = parse(frameBytes);
  const conversations: NativeConversationItem[] = [];
  let nextPageToken: Buffer | null = null;

  for (const field of fields) {
    if (field.number === 1 && field.wire === 2) {
      const itemFields = parse(field.payload);
      let conversationId: string | null = null;
      let title: string | null = null;
      let updatedAtMs: number | null = null;
      for (const itemField of itemFields) {
        if (itemField.number === 1 && itemField.wire === 2) {
          const decoded = utf8Fatal.decode(itemField.payload);
          if (isValidConversationId(decoded)) conversationId = decoded;
        } else if (itemField.number === 2 && itemField.wire === 2) {
          try {
            const decodedTitle = utf8Fatal.decode(itemField.payload);
            const clean = sanitizeConversationTitle(decodedTitle);
            if (clean) title = clean;
          } catch {
            // Ignore malformed non-UTF8 title bytes and keep listing the conversation.
          }
        } else if (itemField.number === 6 && itemField.wire === 2) {
          const tsFields = parse(itemField.payload);
          for (const tsField of tsFields) {
            if (tsField.number === 1 && tsField.wire === 0) {
              const seconds = decodeSafeUint(tsField.payload);
              if (seconds !== null) {
                const ms = seconds * 1000;
                if (Number.isSafeInteger(ms)) updatedAtMs = ms;
              }
            }
          }
        }
      }
      if (conversationId) {
        conversations.push({ conversationId, title, updatedAtMs });
      }
    } else if (field.number === 2 && field.wire === 2) {
      nextPageToken = field.payload.length > 0 ? Buffer.from(field.payload) : null;
    }
  }

  return { conversations, nextPageToken };
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function listNativeConversationsPage(
  accessToken: unknown,
  {
    pageSize = 100,
    pageToken = null,
    timeoutMs = 10000,
    connect = connectHttp2,
    signal,
  }: ListNativeConversationsPageOptions = {},
): Promise<ListNativeConversationsPageResult> {
  const fail = (code: string): ListNativeConversationsPageResult => ({
    ok: false,
    code,
    conversations: [],
    nextPageToken: null,
  });
  if (!isValidUnaryAccessToken(accessToken)) return fail("CLEANUP_INVALID_CREDENTIAL");
  if (!isValidUnaryTimeoutMs(timeoutMs)) return fail("CLEANUP_INVALID_TIMEOUT");
  const tokenNorm = normalizePageToken(pageToken);
  if (!tokenNorm.ok) return fail("CLEANUP_INVALID_PAGE_TOKEN");
  if (signal?.aborted) return fail("CLEANUP_ABORTED");

  const clampedPageSize = Number.isFinite(pageSize)
    ? Math.max(1, Math.min(100, Math.trunc(pageSize)))
    : 100;
  const reqParts: Buffer[] = [varintField(1, clampedPageSize)];
  if (tokenNorm.buffer) reqParts.push(m(2, tokenNorm.buffer));
  // Field 4 carries RequestMetadata (clientType=21, uiSource=1) so Robin checks
  // mobile/native ToS status instead of rejecting accounts without web ToS (grpc 9).
  reqParts.push(m(4, buildRequestMetadata({ clientType: 21, clientVersion: NATIVE_VERSION, uiSource: 1, languageCode: "en", interfaceLanguageCode: "en" })));
  const payload = Buffer.concat(reqParts);

  const outcome = await sendUnaryGrpcRaw({
    origin: ROBIN_ORIGIN,
    rpcPath: LIST_CONVERSATIONS_RPC,
    accessToken,
    payload,
    timeoutMs,
    maxMessageBytes: MAX_LIST_RESPONSE_BYTES,
    maxRawBytes: MAX_LIST_RESPONSE_BYTES,
    signal,
    connect,
  });

  if (outcome.failure) {
    return fail(mapRawFailureCode(outcome.failure));
  }
  if (outcome.invalidStatus || outcome.httpStatus !== 200 || outcome.grpcStatus !== 0) {
    if (isAuthRejectedStatus(outcome.httpStatus, outcome.grpcStatus)) {
      return fail("CLEANUP_AUTH_REJECTED");
    }
    if (isTermsRequiredStatus(outcome.httpStatus, outcome.grpcStatus, outcome.grpcMessage)) {
      return fail("CLEANUP_TOS_REQUIRED");
    }
    return fail("CLEANUP_REJECTED");
  }
  if (!outcome.frame) {
    return { ok: true, conversations: [], nextPageToken: null };
  }
  try {
    const parsed = parseListConversationsFrame(outcome.frame);
    return { ok: true, conversations: parsed.conversations, nextPageToken: parsed.nextPageToken };
  } catch {
    return fail("CLEANUP_MALFORMED_RESPONSE");
  }
}

export interface ListAllNativeConversationsOptions {
  pageSize?: number | undefined;
  maxPages?: number | undefined;
  maxConversations?: number | undefined;
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
}

export interface ListAllNativeConversationsResult {
  ok: boolean;
  code?: string | undefined;
  conversations: NativeConversationItem[];
  pages: number;
  truncated: boolean;
}

export async function listAllNativeConversations(
  accessToken: unknown,
  {
    pageSize = 100,
    maxPages = 50,
    maxConversations = 5000,
    signal,
    timeoutMs = 10000,
    connect = connectHttp2,
  }: ListAllNativeConversationsOptions = {},
): Promise<ListAllNativeConversationsResult> {
  const safeMaxPages = Number.isFinite(maxPages) && maxPages >= 1 ? Math.trunc(maxPages) : 50;
  const safeMaxConversations = Number.isFinite(maxConversations) && maxConversations >= 1 ? Math.trunc(maxConversations) : 5000;
  const conversations: NativeConversationItem[] = [];
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  let pageToken: Buffer | null = null;
  let pages = 0;
  let truncated = false;

  while (pages < safeMaxPages && conversations.length < safeMaxConversations) {
    if (signal?.aborted) {
      return { ok: false, code: "CLEANUP_ABORTED", conversations, pages, truncated };
    }
    const page = await listNativeConversationsPage(accessToken, {
      pageSize,
      pageToken,
      timeoutMs,
      connect,
      signal,
    });
    if (!page.ok) {
      return { ok: false, code: page.code ?? "CLEANUP_FAILED", conversations, pages, truncated };
    }
    pages += 1;
    for (const item of page.conversations) {
      if (seenIds.has(item.conversationId)) continue;
      seenIds.add(item.conversationId);
      conversations.push(item);
      if (conversations.length >= safeMaxConversations) {
        truncated = true;
        break;
      }
    }
    if (truncated || !page.nextPageToken || page.nextPageToken.length === 0) {
      break;
    }
    const tokenKey = page.nextPageToken.toString("base64");
    if (seenTokens.has(tokenKey)) {
      truncated = true;
      break;
    }
    seenTokens.add(tokenKey);
    pageToken = page.nextPageToken;
  }

  if (!truncated && pageToken && pages >= safeMaxPages) {
    truncated = true;
  }

  return { ok: true, conversations, pages, truncated };
}

export interface ClearAllNativeConversationsOptions {
  getAccessToken: (forceRefresh?: boolean) => Promise<string | null | undefined>;
  onTermsRequired?: ((accessToken: string) => Promise<boolean>) | undefined;
  excludeIds?: Iterable<string> | null | undefined;
  concurrency?: number | undefined;
  delayMs?: number | undefined;
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
}

export interface ClearAllNativeConversationsResult {
  ok: boolean;
  code?: string | undefined;
  discovered: number;
  skippedActive: number;
  attempted: number;
  deleted: number;
  failed: number;
  remaining: number;
  verified: boolean;
  truncated: boolean;
}

export async function clearAllNativeConversations({
  getAccessToken,
  onTermsRequired,
  excludeIds = null,
  concurrency = 4,
  delayMs = 80,
  signal,
  timeoutMs = 10000,
  connect = connectHttp2,
}: ClearAllNativeConversationsOptions): Promise<ClearAllNativeConversationsResult> {
  const excluded = new Set<string>();
  if (excludeIds) {
    for (const id of excludeIds) {
      if (typeof id === "string" && id) excluded.add(id);
    }
  }
  const safeConcurrency = Number.isFinite(concurrency) && concurrency >= 1
    ? Math.min(8, Math.trunc(concurrency))
    : 4;
  const safeDelayMs = Number.isFinite(delayMs) && delayMs >= 0
    ? Math.min(5000, Math.trunc(delayMs))
    : 80;

  const emptyFail = (code: string): ClearAllNativeConversationsResult => ({
    ok: false,
    code,
    discovered: 0,
    skippedActive: 0,
    attempted: 0,
    deleted: 0,
    failed: 0,
    remaining: 0,
    verified: false,
    truncated: false,
  });

  const fetchToken = async (forceRefresh = false): Promise<string | null> => {
    try {
      const token = await getAccessToken(forceRefresh);
      return isValidUnaryAccessToken(token) ? token : null;
    } catch {
      return null;
    }
  };

  let termsAttempted = false;
  let termsAccepting: Promise<boolean> | null = null;
  const acceptTermsOnce = async (activeToken: string): Promise<boolean> => {
    if (!onTermsRequired) return false;
    if (termsAccepting) return termsAccepting;
    if (termsAttempted) return false;
    termsAttempted = true;
    termsAccepting = Promise.resolve()
      .then(() => onTermsRequired(activeToken))
      .catch(() => false)
      .finally(() => {
        termsAccepting = null;
      });
    return termsAccepting;
  };

  let token = await fetchToken(false);
  if (!token) return emptyFail("CLEANUP_INVALID_CREDENTIAL");

  let listed = await listAllNativeConversations(token, { timeoutMs, connect, signal });
  if (!listed.ok && listed.code === "CLEANUP_AUTH_REJECTED") {
    const refreshed = await fetchToken(true);
    if (refreshed) {
      token = refreshed;
      listed = await listAllNativeConversations(token, { timeoutMs, connect, signal });
    }
  }
  if (!listed.ok && listed.code === "CLEANUP_TOS_REQUIRED") {
    if (await acceptTermsOnce(token)) {
      listed = await listAllNativeConversations(token, { timeoutMs, connect, signal });
    }
  }
  if (!listed.ok && listed.code && TRANSIENT_CLEANUP_FAILURE_CODES.has(listed.code) && !signal?.aborted) {
    await sleepWithAbort(Math.max(100, safeDelayMs), signal);
    if (!signal?.aborted) {
      listed = await listAllNativeConversations(token, { timeoutMs, connect, signal });
    }
  }
  if (!listed.ok) return emptyFail(listed.code ?? "CLEANUP_FAILED");

  const discovered = listed.conversations.length;
  const targets: string[] = [];
  let skippedActive = 0;
  for (const item of listed.conversations) {
    if (excluded.has(item.conversationId)) {
      skippedActive += 1;
    } else {
      targets.push(item.conversationId);
    }
  }

  let cursor = 0;
  let attempted = 0;
  let deleted = 0;
  let failed = 0;
  let authRefreshing: Promise<string | null> | null = null;
  const refreshSharedToken = async (): Promise<string | null> => {
    if (!authRefreshing) {
      authRefreshing = fetchToken(true).finally(() => {
        authRefreshing = null;
      });
    }
    const next = await authRefreshing;
    if (next) token = next;
    return next;
  };

  const worker = async (): Promise<void> => {
    while (cursor < targets.length) {
      if (signal?.aborted) return;
      const idx = cursor;
      cursor += 1;
      if (idx >= targets.length) return;
      const convId = targets[idx] as string;
      attempted += 1;

      const deleteTimeout = Math.min(timeoutMs, 10000);
      let res = await deleteNativeConversation(token, convId, { timeoutMs: deleteTimeout, connect, signal });
      if (!res.ok && res.code === "CLEANUP_AUTH_REJECTED") {
        const refreshed = await refreshSharedToken();
        if (refreshed) {
          res = await deleteNativeConversation(refreshed, convId, { timeoutMs: deleteTimeout, connect, signal });
        }
      } else if (!res.ok && res.code === "CLEANUP_TOS_REQUIRED") {
        const activeToken = token;
        if (activeToken && await acceptTermsOnce(activeToken)) {
          res = await deleteNativeConversation(activeToken, convId, { timeoutMs: deleteTimeout, connect, signal });
        }
      } else if (!res.ok && TRANSIENT_CLEANUP_FAILURE_CODES.has(res.code) && !signal?.aborted) {
        await sleepWithAbort(Math.max(100, safeDelayMs), signal);
        if (!signal?.aborted) {
          res = await deleteNativeConversation(token, convId, { timeoutMs: deleteTimeout, connect, signal });
        }
      }

      if (res.ok) deleted += 1;
      else failed += 1;

      if (safeDelayMs > 0 && cursor < targets.length && !signal?.aborted) {
        await sleepWithAbort(safeDelayMs, signal);
      }
    }
  };

  const workers = Array.from({ length: Math.min(safeConcurrency, Math.max(1, targets.length)) }, () => worker());
  await Promise.all(workers);

  if (signal?.aborted) {
    return {
      ok: false,
      code: "CLEANUP_ABORTED",
      discovered,
      skippedActive,
      attempted,
      deleted,
      failed,
      remaining: Math.max(0, targets.length - deleted),
      verified: false,
      truncated: listed.truncated,
    };
  }

  // Re-list once to verify remaining non-excluded conversations.
  let verified = false;
  let remaining = Math.max(0, targets.length - deleted);
  const recheckToken = (await fetchToken(false)) ?? token;
  const recheck = await listAllNativeConversations(recheckToken, { timeoutMs, connect, signal });
  if (recheck.ok) {
    verified = true;
    remaining = recheck.conversations.filter((item) => !excluded.has(item.conversationId)).length;
  }

  return {
    ok: failed === 0 && remaining === 0,
    discovered,
    skippedActive,
    attempted,
    deleted,
    failed,
    remaining,
    verified,
    truncated: listed.truncated,
  };
}

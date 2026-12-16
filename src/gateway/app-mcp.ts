// MCP Streamable-HTTP route (input: JSON-RPC POST /mcp; output: JSON-RPC responses).
// Extracted from the gateway server handler; dependencies arrive via context.
import type http from "node:http";
import * as protocol from "../native-provider.ts";
import { fault, type StateStore } from './state.ts';
import { json, readJson, effectiveImageGenMaxRefs, effectiveVideoGenMaxRefs, type BodyBudget } from './app-http.ts';
import { errorPayload, errorFieldOf, type GatewayErrorView } from './app-errors.ts';
import {
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  buildMcpToolDefinitions,
  normalizeAskGeminiArgs,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
  formatMcpCitationsMarkdown,
  formatGatewayPoolQuotaSummary,
  createMcpDispatcher,
  createCaptureResponse,
  jsonRpcError,
  type GatewayOverviewData,
  type McpToolHandlers,
} from './mcp-core.ts';
import { MAX_IMAGE_GEN_PROMPT_BYTES, MAX_HTTP_MCP_INLINE_IMAGE_BYTES } from './native-image-generation.ts';
import { MAX_MUSIC_GEN_PROMPT_BYTES, MAX_HTTP_MCP_INLINE_MUSIC_BYTES, MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES } from './native-music-generation.ts';
import { MAX_VIDEO_GEN_PROMPT_BYTES, MAX_HTTP_MCP_INLINE_VIDEO_BYTES } from './native-video-generation.ts';
import type { Security } from './security.ts';
import type { Accounts } from './accounts.ts';
import type { AdmissionQueue } from './admission-queue.ts';
import type { GatewayExecuteFn } from './app-admin.ts';
import type {
  GatewayResponseLike,
  GatewayRuntimeState,
  ImageGenerationResultView,
  MusicGenerationResultView,
  NormalizedMediaRequest,
  RequestBodyView,
  VideoGenerationResultView,
} from './app.ts';

export type MediaExecuteFn = (
  req: http.IncomingMessage,
  res: GatewayResponseLike,
  body: RequestBodyView | null,
  opts: {
    owner?: string | undefined;
    mcp?: boolean | undefined;
    signal?: AbortSignal | null | undefined;
    normalized?: NormalizedMediaRequest | null | undefined;
    maxBytes?: number | undefined;
  },
) => Promise<unknown>;

export interface McpRouteContext {
  store: StateStore;
  security: Security;
  admission: AdmissionQueue;
  gatewayAccounts: Accounts;
  overview: () => GatewayOverviewData;
  execute: GatewayExecuteFn;
  executeImageGeneration: MediaExecuteFn;
  executeMusicGeneration: MediaExecuteFn;
  executeVideoGeneration: MediaExecuteFn;
  runtime: GatewayRuntimeState;
  bodyBudget: BodyBudget;
  adminAllowedOrigins: Set<string>;
  version: string;
}

export async function handleMcpRoute(
  ctx: McpRouteContext,
  req: http.IncomingMessage,
  res: GatewayResponseLike,
  url: URL,
): Promise<void> {
  const {
    store, security, admission, gatewayAccounts, overview, execute,
    executeImageGeneration, executeMusicGeneration, executeVideoGeneration,
    runtime, bodyBudget, adminAllowedOrigins, version,
  } = ctx;
  const isHttpDisconnected = (): boolean => req.readableAborted || res.destroyed;
  const formatReason = (value: unknown): string => typeof value === 'string' ? value : value === null || value === undefined || value === '' ? '' : 'unknown';

        // DNS-rebinding defense per MCP Streamable HTTP spec: allow absent Origin
        // (native CLI/HTTP clients), reject untrusted browser Origins.
        const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
        if (originHeader && !adminAllowedOrigins.has(originHeader)) {
          throw fault("ORIGIN_REJECTED", 403);
        }
        const owner = security.apiOwner(req);
        if (!store.settings().mcpEnabled) {
          throw fault("MCP_DISABLED", 403);
        }
        if (url.search) throw fault("UNSUPPORTED_QUERY_PARAMETER");
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          json(res, errorPayload(fault("METHOD_NOT_ALLOWED", 405)), 405); return;
        }
        const mcpProtoHeader = typeof req.headers["mcp-protocol-version"] === "string"
          ? req.headers["mcp-protocol-version"].trim()
          : "";
        if (mcpProtoHeader && !SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(mcpProtoHeader)) {
          json(res, errorPayload(fault("UNSUPPORTED_MCP_PROTOCOL_VERSION", 400)), 400); return;
        }
        let rpcMessage;
        try {
          rpcMessage = await readJson(req, store.settings().maxBodyBytes, { distinguishNonObject: true, budget: bodyBudget });
        } catch (err) {
          if (errorFieldOf(err, 'code') === "INVALID_JSON") {
            json(res, jsonRpcError(null, -32700, "Parse error"), 200); return;
          }
          if (errorFieldOf(err, 'code') === "INVALID_REQUEST") {
            json(res, jsonRpcError(null, -32600, "Invalid Request"), 200); return;
          }
          throw err;
        }
        if (isHttpDisconnected()) return;
        const rawMcpBytes = typeof rpcMessage.__promptBytes === "number" ? rpcMessage.__promptBytes : 0;
        const assertMcpPromptLimit = () => {
          const limit = store.settings().maxPromptBytes;
          if (limit > 0 && rawMcpBytes > limit) {
            throw Object.assign(
              new Error(`MCP request body (${String(rawMcpBytes)} bytes) exceeds maxPromptBytes (${String(limit)} bytes)`),
              { code: "PROMPT_SIZE_LIMIT", status: 413 },
            );
          }
        };
        const runGatewayChatTool = async (chatPayload: { model?: string | undefined; [key: string]: unknown }, signal: AbortSignal): Promise<{
          content: string;
          model: unknown;
          annotations: Array<Record<string, unknown>>;
          nativeYoutube: { conversationCleanedUp?: unknown } | null;
          usage: unknown;
          incomplete: boolean;
          incompleteReason: unknown;
        }> => {
          const capture = createCaptureResponse();
          const onAbort = () => capture.destroy();
          signal.addEventListener("abort", onAbort, { once: true });
          const serialized = JSON.stringify(chatPayload);
          const payloadWithBytes = { ...chatPayload, stream: false };
          const payloadBytes = Math.max(rawMcpBytes, Buffer.byteLength(serialized, "utf8"));
          Object.defineProperty(payloadWithBytes, "__promptBytes", {
            value: payloadBytes,
            enumerable: false,
            configurable: true,
          });
          let admissionGrant = null;
          try {
            if (admission.enabled()) {
              admissionGrant = await admission.acquire({
                model: chatPayload.model ?? "gemini-neon",
                rawBytes: payloadBytes,
                req,
                res,
                signal,
                maxWaitMs: store.settings().timeoutMs,
              });
            }
            await execute(req, capture, payloadWithBytes, { owner, route: "chat", mcp: true, admissionGrant });
            admissionGrant = null;
          } finally {
            admissionGrant?.release();
            signal.removeEventListener("abort", onAbort);
          }
          const rawText = capture.bodyText();
          interface ParsedGatewayChat {
            error?: { code?: unknown; message?: unknown };
            choices?: Array<{ message?: { content?: unknown; annotations?: unknown } }>;
            status?: unknown;
            model?: unknown;
            native_youtube?: { conversationCleanedUp?: unknown } | null;
            usage?: unknown;
            incomplete_details?: { reason?: unknown };
          }
          const parsed: ParsedGatewayChat | null = rawText ? JSON.parse(rawText) as ParsedGatewayChat : null;
          if (capture.statusCode >= 400) {
            const errorRecord = parsed?.error;
            const code = typeof errorRecord?.code === 'string' ? errorRecord.code : `GATEWAY_HTTP_${String(capture.statusCode)}`;
            const msg = typeof errorRecord?.message === 'string' ? errorRecord.message : `Gateway returned HTTP ${String(capture.statusCode)}`;
            throw Object.assign(new Error(msg), { code, status: capture.statusCode });
          }
          const msg = parsed?.choices?.[0]?.message;
          const incomplete = parsed?.status === "incomplete" || Boolean(parsed?.error);
          const annotations = Array.isArray(msg?.annotations) ? msg.annotations as Array<Record<string, unknown>> : [];
          return {
            content: typeof msg?.content === "string" ? msg.content : "",
            model: parsed?.model || chatPayload.model,
            annotations,
            nativeYoutube: parsed?.native_youtube ?? null,
            usage: parsed?.usage ?? null,
            incomplete,
            incompleteReason: parsed?.error?.code ?? parsed?.incomplete_details?.reason ?? null,
          };
        };
        let mcpShutdownError: Error | null = null;
        let mcpNonRetryable = false;
        const getMcpShutdownError = (): Error | null => mcpShutdownError;
        const isMcpNonRetryable = (): boolean => mcpNonRetryable;
        const gatewayMcpTools: McpToolHandlers = {
          tools: buildMcpToolDefinitions({
            allowLocalImagePaths: false,
            models: protocol.NATIVE_MODELS,
            includeYoutube: store.settings().nativeYoutubeEnabled,
          }),
          async callTool(name, args, { signal }) {
            try {
              if (name === "ask_gemini") {
                assertMcpPromptLimit();
                if (runtime.active >= store.settings().maxConcurrent && (!admission.enabled() || !admission.canAcceptMore(rawMcpBytes))) throw fault("GATEWAY_BUSY", 429);
                const chatPayload = normalizeAskGeminiArgs(args, {
                  allowedModels: protocol.NATIVE_MODELS,
                  deferInlineDecode: true,
                });
                const result = await runGatewayChatTool(chatPayload, signal);
                const text = result.content || "(empty response)";
                const reason = formatReason(result.incompleteReason);
                if (result.incomplete) {
                  return {
                    isError: true,
                    content: [{ type: "text", text: `[INCOMPLETE${reason ? `: ${reason}` : ""}] ${text}` }],
                    _meta: { model: result.model, incomplete: true, ...(result.usage ? { usage: result.usage } : {}) },
                  };
                }
                return {
                  content: [{ type: "text", text }],
                  _meta: {
                    model: result.model,
                    ...(result.usage ? { usage: result.usage } : {}),
                  },
                };
              }
              if (name === "gemini_search") {
                assertMcpPromptLimit();
                if (runtime.active >= store.settings().maxConcurrent && (!admission.enabled() || !admission.canAcceptMore(rawMcpBytes))) throw fault("GATEWAY_BUSY", 429);
                const chatPayload = normalizeGeminiSearchArgs(args);
                const result = await runGatewayChatTool(chatPayload, signal);
                const sourcesMd = formatMcpCitationsMarkdown(result.annotations);
                const text = (result.content || "(empty response)") + sourcesMd;
                const reason = formatReason(result.incompleteReason);
                if (result.incomplete) {
                  return {
                    isError: true,
                    content: [{ type: "text", text: `[INCOMPLETE${reason ? `: ${reason}` : ""}] ${text}` }],
                    _meta: { model: result.model, incomplete: true, citations: result.annotations.length },
                  };
                }
                return {
                  content: [{ type: "text", text }],
                  _meta: {
                    model: result.model,
                    citations: result.annotations.length,
                    ...(result.usage ? { usage: result.usage } : {}),
                  },
                };
              }
              if (name === "gemini_youtube") {
                if (!store.settings().nativeYoutubeEnabled) {
                  throw fault("NATIVE_YOUTUBE_DISABLED", 403);
                }
                assertMcpPromptLimit();
                if (runtime.active >= store.settings().maxConcurrent && (!admission.enabled() || !admission.canAcceptMore(rawMcpBytes))) throw fault("GATEWAY_BUSY", 429);
                const chatPayload = normalizeGeminiYoutubeArgs(args);
                const result = await runGatewayChatTool(chatPayload, signal);
                const text = result.content || "(empty response)";
                const reason = formatReason(result.incompleteReason);
                if (result.incomplete) {
                  return {
                    isError: true,
                    content: [{ type: "text", text: `[INCOMPLETE${reason ? `: ${reason}` : ""}] ${text}` }],
                    _meta: { model: result.model, incomplete: true },
                  };
                }
                return {
                  content: [{ type: "text", text }],
                  _meta: {
                    model: result.model,
                    ...(result.nativeYoutube ? { conversationCleanedUp: result.nativeYoutube.conversationCleanedUp } : {}),
                    ...(result.usage ? { usage: result.usage } : {}),
                  },
                };
              }
              if (name === "gemini_generate_image") {
                assertMcpPromptLimit();
                const settings = store.settings();
                const maxPromptBytes = settings.maxPromptBytes > 0
                  ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
                  : MAX_IMAGE_GEN_PROMPT_BYTES;
                const normalized = normalizeGeminiGenerateImageArgs(args, {
                  allowOutputPath: false,
                  maxPromptBytes,
                  maxReferenceImages: effectiveImageGenMaxRefs(settings),
                });
                const result = await executeImageGeneration(req, res, null, {
                  owner,
                  mcp: true,
                  signal,
                  normalized,
                }) as ImageGenerationResultView;
                const first = result.images[0] as ImageGenerationResultView['images'][number];
                if (first.data.length > MAX_HTTP_MCP_INLINE_IMAGE_BYTES) {
                  const err = fault("MCP_IMAGE_RESPONSE_TOO_LARGE", 502) as Error & { generationCommitted?: boolean | undefined; publicMessage?: string | undefined };
                  err.generationCommitted = true;
                  err.publicMessage = `Generated image (${String(first.data.length)} bytes) exceeds HTTP /mcp inline delivery limit (${String(MAX_HTTP_MCP_INLINE_IMAGE_BYTES)} bytes).`;
                  throw err;
                }
                const metaLine = [
                  `Generated image (${String(first.width)}x${String(first.height)}, ${first.mimeType}, ${String(first.data.length)} bytes)`,
                  result.attribution ? result.attribution : null,
                ].filter(Boolean).join(" | ");
                const content = [
                  { type: "text", text: metaLine },
                  {
                    type: "image",
                    data: first.data.toString("base64"),
                    mimeType: first.mimeType,
                  },
                ];
                return {
                  content,
                  _meta: {
                    model: result.model,
                    mimeType: first.mimeType,
                    width: first.width,
                    height: first.height,
                    bytes: first.data.length,
                    ...(result.attribution ? { attribution: result.attribution } : {}),
                  },
                };
              }
              if (name === "gemini_generate_music") {
                assertMcpPromptLimit();
                const settings = store.settings();
                const maxPromptBytes = settings.maxPromptBytes > 0
                  ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
                  : MAX_MUSIC_GEN_PROMPT_BYTES;
                const normalized = normalizeGeminiGenerateMusicArgs(args, {
                  allowOutputPath: false,
                  allowModel: false,
                  maxPromptBytes,
                });
                const result = await executeMusicGeneration(req, res, null, {
                  owner,
                  mcp: true,
                  signal,
                  normalized,
                  maxBytes: MAX_HTTP_MCP_INLINE_MUSIC_BYTES,
                }) as MusicGenerationResultView;
                const first = result.tracks[0] as MusicGenerationResultView['tracks'][number];
                if (first.data.length > MAX_HTTP_MCP_INLINE_MUSIC_BYTES) {
                  const err = fault("MCP_MUSIC_RESPONSE_TOO_LARGE", 502) as Error & { generationCommitted?: boolean | undefined; publicMessage?: string | undefined };
                  err.generationCommitted = true;
                  err.publicMessage = `Generated music track (${String(first.data.length)} bytes) exceeds HTTP /mcp inline delivery limit (${String(MAX_HTTP_MCP_INLINE_MUSIC_BYTES)} bytes).`;
                  throw err;
                }
                const durSec = first.durationMs ? `${(first.durationMs / 1000).toFixed(1)}s` : null;
                const baseMetaLine = [
                  `Generated music track (${first.filename}, ${first.mimeType}, ${String(first.data.length)} bytes${durSec ? `, ${durSec}` : ""})`,
                  result.attribution ? result.attribution : null,
                ].filter(Boolean).join(" | ");
                const trackBlock = first.format === "mp3"
                  ? {
                      type: "audio",
                      data: first.data.toString("base64"),
                      mimeType: first.mimeType,
                    }
                  : {
                      type: "resource",
                      resource: {
                        uri: `gemini-music://generated/${encodeURIComponent(first.filename)}`,
                        mimeType: first.mimeType,
                        blob: first.data.toString("base64"),
                      },
                    };
                const resultMeta = {
                  model: result.model,
                  format: first.format,
                  mimeType: first.mimeType,
                  filename: first.filename,
                  bytes: first.data.length,
                  ...(first.durationMs ? { durationMs: first.durationMs } : {}),
                  ...(result.attribution ? { attribution: result.attribution } : {}),
                };
                const trackOnlyPayload = {
                  content: [{ type: "text", text: baseMetaLine }, trackBlock],
                  _meta: resultMeta,
                };
                const trackOnlyBytes = Buffer.byteLength(JSON.stringify(trackOnlyPayload), "utf8");
                if (trackOnlyBytes > MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                  const err = fault("MCP_MUSIC_RESPONSE_TOO_LARGE", 502) as Error & { generationCommitted?: boolean | undefined; publicMessage?: string | undefined };
                  err.generationCommitted = true;
                  err.publicMessage = `Generated music response (${String(trackOnlyBytes)} JSON bytes) exceeds HTTP /mcp transport budget (${String(MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES)} bytes).`;
                  throw err;
                }
                const content: Array<Record<string, unknown>> = [...trackOnlyPayload.content];
                if (first.cover && first.cover.data.length <= MAX_HTTP_MCP_INLINE_IMAGE_BYTES) {
                  const coverBlock = {
                    type: "image",
                    data: first.cover.data.toString("base64"),
                    mimeType: first.cover.mimeType,
                  };
                  const withCoverBytes = Buffer.byteLength(
                    JSON.stringify({ content: [...content, coverBlock], _meta: resultMeta }),
                    "utf8",
                  );
                  if (withCoverBytes <= MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                    content.push(coverBlock);
                  } else {
                    content[0] = {
                      type: "text",
                      text: `${baseMetaLine} (optional cover art omitted to stay within MCP response size budget)`,
                    };
                  }
                }
                return {
                  content,
                  _meta: resultMeta,
                };
              }
              if (name === "gemini_generate_video") {
                assertMcpPromptLimit();
                const settings = store.settings();
                const maxPromptBytes = settings.maxPromptBytes > 0
                  ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
                  : MAX_VIDEO_GEN_PROMPT_BYTES;
                const normalized = normalizeGeminiGenerateVideoArgs(args, {
                  allowOutputPath: false,
                  allowModel: false,
                  maxPromptBytes,
                  maxReferenceImages: effectiveVideoGenMaxRefs(settings),
                });
                const result = await executeVideoGeneration(req, res, null, {
                  owner,
                  mcp: true,
                  signal,
                  normalized,
                  maxBytes: MAX_HTTP_MCP_INLINE_VIDEO_BYTES,
                }) as VideoGenerationResultView;
                const first = result.videos[0] as VideoGenerationResultView['videos'][number];
                if (first.data.length > MAX_HTTP_MCP_INLINE_VIDEO_BYTES) {
                  const err = fault("MCP_VIDEO_RESPONSE_TOO_LARGE", 502) as Error & { generationCommitted?: boolean | undefined; publicMessage?: string | undefined };
                  err.generationCommitted = true;
                  err.publicMessage = `Generated video (${String(first.data.length)} bytes) exceeds HTTP /mcp inline delivery limit (${String(MAX_HTTP_MCP_INLINE_VIDEO_BYTES)} bytes).`;
                  throw err;
                }
                const durSec = first.durationMs ? `${(first.durationMs / 1000).toFixed(1)}s` : null;
                const dims = first.width && first.height ? `${String(first.width)}x${String(first.height)}` : null;
                const baseMetaLine = [
                  `Generated video (${first.filename}, ${first.mimeType}, ${String(first.data.length)} bytes${dims ? `, ${dims}` : ""}${durSec ? `, ${durSec}` : ""})`,
                  result.attribution ? result.attribution : null,
                ].filter(Boolean).join(" | ");
                const videoBlock = {
                  type: "resource",
                  resource: {
                    uri: `gemini-video://generated/${encodeURIComponent(first.filename)}`,
                    mimeType: first.mimeType,
                    blob: first.data.toString("base64"),
                  },
                };
                const resultMeta = {
                  model: result.model,
                  format: first.format,
                  mimeType: first.mimeType,
                  filename: first.filename,
                  bytes: first.data.length,
                  ...(first.width ? { width: first.width } : {}),
                  ...(first.height ? { height: first.height } : {}),
                  ...(first.durationMs ? { durationMs: first.durationMs } : {}),
                  ...(result.attribution ? { attribution: result.attribution } : {}),
                  ...(result.conversationCleanedUp !== null && result.conversationCleanedUp !== undefined
                    ? { conversationCleanedUp: result.conversationCleanedUp }
                    : {}),
                };
                const videoOnlyPayload = {
                  content: [{ type: "text", text: baseMetaLine }, videoBlock],
                  _meta: resultMeta,
                };
                const envelopeBytes = (payload: unknown): number => Buffer.byteLength(
                  JSON.stringify({ jsonrpc: "2.0", id: rpcMessage.id ?? null, result: payload }),
                  "utf8",
                );
                const videoOnlyBytes = envelopeBytes(videoOnlyPayload);
                if (videoOnlyBytes > MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                  const err = fault("MCP_VIDEO_RESPONSE_TOO_LARGE", 502) as Error & { generationCommitted?: boolean | undefined; publicMessage?: string | undefined };
                  err.generationCommitted = true;
                  err.publicMessage = `Generated video response (${String(videoOnlyBytes)} JSON-RPC bytes) exceeds HTTP /mcp transport budget (${String(MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES)} bytes).`;
                  throw err;
                }
                const content: Array<Record<string, unknown>> = [...videoOnlyPayload.content];
                if (first.thumbnail && first.thumbnail.data.length <= MAX_HTTP_MCP_INLINE_IMAGE_BYTES) {
                  const thumbBlock = {
                    type: "image",
                    data: first.thumbnail.data.toString("base64"),
                    mimeType: first.thumbnail.mimeType,
                  };
                  const withThumbBytes = envelopeBytes({ content: [...content, thumbBlock], _meta: resultMeta });
                  if (withThumbBytes <= MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                    content.push(thumbBlock);
                  } else {
                    content[0] = {
                      type: "text",
                      text: `${baseMetaLine} (optional thumbnail omitted to stay within MCP response size budget)`,
                    };
                  }
                }
                return {
                  content,
                  _meta: resultMeta,
                };
              }
              if (name === "gemini_quota") {
                const text = formatGatewayPoolQuotaSummary({
                  overviewData: overview(),
                  accountsList: gatewayAccounts.list(),
                });
                return { content: [{ type: "text", text }] };
              }
              return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
            } catch (err) {
              const errView = err as GatewayErrorView & { generationCommitted?: unknown; publicMessage?: unknown; message?: unknown };
              if (errView.code === "SERVER_SHUTDOWN") {
                mcpShutdownError = err instanceof Error ? err : fault("SERVER_SHUTDOWN", 503);
              }
              const committed = errView.generationCommitted === true;
              if (committed) {
                mcpNonRetryable = true;
              }
              const code = (errView.code as string | undefined) || "";
              const msg = (errView.publicMessage as string | undefined) || (typeof errView.message === 'string' ? errView.message : undefined) || "Tool execution failed";
              const text = code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
              return {
                isError: true,
                content: [{ type: "text", text }],
                ...(committed ? { _meta: { retryable: false, generationCommitted: true } } : {}),
              };
            }
          },
        };
        const mcpAbort = new AbortController();
        const onHttpClose = () => {
          if (!res.writableEnded) mcpAbort.abort(fault("CLIENT_DISCONNECTED", 499));
        };
        req.once("aborted", onHttpClose);
        res.once("close", onHttpClose);
        try {
          const dispatcher = createMcpDispatcher({
            toolHandlers: gatewayMcpTools,
            name: "gemini-app2api",
            version,
          });
          const rpcResponse = await dispatcher.handleMessage(rpcMessage, { signal: mcpAbort.signal });
          const shutdownError = getMcpShutdownError();
          if (shutdownError) throw shutdownError;
          if (isHttpDisconnected() || res.writableEnded) return;
          if (rpcResponse === null) {
            res.writeHead(202);
            res.end();
            return;
          }
          json(res, rpcResponse, 200, isMcpNonRetryable() ? { "X-Should-Retry": "false" } : null); return;
        } finally {
          req.off("aborted", onHttpClose);
          res.off("close", onHttpClose);
        }
}

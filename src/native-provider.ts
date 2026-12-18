/** Product direct provider: one bounded native turn, no retries, execution or
 * unverified output. Full history replay only: continuation is intentionally OFF
 * and continuation:true is rejected until an owner/session-bound design exists.
 * This does not change the legacy provider, shared codecs or research transport.
 */
import { protocolError } from './tool-protocol.ts';
import { resolvePromptToolLimits } from './prompt-tool-schema.ts';
import { MODEL_ALIASES, MODEL_SPECS, NATIVE_MODELS, CANONICAL_BUILT, canonicalModel, normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt, writeChatResponse, writeResponsesResponse } from './openai-contract.ts';
import type { CanonicalBody, ChatRequestPayload, ResponseWriterLike } from './openai-contract.ts';
import { uploadNativeImages, createImageBlobCache } from './gateway/image-upload.ts';
import type { ImageBlobCache } from './gateway/image-upload.ts';
import { downloadRemoteImages } from './gateway/image-download.ts';
import { validateIdleMs, selectIdleDeadline } from './native-idle-deadline.ts';
import { safeFailure } from './native-error-recovery.ts';
import { executeNativeTurn } from './native-turn-executor.ts';
import type { AuthManagerLike, NativeTurnContext, NativeDeltaHandler, NativeTurnResult, NativeDeleteConversation, NativeToolRunner, OpenTurnFunction } from './native-turn-types.ts';

export { MODEL_ALIASES, MODEL_SPECS, NATIVE_MODELS, canonicalModel, normalizeChatRequest, normalizeResponsesRequest, writeChatResponse, writeResponsesResponse };
export { selectIdleDeadline };
export type { IdleDeadlineFacts, IdleDeadlineSelection } from './native-idle-deadline.ts';
export type { NativeTurnEvent, NativeTurnHandle, OpenTurnFunction, AuthManagerLike, NativeTurnContext, NativeDeltaHandler, NativeToolRunnerRequest, NativeToolRunner, NativeDeleteConversation, NativeTurnResult } from './native-turn-types.ts';
export type { NativeFrameInfo } from './native-response-frame.ts';

export const EXECUTE_NATIVE_TURN = Symbol('executeNativeTurn');

const fail = (code: string, status: number = 502): never => { throw protocolError(code, status); };

export interface NativeDirectProviderOptions {
  openTurn: OpenTurnFunction;
  uploadImages?: typeof uploadNativeImages | undefined;
  downloadImages?: typeof downloadRemoteImages | undefined;
  deleteConversation?: NativeDeleteConversation | undefined;
  nativeToolRunner?: NativeToolRunner | undefined;
  blobCache?: ImageBlobCache | null | undefined;
  timeoutMs?: number | undefined;
  postCompleteGraceMs?: number | null | undefined;
  postToolIdleMs?: number | null | undefined;
  postOutputIdleMs?: number | null | undefined;
  postOutputToolIdleMs?: number | null | undefined;
  maxPostOutputThoughtHoldMs?: number | null | undefined;
  modelAlias?: string | undefined;
  continuation?: boolean | undefined;
  allowTextSnapshotReplacement?: boolean | undefined;
  allowAutoModel?: boolean | undefined;
}

export class NativeDirectProvider {
  authManager: AuthManagerLike;
  openTurn: OpenTurnFunction;
  uploadImages: typeof uploadNativeImages;
  timeoutMs: number;
  postCompleteGraceMs: number | null;
  postToolIdleMs: number | null;
  postOutputIdleMs: number | null;
  postOutputToolIdleMs: number | null | undefined;
  maxPostOutputThoughtHoldMs: number | null | undefined;
  downloadImages: typeof downloadRemoteImages;
  deleteConversation: NativeDeleteConversation | null;
  nativeToolRunner: NativeToolRunner | null;
  blobCache: ImageBlobCache | null;
  allowTextSnapshotReplacement: boolean;
  allowAutoModel: boolean;
  modelAlias: string;
  continuationEnabled: boolean;

  constructor(authManager: AuthManagerLike, { openTurn, uploadImages = uploadNativeImages, downloadImages = downloadRemoteImages, deleteConversation, nativeToolRunner, blobCache = createImageBlobCache(), timeoutMs = 600_000, postCompleteGraceMs = 2_000, postToolIdleMs = 6_000, postOutputIdleMs = 15_000, postOutputToolIdleMs, maxPostOutputThoughtHoldMs, modelAlias = 'gemini-neon', continuation = false, allowTextSnapshotReplacement = false, allowAutoModel = false }: NativeDirectProviderOptions = {} as NativeDirectProviderOptions) {
    if (typeof authManager.getValidAccessToken !== 'function') throw new TypeError('authManager.getValidAccessToken required');
    if (typeof openTurn !== 'function') throw new TypeError('openTurn required');
    if (typeof uploadImages !== 'function') throw new TypeError('uploadImages required');
    if (typeof downloadImages !== 'function') throw new TypeError('downloadImages required');
    if (deleteConversation !== undefined && typeof deleteConversation !== 'function') throw new TypeError('deleteConversation must be a function');
    if (nativeToolRunner !== undefined && typeof nativeToolRunner !== 'function') throw new TypeError('nativeToolRunner must be a function');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new TypeError('invalid timeout');
    const resolvedPostCompleteGraceMs = validateIdleMs(postCompleteGraceMs, 'postCompleteGraceMs');
    const resolvedPostToolIdleMs = validateIdleMs(postToolIdleMs, 'postToolIdleMs');
    const resolvedPostOutputIdleMs = validateIdleMs(postOutputIdleMs, 'postOutputIdleMs');
    const resolvedPostOutputToolIdleMs = postOutputToolIdleMs === undefined
      ? undefined
      : validateIdleMs(postOutputToolIdleMs, 'postOutputToolIdleMs');
    const resolvedMaxPostOutputThoughtHoldMs = maxPostOutputThoughtHoldMs === undefined
      ? undefined
      : validateIdleMs(maxPostOutputThoughtHoldMs, 'maxPostOutputThoughtHoldMs');
    if (continuation) throw protocolError('UNSUPPORTED_CONTINUATION', 400);
    if (typeof allowAutoModel !== 'boolean') throw new TypeError('invalid auto model policy');
    const resolvedAlias = canonicalModel(modelAlias);
    const allowedModels = allowAutoModel ? [...NATIVE_MODELS, 'gemini-auto'] : NATIVE_MODELS;
    if (!allowedModels.includes(resolvedAlias)) throw protocolError('UNSUPPORTED_MODEL', 400);
    this.authManager = authManager; this.openTurn = openTurn; this.uploadImages = uploadImages; this.timeoutMs = timeoutMs;
    this.postCompleteGraceMs = resolvedPostCompleteGraceMs;
    this.postToolIdleMs = resolvedPostToolIdleMs;
    this.postOutputIdleMs = resolvedPostOutputIdleMs;
    this.postOutputToolIdleMs = resolvedPostOutputToolIdleMs;
    this.maxPostOutputThoughtHoldMs = resolvedMaxPostOutputThoughtHoldMs;
    this.downloadImages = downloadImages;
    this.deleteConversation = deleteConversation ?? null;
    this.nativeToolRunner = nativeToolRunner ?? null;
    this.blobCache = blobCache ?? null;
    if (typeof allowTextSnapshotReplacement !== 'boolean') throw new TypeError('invalid snapshot policy');
    this.allowTextSnapshotReplacement = allowTextSnapshotReplacement;
    this.allowAutoModel = allowAutoModel;
    this.modelAlias = resolvedAlias; this.continuationEnabled = false;
  }

  buildTurn(body: unknown, { nativeSearchMaxPromptBytes }: { nativeSearchMaxPromptBytes?: unknown } = {}): ReturnType<typeof buildCanonicalPrompt> {
    return buildCanonicalPrompt(
      normalizeChatRequest(body as ChatRequestPayload, {
        allowAutoModel: this.allowAutoModel,
        ...(nativeSearchMaxPromptBytes !== undefined ? { nativeSearchMaxPromptBytes } : {}),
      }),
      undefined,
      undefined,
      undefined,
      undefined,
      nativeSearchMaxPromptBytes,
    );
  }

  async runNativeSearch(accountId: string, body: CanonicalBody, onDelta: NativeDeltaHandler, context: NativeTurnContext): Promise<NativeTurnResult> {
    return this.runNativeTool(accountId, body, onDelta, context);
  }

  async runNativeTool(accountId: string, body: CanonicalBody, onDelta: NativeDeltaHandler, context: NativeTurnContext): Promise<NativeTurnResult> {
    if (!this.nativeToolRunner) throw protocolError('NATIVE_TOOL_UNSUPPORTED', 501);
    return this.nativeToolRunner({ provider: this, accountId, body, onDelta, context });
  }

  /** Product callers opt into incremental output; terminal validation still determines completion. */
  async runTurn(accountId: string, canonicalChatBody: unknown, onDelta: NativeDeltaHandler = (): void => {}, context: NativeTurnContext = {}): Promise<NativeTurnResult> {
    const timeoutMs = context.timeoutMs ?? this.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) fail('INVALID_TIMEOUT', 400);
    const preNormalizedBody = canonicalChatBody as CanonicalBody | null | undefined;
    const preNormalizedBuilt = preNormalizedBody?.[CANONICAL_BUILT];
    const resolvedContextToolLimits = context.toolLimits === undefined ? undefined : resolvePromptToolLimits(context.toolLimits);
    const effectiveToolLimits = resolvedContextToolLimits ?? preNormalizedBuilt?.toolLimits;
    const preToolLimitsMatch =
      resolvedContextToolLimits === undefined ||
      (preNormalizedBuilt?.toolLimits?.tools === resolvedContextToolLimits.tools &&
        preNormalizedBuilt.toolLimits.declarationBytes === resolvedContextToolLimits.declarationBytes);
    const body: CanonicalBody =
      context.preNormalized === true &&
      preNormalizedBody != null &&
      preNormalizedBuilt?.allowAutoModel === this.allowAutoModel &&
      preToolLimitsMatch &&
      (!preNormalizedBody.native_search ||
        context.nativeSearchMaxPromptBytes === undefined ||
        preNormalizedBuilt.nativeSearchMaxPromptBytes === context.nativeSearchMaxPromptBytes)
        ? preNormalizedBody
        : normalizeChatRequest(canonicalChatBody as ChatRequestPayload, {
            allowAutoModel: this.allowAutoModel,
            ...(context.nativeSearchMaxPromptBytes !== undefined ? { nativeSearchMaxPromptBytes: context.nativeSearchMaxPromptBytes } : {}),
            ...(effectiveToolLimits !== undefined ? { toolLimits: effectiveToolLimits } : {}),
            ...(context.imageCache ? { _imageCache: context.imageCache } : {}),
          });
    if (body.native_search) return this.runNativeSearch(accountId, body, onDelta, { ...context, timeoutMs });
    if (body.native_youtube) return this.runNativeTool(accountId, body, onDelta, { ...context, timeoutMs });
    return this[EXECUTE_NATIVE_TURN](accountId, body, onDelta, { ...context, timeoutMs });
  }

  /** Internal turn executor shared by ordinary turns and injected native tool runners without re-dispatching. */
  async [EXECUTE_NATIVE_TURN](accountId: string, body: CanonicalBody, onDelta: NativeDeltaHandler = (): void => {}, context: NativeTurnContext = {}): Promise<NativeTurnResult> {
    return executeNativeTurn(this, accountId, body, onDelta, context);
  }

  /** Legacy method retained, but even SSE headers wait for verification. New
   * gateway calls normalizer -> runTurn -> writer itself. */
  async executeChatCompletion(accountId: string, payload: unknown, res: ResponseWriterLike, context: NativeTurnContext = {}): Promise<void> {
    try {
      const body = normalizeChatRequest(payload as ChatRequestPayload, {
        allowAutoModel: this.allowAutoModel,
        ...(context.nativeSearchMaxPromptBytes !== undefined ? { nativeSearchMaxPromptBytes: context.nativeSearchMaxPromptBytes } : {}),
      });
      const result = await this.runTurn(accountId, body, (): void => {}, { ...context, preNormalized: true });
      writeChatResponse(res, result, { stream: body.stream ?? false, includeUsage: body.stream_options?.include_usage ?? false });
    } catch (error) {
      const safe = safeFailure(error);
      res.writeHead(safe.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: safe.code, type: safe.type, message: safe.message } }));
    }
  }
}

// Committed native-media execution (image/music/video generation through the
// account pool, with generation-commit diagnostics and deadline handling).
// Input: media executor context + normalized requests; output: provider results.
import type http from "node:http";
import { fault, type StateStore } from './state.ts';
import type { Accounts } from './accounts.ts';
import type { AccountPool } from './pool.ts';
import type { AdmissionQueue } from './admission-queue.ts';
import type { NativeDirectProvider, NativeDirectProviderOptions, OpenTurnFunction } from '../native-provider.ts';
import { effectiveImageGenMaxRefs, effectiveVideoGenMaxRefs } from './app-http.ts';
import { errorPayload, errorStatusOf, type GatewayErrorView } from './app-errors.ts';
import { createMediaDiagnostics, formatMediaTimeoutMessage } from './native-media-turn.ts';
import {
  MAX_IMAGE_GEN_PROMPT_BYTES,
  normalizeImageGenerationRequest,
  runNativeImageGeneration,
} from './native-image-generation.ts';
import type { downloadGeneratedImage } from './native-image-generation.ts';
import {
  MAX_MUSIC_GEN_PROMPT_BYTES,
  normalizeMusicGenerationRequest,
  runNativeMusicGeneration,
} from './native-music-generation.ts';
import type { downloadGeneratedMusic } from './native-music-generation.ts';
import {
  MAX_VIDEO_GEN_PROMPT_BYTES,
  normalizeVideoGenerationRequest,
  runNativeVideoGeneration,
} from './native-video-generation.ts';
import type { downloadGeneratedVideo, pollNativeVideoTurn } from './native-video-generation.ts';
import type { MediaDiagnosticsSnapshot } from './native-media-turn.ts';
import type { NormalizedImageGenerationRequest } from './native-image-generation.ts';
import type { NormalizedMusicGenerationRequest } from './native-music-generation.ts';
import type { NormalizedVideoGenerationRequest } from './native-video-generation.ts';
import type {
  GatewayRequestRecord,
  GatewayResponseLike,
  GatewayRuntimeState,
  NormalizedMediaRequest,
  RequestBodyView,
} from './app.ts';

export interface MediaExecutorContext {
  store: StateStore;
  gatewayAccounts: Accounts;
  gatewayProvider: NativeDirectProvider;
  pool: AccountPool;
  admission: AdmissionQueue;
  runtime: GatewayRuntimeState;
  controllers: Set<AbortController>;
  inFlightTasks: Set<Promise<unknown>>;
  requests: GatewayRequestRecord[];
  openTurn: OpenTurnFunction;
  uploadImages: NativeDirectProviderOptions['uploadImages'];
  downloadGeneratedImage: typeof downloadGeneratedImage;
  downloadGeneratedMusic: typeof downloadGeneratedMusic;
  downloadGeneratedVideo: typeof downloadGeneratedVideo;
  pollVideoTurn: typeof pollNativeVideoTurn;
  videoPollIntervalMs: number | undefined;
  deleteConversation: NativeDirectProviderOptions['deleteConversation'];
  assertPromptByteLimit: (body: RequestBodyView | null | undefined) => void;
}

export function createMediaExecutors(ctx: MediaExecutorContext) {
  const {
    store, gatewayAccounts, gatewayProvider, pool, admission, runtime,
    controllers, inFlightTasks, requests, openTurn, uploadImages,
    downloadGeneratedImage, downloadGeneratedMusic, downloadGeneratedVideo,
    pollVideoTurn, videoPollIntervalMs, deleteConversation, assertPromptByteLimit,
  } = ctx;

  function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
    if (!signal) return promise;
    const abortReason = (): Error => signal.reason instanceof Error ? signal.reason : fault("REQUEST_CANCELLED", 499);
    if (signal.aborted) {
      promise.catch(() => undefined);
      return Promise.reject(abortReason());
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(abortReason());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(err instanceof Error ? err : fault("REQUEST_CANCELLED", 499));
        },
      );
    });
  }
  async function executeCommittedNativeMedia(
    req: http.IncomingMessage,
    res: GatewayResponseLike,
    {
      owner = "api",
      mcp = false,
      signal: outerSignal = null,
      httpPath,
      mediaLabel = "media",
      model,
      routingModel,
      excludeConfirmedFree = false,
      imageCount = 0,
      runAccount,
    }: {
      owner?: string | undefined;
      mcp?: boolean | undefined;
      signal?: AbortSignal | null | undefined;
      httpPath: string;
      mediaLabel?: string | undefined;
      model: string;
      routingModel: string;
      excludeConfirmedFree?: boolean | undefined;
      imageCount?: number | undefined;
      runAccount: (context: {
        acc: string;
        accessToken: string;
        signal: AbortSignal;
        deadlineAt: number;
        onGenerationCommitted: () => void;
        diagnostics: ReturnType<typeof createMediaDiagnostics>;
      }) => Promise<unknown>;
    },
  ): Promise<unknown> {
    if (runtime.closing) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (runtime.active >= settings.maxConcurrent) throw fault("GATEWAY_BUSY", 429);

    runtime.active++;
    runtime.totalRequests++;
    let resolveInFlight: () => void = () => {};
    const inFlightPromise = new Promise<void>((r) => {
      resolveInFlight = r;
    });
    inFlightTasks.add(inFlightPromise);
    const controller = new AbortController();
    controllers.add(controller);
    const deadlineAt = Date.now() + settings.timeoutMs;
    const timer = setTimeout(
      () => { controller.abort(fault("NATIVE_TURN_TIMEOUT", 504)); },
      settings.timeoutMs,
    );
    const onOuterAbort = (): void => { controller.abort((outerSignal as AbortSignal).reason || fault("REQUEST_CANCELLED", 499)); };
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const disconnect = () => {
      if (!res.writableEnded) controller.abort(fault("CLIENT_DISCONNECTED", 499));
    };
    req.once("aborted", disconnect);
    res.once("close", disconnect);
    if (req.readableAborted || res.destroyed) disconnect();

    const id = "req_" + crypto.randomUUID().replace(/-/g, "");
    const at = Date.now();
    let accountId: string | null = null;
    let status = 200;
    let errorCode: string | null = null;
    let providerAttempts = 0;
    let generationCommitted = false;
    const isGenerationCommitted = (): boolean => generationCommitted;
    let lastDiagnostics: ReturnType<typeof createMediaDiagnostics> | null = null;
    const getLastDiagnostics = (): ReturnType<typeof createMediaDiagnostics> | null => lastDiagnostics;
    const onGenerationCommitted = () => {
      generationCommitted = true;
    };
    if (!mcp && !res.headersSent) {
      res.setHeader("X-Request-ID", id);
    }

    try {
      const output = await pool.run(
        {
          owner,
          signal: controller.signal,
          model: routingModel,
          deadlineAt,
          ...(excludeConfirmedFree ? { excludeConfirmedFree: true } : {}),
        },
        async (acc) => {
          accountId = acc;
          providerAttempts++;
          const attemptDiagnostics = createMediaDiagnostics();
          lastDiagnostics = attemptDiagnostics;
          attemptDiagnostics.setPhase("auth");
          try {
            const accessToken = await awaitWithAbort(
              gatewayAccounts.getValidAccessToken(acc),
              controller.signal,
            );
            return await runAccount({
              acc,
              accessToken,
              signal: controller.signal,
              deadlineAt,
              onGenerationCommitted,
              diagnostics: attemptDiagnostics,
            });
          } catch (attemptErr) {
            if (isGenerationCommitted() && attemptErr && typeof attemptErr === "object") {
              (attemptErr as Record<string, unknown>).generationCommitted = true;
            }
            if (attemptErr && typeof attemptErr === "object" && !(attemptErr as Record<string, unknown>).mediaDiagnostics) {
              (attemptErr as Record<string, unknown>).mediaDiagnostics = attemptDiagnostics.snapshot();
            }
            throw attemptErr;
          }
        },
      );
      // If the runner already produced a complete result (e.g. optional cover timed out
      // right as the overall deadline elapsed), deliver it unless the client disconnected,
      // the server is shutting down, or an outer caller explicitly cancelled.
      if (controller.signal.aborted) {
        const reasonCode = (controller.signal.reason as { code?: unknown } | undefined)?.code;
        if (
          reasonCode === "CLIENT_DISCONNECTED" ||
          reasonCode === "SERVER_SHUTDOWN" ||
          outerSignal?.aborted
        ) {
          const cancelErr = fault((reasonCode as string | undefined) || "REQUEST_CANCELLED", reasonCode === "SERVER_SHUTDOWN" ? 503 : 499) as Error & { generationCommitted?: boolean | undefined };
          if (isGenerationCommitted()) cancelErr.generationCommitted = true;
          throw cancelErr;
        }
      }
      return output.result;
    } catch (caughtError) {
      let error: unknown = caughtError;
      const errorView = error as GatewayErrorView & { generationCommitted?: unknown; mediaDiagnostics?: unknown };
      if (errorView.generationCommitted === true) {
        generationCommitted = true;
      }
      const diagSnapshot = (errorView.mediaDiagnostics as MediaDiagnosticsSnapshot | null | undefined) ?? getLastDiagnostics()?.snapshot() ?? null;
      if (diagSnapshot && isGenerationCommitted()) {
        diagSnapshot.generationCommitted = true;
      }
      const signalReasonCode = (controller.signal.reason as { code?: unknown } | undefined)?.code;
      if (signalReasonCode === "NATIVE_TURN_TIMEOUT") {
        const genericCancelOrTimeout =
          !errorView.code ||
          errorView.code === "REQUEST_CANCELLED" ||
          errorView.code === "NATIVE_IMAGE_UPLOAD_CANCELLED" ||
          errorView.code === "NATIVE_TRANSPORT_TIMEOUT" ||
          errorView.code === "NATIVE_TURN_TIMEOUT";
        if (genericCancelOrTimeout) {
          const timeoutErr = fault("NATIVE_TURN_TIMEOUT", 504) as Error & { publicMessage?: string | undefined; mediaDiagnostics?: unknown };
          timeoutErr.publicMessage = (errorView.publicMessage as string | undefined) || formatMediaTimeoutMessage(mediaLabel, diagSnapshot);
          if (diagSnapshot) timeoutErr.mediaDiagnostics = diagSnapshot;
          error = timeoutErr;
        }
      } else if (signalReasonCode === "SERVER_SHUTDOWN") {
        error = fault("SERVER_SHUTDOWN", 503);
      }
      if (isGenerationCommitted() && error && typeof error === "object") {
        (error as Record<string, unknown>).generationCommitted = true;
      }
      status = errorStatusOf(error);
      errorCode = errorPayload(error).error.code;
      runtime.totalErrors++;
      throw error;
    } finally {
      runtime.active--;
      if (!runtime.active && runtime.settingsInvalidationPending) {
        runtime.settingsInvalidationPending = false;
        (gatewayProvider as { sessions?: { clear(): void } | undefined }).sessions?.clear();
      }
      admission.pump();
      controllers.delete(controller);
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
      req.off("aborted", disconnect);
      res.off("close", disconnect);
      const finalDiag = getLastDiagnostics()?.snapshot() ?? null;
      if (finalDiag && isGenerationCommitted()) finalDiag.generationCommitted = true;
      requests.unshift({
        id,
        at,
        path: mcp ? "/mcp" : httpPath,
        model,
        accountId,
        status,
        durationMs: Math.max(0, Date.now() - at),
        errorCode,
        ...(controller.signal.aborted
          ? {
              cancellationSource:
                (controller.signal.reason as { code?: unknown } | undefined)?.code === "NATIVE_TURN_TIMEOUT"
                  ? "request_deadline"
                  : (controller.signal.reason as { code?: unknown } | undefined)?.code === "SERVER_SHUTDOWN"
                    ? "server_shutdown"
                    : "client_disconnect",
            }
          : {}),
        providerAttempts,
        imageCount,
        ...(finalDiag ? { mediaDiagnostics: finalDiag } : {}),
      });
      requests.length = Math.min(200, requests.length);
      inFlightTasks.delete(inFlightPromise);
      resolveInFlight();
    }
  }
  async function executeImageGeneration(
    req: http.IncomingMessage,
    res: GatewayResponseLike,
    body: RequestBodyView | null,
    { owner = "api", mcp = false, signal: outerSignal = null, normalized: preNormalized = null }: { owner?: string | undefined; mcp?: boolean | undefined; signal?: AbortSignal | null | undefined; normalized?: NormalizedMediaRequest | null | undefined } = {},
  ): Promise<unknown> {
    if (runtime.closing) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
      : MAX_IMAGE_GEN_PROMPT_BYTES;
    const normalized = (preNormalized ?? normalizeImageGenerationRequest(body, {
      maxPromptBytes,
      maxReferenceImages: effectiveImageGenMaxRefs(settings),
    })) as NormalizedImageGenerationRequest;
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      signal: outerSignal,
      httpPath: "/v1/images/generations",
      mediaLabel: "image",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      imageCount: normalized.images.length,
      runAccount: ({ acc, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) =>
        runNativeImageGeneration(accessToken, normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          accountId: acc,
          blobCache: (gatewayProvider.blobCache ?? null) as never,
          refreshAccessToken: () =>
            awaitWithAbort(gatewayAccounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          ...(uploadImages ? { uploadImages } : {}),
          openTurn: openTurn as never,
          downloadImage: downloadGeneratedImage,
          onGenerationCommitted,
          diagnostics,
        }),
    });
  }
  async function executeMusicGeneration(
    req: http.IncomingMessage,
    res: GatewayResponseLike,
    body: RequestBodyView | null,
    { owner = "api", mcp = false, signal: outerSignal = null, normalized: preNormalized = null, maxBytes }: { owner?: string | undefined; mcp?: boolean | undefined; signal?: AbortSignal | null | undefined; normalized?: NormalizedMediaRequest | null | undefined; maxBytes?: number | undefined } = {},
  ): Promise<unknown> {
    if (runtime.closing) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
      : MAX_MUSIC_GEN_PROMPT_BYTES;
    const normalized = (preNormalized ?? normalizeMusicGenerationRequest(body, { maxPromptBytes })) as NormalizedMusicGenerationRequest;
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      signal: outerSignal,
      httpPath: "/v1/music/generations",
      mediaLabel: "music",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      imageCount: 0,
      runAccount: ({ acc, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) =>
        runNativeMusicGeneration(accessToken, normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          refreshAccessToken: () =>
            awaitWithAbort(gatewayAccounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          openTurn: openTurn as never,
          downloadMusic: downloadGeneratedMusic,
          downloadCover: downloadGeneratedImage,
          onGenerationCommitted,
          diagnostics,
        }),
    });
  }
  async function executeVideoGeneration(
    req: http.IncomingMessage,
    res: GatewayResponseLike,
    body: RequestBodyView | null,
    { owner = "api", mcp = false, signal: outerSignal = null, normalized: preNormalized = null, maxBytes }: { owner?: string | undefined; mcp?: boolean | undefined; signal?: AbortSignal | null | undefined; normalized?: NormalizedMediaRequest | null | undefined; maxBytes?: number | undefined } = {},
  ): Promise<unknown> {
    if (runtime.closing) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
      : MAX_VIDEO_GEN_PROMPT_BYTES;
    const normalized = (preNormalized ?? normalizeVideoGenerationRequest(body, {
      maxPromptBytes,
      maxReferenceImages: effectiveVideoGenMaxRefs(settings),
    })) as NormalizedVideoGenerationRequest;
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      signal: outerSignal,
      httpPath: "/v1/videos/generations",
      mediaLabel: "video",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      excludeConfirmedFree: true,
      imageCount: normalized.images.length,
      runAccount: ({ acc, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) => {
        diagnostics.setPhase("generating");
        return runNativeVideoGeneration(accessToken, normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          ...(videoPollIntervalMs !== undefined ? { pollIntervalMs: videoPollIntervalMs } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          refreshAccessToken: () =>
            awaitWithAbort(gatewayAccounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          ...(uploadImages ? { uploadImages } : {}),
          openTurn: openTurn as never,
          pollTurn: pollVideoTurn,
          downloadVideo: downloadGeneratedVideo,
          downloadThumbnail: downloadGeneratedImage,
          ...(deleteConversation ? { deleteConversation } : {}),
          onGenerationCommitted,
        } as unknown as Parameters<typeof runNativeVideoGeneration>[2]);
      },
    });
  }

  return { executeImageGeneration, executeMusicGeneration, executeVideoGeneration };
}

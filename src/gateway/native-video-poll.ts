/** GetConversationTurn polling for async Veo generation.
 * Delegates HTTP/2 unary gRPC framing and lifecycle to unary-grpc-transport.ts.
 */
import crypto from 'node:crypto';
import { NATIVE_VERSION } from '../../native-wire/robin-current.ts';
import {
  buildGetConversationTurnRequest,
  decodeConversationTurnVideosDetailed,
} from '../../native-wire/robin-video.ts';
import type { DecodedConversationTurnVideos } from '../../native-wire/robin-video.ts';
import { connectHttp2 } from './outbound-proxy.ts';
import { rejectMediaError as reject } from './native-media-errors.ts';
import { classifyNativeTurnEnd } from './native-media-common.ts';
import { sendUnaryGrpcRaw } from './unary-grpc-transport.ts';

export const MAX_VIDEO_POLL_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_VIDEO_POLL_INTERVAL_MS = 5_000;

const GET_CONVERSATION_TURN_RPC = '/assistant.mobile.robin.RobinService/GetConversationTurn';
const ROBIN_ORIGIN = 'https://robinfrontend-pa.googleapis.com';

export interface PollNativeVideoTurnIdentifiers {
  conversationId: string;
  requestId: string;
  responseId?: string | null | undefined;
  clientInstanceId?: string | undefined;
}
export interface PollNativeVideoTurnOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  origin?: string | undefined;
  connect?: typeof connectHttp2 | undefined;
}

/** Bounded unary HTTP/2 gRPC call to /assistant.mobile.robin.RobinService/GetConversationTurn. */
export async function pollNativeVideoTurn(
  accessToken: unknown,
  {
    conversationId,
    requestId,
    responseId,
    clientInstanceId,
  }: PollNativeVideoTurnIdentifiers,
  {
    signal,
    timeoutMs = 30_000,
    maxBytes = MAX_VIDEO_POLL_RESPONSE_BYTES,
    origin = ROBIN_ORIGIN,
    connect = connectHttp2,
  }: PollNativeVideoTurnOptions = {},
): Promise<DecodedConversationTurnVideos> {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token for video polling.', 503, {
      generationCommitted: true,
    });
  }
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Video generation polling was cancelled.', 499, {
      generationCommitted: true,
    });
  }
  const boundedTimeoutMs = Math.max(1, Math.min(Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 30_000, 60_000));
  const boundedMaxBytes = Math.max(1024, Math.min(Number.isFinite(maxBytes) ? Math.floor(maxBytes) : MAX_VIDEO_POLL_RESPONSE_BYTES, MAX_VIDEO_POLL_RESPONSE_BYTES));
  const payload = buildGetConversationTurnRequest({
    conversationId,
    requestId,
    responseId: responseId as string | undefined,
    clientMetadata: {
      clientType: 21,
      languageCode: 'en',
      interfaceLanguageCode: 'en',
      clientVersion: NATIVE_VERSION,
      clientInstanceId: clientInstanceId || crypto.randomUUID(),
      triggerType: 1,
      uiSource: 1,
      videoGenerationCapabilities: true,
    },
    generateMessageTree: true,
    temporaryChat: false,
  });

  const outcome = await sendUnaryGrpcRaw({
    origin,
    rpcPath: GET_CONVERSATION_TURN_RPC,
    accessToken,
    payload,
    timeoutMs: boundedTimeoutMs,
    maxMessageBytes: boundedMaxBytes,
    maxRawBytes: boundedMaxBytes,
    signal,
    connect,
    settleOnClose: true,
  });

  if (outcome.failure) {
    const extra = { generationCommitted: true, ...(outcome.cause !== undefined ? { cause: outcome.cause } : {}) };
    switch (outcome.failure) {
      case 'CANCELLED':
        return reject('REQUEST_CANCELLED', 'Video generation polling was cancelled.', 499, extra);
      case 'TIMEOUT':
        return reject('NATIVE_TURN_TIMEOUT', 'Timed out while polling video generation status.', 504, extra);
      case 'RESPONSE_TOO_LARGE':
        return reject('NATIVE_VIDEO_POLL_TOO_LARGE', 'GetConversationTurn response exceeded safety byte budget.', 502, extra);
      case 'MULTIPLE_FRAMES':
        return reject('NATIVE_VIDEO_RESPONSE_INVALID', 'Unary GetConversationTurn RPC returned multiple frames.', 502, extra);
      case 'INVALID_FRAME':
        return reject('NATIVE_VIDEO_RESPONSE_INVALID', 'Malformed or truncated gRPC frame in GetConversationTurn response.', 502, extra);
      default:
        return reject('NATIVE_UPSTREAM_UNAVAILABLE', 'Transient error while polling Google video generation status.', 503, extra);
    }
  }
  if (outcome.invalidStatus) {
    reject('NATIVE_VIDEO_RESPONSE_INVALID', 'GetConversationTurn returned invalid HTTP/gRPC status headers.', 502, {
      generationCommitted: true,
    });
  }

  const endErr = classifyNativeTurnEnd(
    { httpStatus: outcome.httpStatus, grpcStatus: outcome.grpcStatus, grpcMessage: outcome.grpcMessage },
    { signal, mediaLabel: 'video' },
  );
  if (endErr) {
    endErr.generationCommitted = true;
    throw endErr;
  }
  if (!outcome.frame) {
    reject('NATIVE_VIDEO_POLL_EMPTY', 'Upstream returned an empty GetConversationTurn response.', 502, {
      generationCommitted: true,
    });
  }
  return decodeConversationTurnVideosDetailed(outcome.frame);
}

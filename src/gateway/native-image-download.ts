/** Generated-image download for native image generation.
 * Split from native-image-generation.ts: this module owns strict Google
 * URL validation and the bounded streaming download with magic-byte checks.
 */
import { parse, lengthDelimited as message, varintField } from '../../native-wire/protobuf.ts';
import {
  buildRequestMetadata,
  imageDownloadTicket,
  NATIVE_VERSION,
  type GeneratedImage,
} from '../../native-wire/robin-current.ts';
import {
  decodeImageBytes,
  SUPPORTED_IMAGE_MIMES,
} from '../image-input.ts';
import type { DecodedImageBytes } from '../image-input.ts';
import type { connectHttp2, ProxyFetchImpl } from './outbound-proxy.ts';
import { fetchBoundedMediaBytes, parseStrictGoogleHttpsUrl, validateDownloadHttpResponse } from './contribution-media-download.ts';
import { assertAccessToken, clampPositiveInt, errorField, rejectMediaError } from './native-media-errors.ts';
import { ROBIN_ORIGIN, sendUnaryGrpcRaw } from './unary-grpc-transport.ts';
import { fault } from './oauth-client-defaults.ts';

function rejectDownload(code: string, message: string, status: number = 502, extra: Record<string, unknown> = {}): never {
  rejectMediaError(code, message, status, { generationCommitted: true, ...extra });
}

export const MAX_GENERATED_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;

const GENERATED_IMAGE_PATH_RE = /^\/gg-dl\/[A-Za-z0-9_-]{16,1024}(?:=[A-Za-z0-9_-]{1,32})?$/;
const GENERATED_THUMBNAIL_PATH_RE = /^\/(?:gg-dl|gg)\/[A-Za-z0-9_-]{16,1024}(?:=[A-Za-z0-9_-]{1,32})?$/;
const ALLOWED_GENERATED_MIMES = new Set(SUPPORTED_IMAGE_MIMES);

/** 输入：上游图片 URL；输出：规范化下载 URL；行为：严格 Google 域名/路径校验。 */
export function validateGeneratedImageUrl(rawUrl: unknown, { allowGgPath = false }: { allowGgPath?: boolean | undefined } = {}): string {
  const parsed = parseStrictGoogleHttpsUrl(rawUrl, {
    maxLength: 2048,
    hostname: 'lh3.googleusercontent.com',
    errorCode: 'UNSAFE_GENERATED_IMAGE_URL',
    mediaLabel: 'image',
  });
  const pathRe = allowGgPath ? GENERATED_THUMBNAIL_PATH_RE : GENERATED_IMAGE_PATH_RE;
  if (parsed.search !== '' || !pathRe.test(parsed.pathname)) {
    rejectDownload('UNSAFE_GENERATED_IMAGE_URL', 'Upstream generated image URL failed strict Google origin verification.');
  }
  const fullPath = parsed.pathname.includes('=') ? parsed.pathname : `${parsed.pathname}=s0`;
  return `https://lh3.googleusercontent.com${fullPath}`;
}

const DOWNLOAD_GENERATED_IMAGE_RPC = '/assistant.mobile.robin.RobinService/DownloadGeneratedImage';

// ProcessQuery can serve a 1K preview even on Pro. Redeem the same asset's
// opaque ticket, never regenerate or use an unvalidated alternate URL.
async function resolveImageDownload(
  token: string,
  ticket: Buffer,
  { signal, timeoutMs, connect }: {
    signal?: AbortSignal | null | undefined;
    timeoutMs: number;
    connect?: typeof connectHttp2 | undefined;
  },
): Promise<{ source: string; url?: string }> {
  const request = Buffer.concat([
    message(1, ticket),
    message(2, buildRequestMetadata({
      clientType: 21,
      clientVersion: NATIVE_VERSION,
      uiSource: 1,
      languageCode: 'en',
      interfaceLanguageCode: 'en',
      imageGenerationCapabilities: true,
    })),
    varintField(3, 1), // isTemporaryChat: match the original image turn
  ]);
  const outcome = await sendUnaryGrpcRaw({
    origin: ROBIN_ORIGIN,
    rpcPath: DOWNLOAD_GENERATED_IMAGE_RPC,
    accessToken: token,
    payload: request,
    timeoutMs: Math.max(1, Math.min(15_000, timeoutMs)),
    maxMessageBytes: 64 * 1024,
    maxRawBytes: 64 * 1024,
    signal,
    ...(connect ? { connect } : {}),
  });
  if (signal?.aborted) {
    rejectDownload('REQUEST_CANCELLED', 'Image download was cancelled.', 499);
  }
  const authRejected =
    outcome.httpStatus === 401 ||
    outcome.httpStatus === 403 ||
    outcome.grpcStatus === 7 ||
    outcome.grpcStatus === 16;
  if (authRejected) {
    throw Object.assign(fault('GENERATED_IMAGE_DOWNLOAD_AUTH', 502), { generationCommitted: true });
  }
  if (outcome.failure || outcome.invalidStatus || outcome.httpStatus !== 200 || outcome.grpcStatus !== 0 || !outcome.frame) {
    // Quality is an account-tier constraint. An unavailable upscale must not
    // destroy a valid generation. Only fall back to this turn's validated preview.
    const status =
      typeof outcome.grpcStatus === 'number' && Number.isInteger(outcome.grpcStatus) && outcome.grpcStatus >= 1 && outcome.grpcStatus <= 16
        ? `grpc-${String(outcome.grpcStatus)}`
        : typeof outcome.httpStatus === 'number' && Number.isInteger(outcome.httpStatus) && outcome.httpStatus >= 400 && outcome.httpStatus <= 599
          ? `http-${String(outcome.httpStatus)}`
          : 'unavailable';
    return { source: `preview-${status}` };
  }
  const fields = parse(outcome.frame);
  const urls = fields.filter((f) => f.number === 1);
  const skipped = fields.filter((f) => f.number === 3);
  if (skipped.length > 1 || skipped.some((f) => f.wire !== 0 || f.payload.length !== 1 || (f.payload[0] ?? 0) > 1)) {
    throw Object.assign(fault('GENERATED_IMAGE_DOWNLOAD_FAILED', 502), { generationCommitted: true });
  }
  if (skipped[0]?.payload[0] === 1) return { source: 'preview-resource-exhausted' };
  if (!urls.length) return { source: 'preview-no-url' };
  const firstUrl = urls[0];
  if (urls.length !== 1 || !firstUrl || firstUrl.wire !== 2 || firstUrl.payload.length > 2048) {
    throw Object.assign(fault('GENERATED_IMAGE_DOWNLOAD_FAILED', 502), { generationCommitted: true });
  }
  return { source: 'download-rpc', url: validateGeneratedImageUrl(firstUrl.payload.toString('utf8')) };
}

/** 输入：图片 URL/令牌/上限；输出：解码后图片字节；行为：流式限长且不跟随重定向。 */
export interface DownloadedGeneratedImage {
  data: Buffer;
  mimeType: string;
  width: number;
  height: number;
  downloadSource?: string | undefined;
}
export interface DownloadGeneratedImageOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  allowGgPath?: boolean | undefined;
  asset?: GeneratedImage | undefined;
  quality?: string | undefined;
  connect?: typeof connectHttp2 | undefined;
  fetchImpl?: ProxyFetchImpl | undefined;
}
export async function downloadGeneratedImage(
  rawUrl: unknown,
  accessToken: unknown,
  {
    signal,
    timeoutMs = DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_IMAGE_BYTES,
    allowGgPath = false,
    asset,
    quality = 'standard',
    connect,
    fetchImpl = fetch,
  }: DownloadGeneratedImageOptions = {},
): Promise<DownloadedGeneratedImage> {
  assertAccessToken(accessToken, 'Missing OAuth access token for generated image download.');
  let targetUrl = validateGeneratedImageUrl(rawUrl, { allowGgPath });
  if (signal?.aborted) {
    rejectDownload('REQUEST_CANCELLED', 'Image download was cancelled.', 499);
  }
  const boundedTimeoutMs = Math.max(1, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS);
  const boundedMaxBytes = clampPositiveInt(maxBytes, MAX_GENERATED_IMAGE_BYTES);

  let downloadSource = 'direct';
  if (asset && !allowGgPath && quality !== 'standard' && Math.max(asset.width || 0, asset.height || 0) < 2048) {
    const ticket = imageDownloadTicket(asset);
    const fullSize = ticket
      ? await resolveImageDownload(accessToken, ticket, {
          signal,
          timeoutMs: Math.max(1, Math.floor(boundedTimeoutMs / 2)),
          connect,
        })
      : { source: 'preview-no-ticket' };
    downloadSource = fullSize.source;
    if (fullSize.url) targetUrl = fullSize.url;
  }

  let rawCt = '';
  const { bytes } = await fetchBoundedMediaBytes({
    targetUrl,
    accessToken,
    accept: SUPPORTED_IMAGE_MIMES.join(', '),
    maxBytes: boundedMaxBytes,
    timeoutMs: boundedTimeoutMs,
    timeoutMessage: 'Generated image download timed out',
    signal,
    fetchImpl,
    validateResponse: response => {
      rawCt = validateDownloadHttpResponse(response, {
        itemLabel: 'image',
        maxBytes: boundedMaxBytes,
        authCode: 'GENERATED_IMAGE_DOWNLOAD_AUTH',
        failedCode: 'GENERATED_IMAGE_DOWNLOAD_FAILED',
        tooLargeCode: 'GENERATED_IMAGE_TOO_LARGE',
        trimContentLength: false,
        invalidContentLengthCode: 'GENERATED_IMAGE_TOO_LARGE',
      });
      if (rawCt && !ALLOWED_GENERATED_MIMES.has(rawCt)) {
        rejectDownload('UNSUPPORTED_IMAGE_FORMAT', `Upstream returned unsupported image MIME type (${rawCt}).`);
      }
    },
    onNoStream: () => rejectDownload('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Upstream generated image response did not expose a readable stream.'),
    onTooLarge: () => rejectDownload('GENERATED_IMAGE_TOO_LARGE', `Generated image exceeds the ${String(boundedMaxBytes)}-byte safety limit.`),
    onError: (err, { timedOut }) => {
      if (errorField(err, 'code') && errorField(err, 'status')) throw err;
      if (signal?.aborted) rejectDownload('REQUEST_CANCELLED', 'Image download was cancelled.', 499);
      if (timedOut) rejectDownload('GENERATED_IMAGE_DOWNLOAD_TIMEOUT', 'Timed out downloading generated image from Google.', 504);
      return rejectDownload('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Failed to download generated image from Google.');
    },
  });

  if (bytes.length === 0) {
    rejectDownload('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Upstream returned an empty generated image payload.');
  }
  let decoded!: DecodedImageBytes;
  try {
    decoded = decodeImageBytes(bytes, (rawCt || undefined) as string, boundedMaxBytes);
  } catch (err) {
    if (errorField(err, 'code') === 'IMAGE_TOO_LARGE') {
      rejectDownload('GENERATED_IMAGE_TOO_LARGE', `Generated image exceeds the ${String(boundedMaxBytes)}-byte safety limit.`);
    }
    rejectDownload('UNSUPPORTED_IMAGE_FORMAT', 'Downloaded generated image failed magic-byte/header validation.');
  }
  return {
    data: decoded.data,
    mimeType: decoded.mimeType,
    width: decoded.width,
    height: decoded.height,
    ...(asset ? { downloadSource } : {}),
  };
}

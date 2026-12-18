import type { connectHttp2 } from './outbound-proxy.ts';
import { callUnaryGrpc } from './unary-grpc-transport.ts';
import type { UnaryGrpcError, UnaryGrpcResult } from './unary-grpc-transport.ts';
// GetUserStatusResponse.user_subscription_tier (wire field 21) uses the native UserSubscriptionTier enum.
// Requires RequestMetadata.clientCapabilities (field 6.2) with CapabilityType.ENABLE_USER_SUBSCRIPTION_TIER (529).
// GetUsageInfo.user_tier (field 2) is unreliable on upstream (reports TIER1 even for Free accounts).
import { parse, lengthDelimited } from '../../native-wire/protobuf.ts';
import { buildRequestMetadata } from '../../native-wire/robin-current.ts';
import { fault } from './oauth-client-defaults.ts';
export const SUBSCRIPTION_FIELDS = Object.freeze({ nativeTier: 21, isForced: 29 });
const TIERS: Readonly<Record<number, string>> = Object.freeze({ 1: 'free', 2: 'pro', 3: 'ultra', 4: 'plus', 5: 'ultra_neon' });
// Confirmed Free and Plus accounts are excluded from Neon and Carbon by default;
// Pro and Ultra accounts are eligible (actual entitlement is still verified upstream per account).
export const NEON_EXCLUDED_TIERS = Object.freeze(['free', 'plus']);
export const CARBON_EXCLUDED_TIERS = Object.freeze(['free', 'plus']);
const NEON_EXCLUDED_TIER_SET = new Set(NEON_EXCLUDED_TIERS);
const CARBON_EXCLUDED_TIER_SET = new Set(CARBON_EXCLUDED_TIERS);
/** 输入：任意档位值；输出：是否被 Neon 排除；行为：仅字符串精确匹配。 */
export const isNeonExcludedTier = (tier: unknown): boolean => typeof tier === 'string' && NEON_EXCLUDED_TIER_SET.has(tier);
export const isCarbonExcludedTier = (tier: unknown): boolean => typeof tier === 'string' && CARBON_EXCLUDED_TIER_SET.has(tier);
export const isModelExcludedForTier = (model: unknown, tier: unknown): boolean =>
  (model === 'gemini-neon' && isNeonExcludedTier(tier)) ||
  (model === 'gemini-carbon' && isCarbonExcludedTier(tier));
const NAMES: Readonly<Record<number, string>> = Object.freeze({ 0: 'TIER_UNSPECIFIED', 1: 'BASIC_USER', 2: 'TIER1', 3: 'TIER2', 4: 'LITE_USER', 5: 'TIER_NEON' });
const CODES = new Set(['SUBSCRIPTION_CREDENTIAL_REQUIRED', 'INVALID_SUBSCRIPTION_TIMEOUT', 'INVALID_SUBSCRIPTION_METADATA',
  'SUBSCRIPTION_CANCELLED', 'SUBSCRIPTION_TIMEOUT', 'SUBSCRIPTION_STREAM_RESET', 'SUBSCRIPTION_RATE_LIMITED',
  'SUBSCRIPTION_AUTH_REJECTED', 'SUBSCRIPTION_HTTP_REJECTED', 'SUBSCRIPTION_INVALID_STATUS', 'SUBSCRIPTION_PRECONDITION_REQUIRED',
  'SUBSCRIPTION_UPSTREAM_REJECTED', 'SUBSCRIPTION_CONNECTION_FAILED', 'SUBSCRIPTION_RESPONSE_TOO_LARGE',
  'SUBSCRIPTION_INVALID_RESPONSE', 'SUBSCRIPTION_STREAM_FAILED', 'SUBSCRIPTION_STREAM_CLOSED_EARLY',
  'SUBSCRIPTION_INCOMPLETE_RESPONSE', 'SUBSCRIPTION_FETCH_FAILED', 'OAUTH_REFRESH_FAILED', 'NATIVE_PERMISSION_OR_AUTH',
  'ACCOUNT_LOGIN_REQUIRED']);
const integer = (value: unknown): number | null => Number.isSafeInteger(value) && typeof value === 'number' && value >= 0 && value <= 0x7fffffff ? value : null;
const timestamp = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value); return Number.isFinite(ms) && ms >= 0 ? new Date(ms).toISOString() : null;
};
/** 输入：任意错误；输出：白名单订阅错误码；行为：未知归一为 FETCH_FAILED。 */
export const subscriptionFailureCode = (error: unknown): string => {
  if (typeof error !== 'object' || error === null) return 'SUBSCRIPTION_FETCH_FAILED';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && CODES.has(code) ? code : 'SUBSCRIPTION_FETCH_FAILED';
};
// Read-only GetUserStatus request with RequestMetadata (field 1) advertising ENABLE_USER_SUBSCRIPTION_TIER (529).
/** 输入：无；输出：GetUserStatus 请求体；行为：元数据声明订阅档位能力。 */
export const buildSubscriptionRequest = (): Buffer => lengthDelimited(
  1,
  buildRequestMetadata({
    clientType: 21,
    uiSource: 1,
    languageCode: 'en',
    interfaceLanguageCode: 'en',
    subscriptionTierCapability: true,
  }),
);
/** 输入：任意订阅载荷；输出：安全订阅摘要；行为：非官方来源字段不予采信。 */
export interface SafeSubscription {
  source: string;
  provider: string | null;
  rpc: string | null;
  status: string;
  tier: string;
  nativeTier: number | null;
  nativeTierName: string | null;
  nativeState: null;
  membershipStatus: string;
  isForced: boolean | null;
  updatedAt: string | null;
  lastAttemptAt: string | null;
  errorCode: string | null;
}
export function safeSubscription(input: unknown): SafeSubscription {
  const value: Record<string, unknown> = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const official = value.source === 'official' && value.provider === 'google-robin' && value.rpc === 'GetUserStatus';
  const nativeTier = official ? integer(value.nativeTier) : null;
  const tier = (nativeTier !== null ? TIERS[nativeTier] : undefined) ?? 'unknown';
  const isForced = official && typeof value.isForced === 'boolean' ? value.isForced : null;
  let status = typeof value.status === 'string' && ['unqueried', 'ok', 'missing', 'error'].includes(value.status) ? value.status : 'unqueried';
  if (status === 'ok' && (!official || tier === 'unknown')) status = 'missing';
  const nativeTierName = nativeTier === null ? null : (NAMES[nativeTier] ?? 'UNRECOGNIZED');
  return { source: official ? 'official' : 'unknown', provider: official ? 'google-robin' : null, rpc: official ? 'GetUserStatus' : null, status,
    tier, nativeTier, nativeTierName,
    // GetUserStatus does not establish billing/cancellation ownership details.
    nativeState: null, membershipStatus: 'unknown', isForced,
    updatedAt: timestamp(value.updatedAt), lastAttemptAt: timestamp(value.lastAttemptAt),
    errorCode: status === 'error' ? subscriptionFailureCode({ code: value.errorCode }) : null };
}
function decodeBoundedVarint(payload: Buffer, max: bigint = 0x7fffffffn): number {
  const lastByte = payload.at(-1);
  if (!payload.length || payload.length > 10 || (lastByte !== undefined && (lastByte & 128))) throw Error();
  let value = 0n, shift = 0n;
  for (const byte of payload) { value |= BigInt(byte & 127) << shift; shift += 7n; }
  if (value > max) throw Error();
  return Number(value);
}
/** 输入：任意载荷；输出：安全订阅摘要；行为：解码失败统一抛元数据错误。 */
export function decodeSubscription(payload: unknown): SafeSubscription {
  try {
    if (!Buffer.isBuffer(payload) || payload.length > 512 * 1024) throw Error();
    const fields = parse(payload); if (fields.length > 10000) throw Error();
    const found = fields.filter(field => field.number === SUBSCRIPTION_FIELDS.nativeTier);
    const foundField = found[0];
    if (found.length > 1 || (foundField && foundField.wire !== 0)) throw Error();
    const forced = fields.filter(field => field.number === SUBSCRIPTION_FIELDS.isForced);
    const forcedField = forced[0];
    if (forced.length > 1 || (forcedField && forcedField.wire !== 0)) throw Error();
    const nativeTier = foundField ? decodeBoundedVarint(foundField.payload) : null;
    const isForced = forcedField ? decodeBoundedVarint(forcedField.payload, 1n) === 1 : null;
    return safeSubscription({ source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: nativeTier !== null && TIERS[nativeTier] ? 'ok' : 'missing', nativeTier, isForced });
  } catch { throw fault('INVALID_SUBSCRIPTION_METADATA', 502); }
}

export const SUBSCRIPTION_ORIGIN = 'https://robinfrontend-pa.googleapis.com';
export const SUBSCRIPTION_RPC = '/assistant.mobile.robin.RobinService/GetUserStatus';

/** 输入：错误码与状态；输出：订阅传输错误；行为：仅作结算拒绝原因。 */
export type SubscriptionFailure = UnaryGrpcError;
export type SubscriptionTransportResult = UnaryGrpcResult;
export interface FetchGoogleSubscriptionOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
}

export function fetchGoogleSubscription(
  accessToken: string,
  { signal, timeoutMs = 10000, connect }: FetchGoogleSubscriptionOptions = {},
): Promise<SubscriptionTransportResult> {
  return callUnaryGrpc({
    origin: SUBSCRIPTION_ORIGIN,
    rpcPath: SUBSCRIPTION_RPC,
    accessToken,
    errorPrefix: 'SUBSCRIPTION',
    requestPayload: buildSubscriptionRequest,
    signal,
    timeoutMs,
    connect,
  });
}

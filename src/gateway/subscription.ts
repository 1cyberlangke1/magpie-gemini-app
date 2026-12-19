import { callUnaryGrpc, ROBIN_ORIGIN } from './unary-grpc-transport.ts';
import type { UnaryGrpcCallOptions, UnaryGrpcError, UnaryGrpcResult } from './unary-grpc-transport.ts';
// GetUserStatusResponse.user_subscription_tier (wire field 21) uses the native UserSubscriptionTier enum.
// Requires RequestMetadata.clientCapabilities (field 6.2) with CapabilityType.ENABLE_USER_SUBSCRIPTION_TIER (529).
// GetUsageInfo.user_tier (field 2) is unreliable on upstream (reports TIER1 even for Free accounts).
import { decodeBoundedVarint, findUniqueField, parse, lengthDelimited } from '../../native-wire/protobuf.ts';
import { buildRequestMetadata } from '../../native-wire/robin-current.ts';
import { canonicalModel } from '../openai-models.ts';
import { fault } from './oauth-client-defaults.ts';
export const SUBSCRIPTION_FIELDS = Object.freeze({ nativeTier: 21, isForced: 29, nativePromo: 33 });
const TIERS: Readonly<Record<number, string>> = Object.freeze({ 1: 'free', 2: 'pro', 3: 'ultra', 4: 'plus', 5: 'ultra_neon' });
const PROMOS: Readonly<Record<number, string>> = Object.freeze({ 1: 'student', 2: 'jio' });
// Confirmed Free and Plus accounts are excluded from Neon and Carbon by default;
// Pro and Ultra accounts are eligible (actual entitlement is still verified upstream per account).
const EXCLUDED_PREMIUM_TIERS = new Set(['free', 'plus']);
// Confirmed Free accounts cannot run full 256k/thinking-2 Helium (they use gemini-helium-low instead).
const EXCLUDED_HELIUM_TIERS = new Set(['free']);
export const isModelExcludedForTier = (model: unknown, tier: unknown): boolean => {
  if (typeof tier !== 'string') return false;
  const resolved = canonicalModel(model);
  if (resolved === 'gemini-neon' || resolved === 'gemini-carbon') return EXCLUDED_PREMIUM_TIERS.has(tier);
  if (resolved === 'gemini-helium') return EXCLUDED_HELIUM_TIERS.has(tier);
  return false;
};
const NAMES: Readonly<Record<number, string>> = Object.freeze({ 0: 'TIER_UNSPECIFIED', 1: 'BASIC_USER', 2: 'TIER1', 3: 'TIER2', 4: 'LITE_USER', 5: 'TIER_NEON' });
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
  nativePromo: number | null;
  promo: string | null;
  updatedAt: string | null;
  lastAttemptAt: string | null;
  errorCode: string | null;
}
/** 输入：任意载荷；输出：安全订阅摘要；行为：解码失败统一抛元数据错误。 */
export function decodeSubscription(payload: unknown): SafeSubscription {
  try {
    if (!Buffer.isBuffer(payload) || payload.length > 512 * 1024) throw Error();
    const fields = parse(payload); if (fields.length > 10000) throw Error();
    const reject = (): never => { throw Error(); };
    const foundField = findUniqueField(fields, SUBSCRIPTION_FIELDS.nativeTier, reject, 0);
    const forcedField = findUniqueField(fields, SUBSCRIPTION_FIELDS.isForced, reject, 0);
    const promoField = findUniqueField(fields, SUBSCRIPTION_FIELDS.nativePromo, reject, 0);
    const nativeTier = foundField ? decodeBoundedVarint(foundField.payload) : null;
    const isForced = forcedField ? decodeBoundedVarint(forcedField.payload, 1n) === 1 : null;
    const nativePromo = promoField ? decodeBoundedVarint(promoField.payload) : null;
    const promo = nativePromo !== null && nativePromo !== 0 ? (PROMOS[nativePromo] ?? 'unknown') : null;
    const tier = (nativeTier !== null ? TIERS[nativeTier] : undefined) ?? 'unknown';
    return {
      source: 'official', provider: 'google-robin', rpc: 'GetUserStatus',
      status: tier !== 'unknown' ? 'ok' : 'missing', tier, nativeTier,
      nativeTierName: nativeTier === null ? null : (NAMES[nativeTier] ?? 'UNRECOGNIZED'),
      nativeState: null, membershipStatus: 'unknown', isForced,
      nativePromo, promo,
      updatedAt: null, lastAttemptAt: null, errorCode: null,
    };
  } catch { throw fault('INVALID_SUBSCRIPTION_METADATA', 502); }
}

export const SUBSCRIPTION_ORIGIN = ROBIN_ORIGIN;
export const SUBSCRIPTION_RPC = '/assistant.mobile.robin.RobinService/GetUserStatus';

/** 输入：错误码与状态；输出：订阅传输错误；行为：仅作结算拒绝原因。 */
export type SubscriptionFailure = UnaryGrpcError;
export type SubscriptionTransportResult = UnaryGrpcResult;
export type FetchGoogleSubscriptionOptions = UnaryGrpcCallOptions;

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

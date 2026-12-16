import { MODEL_MODES, NATIVE_MODELS } from "../openai-contract.ts";
import { safeAccountError } from "./native-evidence.ts";
import { safeSubscription, isNeonExcludedTier, isCarbonExcludedTier } from "./subscription.ts";
export { NATIVE_MODELS as ACCOUNT_MODELS };

export interface ProviderStateRecord {
  state?: unknown;
  checkedAt?: unknown;
  mode?: unknown;
  attributionVerified?: unknown;
  upstreamHttpStatus?: unknown;
  grpcStatus?: unknown;
}

export interface ProviderAccountView {
  subscription?: { updatedAt?: unknown } | null | undefined;
  modelStates?: Record<string, { state?: unknown } | undefined> | undefined;
  providerStates?: Record<string, ProviderStateRecord | undefined> | undefined;
  lastError?: unknown;
}

export interface ProviderModelState {
  state: string;
  checkedAt: number | null;
  mode?: number | null | undefined;
  errorCode?: string | null | undefined;
  scope?: string | undefined;
  upstreamHttpStatus?: number | undefined;
  grpcStatus?: number | undefined;
  attributionVerified?: boolean | undefined;
}

interface ProviderRejectionErrorView {
  nativeEvidence?: { upstreamHttpStatus?: unknown; grpcStatus?: unknown; wireEnded?: unknown } | null | undefined;
  at?: unknown;
}

const MODEL_MODE_BY_ID: Readonly<Record<string, number>> = MODEL_MODES;
const NATIVE_MODEL_IDS: readonly string[] = NATIVE_MODELS;

export const hasHydrogenAttribution = (value: unknown): boolean =>
  typeof value === "string" && /\bhydrogen\b/i.test(value);
export const hasNeonAttribution = (value: unknown): boolean =>
  typeof value === "string" && /\bneon\b/i.test(value);
export const hasCarbonAttribution = (value: unknown): boolean =>
  typeof value === "string" && /\bcarbon\b/i.test(value);
export function isConfirmedFreeSubscription(account: ProviderAccountView | null | undefined): boolean {
  const sub = safeSubscription(account?.subscription);
  return (
    sub.source === "official" &&
    sub.rpc === "GetUserStatus" &&
    sub.status === "ok" &&
    sub.tier === "free"
  );
}
export function isConfirmedNeonExcludedSubscription(account: ProviderAccountView | null | undefined): boolean {
  const sub = safeSubscription(account?.subscription);
  return (
    sub.source === "official" &&
    sub.rpc === "GetUserStatus" &&
    sub.status === "ok" &&
    isNeonExcludedTier(sub.tier)
  );
}
export function isConfirmedCarbonExcludedSubscription(account: ProviderAccountView | null | undefined): boolean {
  const sub = safeSubscription(account?.subscription);
  return (
    sub.source === "official" &&
    sub.rpc === "GetUserStatus" &&
    sub.status === "ok" &&
    isCarbonExcludedTier(sub.tier)
  );
}
// Plan-gated models: routed only after a verified turn newer than the confirmed plan snapshot.
const isPlanGatedModel = (account: ProviderAccountView | null | undefined, model: string): boolean =>
  (model === "gemini-neon" && isConfirmedNeonExcludedSubscription(account)) ||
  (model === "gemini-carbon" && isConfirmedCarbonExcludedSubscription(account));
export function modelRoutingAllowed(account: ProviderAccountView | null | undefined, model: string): boolean {
  if (isPlanGatedModel(account, model)) {
    const state = account?.modelStates?.[model] ?? modelState(account, model);
    return state.state === "verified";
  }
  return true;
}
const requiresAttribution = (model: string): boolean =>
  model === "gemini-hydrogen" || model === "gemini-neon" || model === "gemini-carbon";
const hasExpectedAttribution = (model: string, value: unknown): boolean =>
  model === "gemini-hydrogen"
    ? hasHydrogenAttribution(value)
    : model === "gemini-neon"
      ? hasNeonAttribution(value)
      : model === "gemini-carbon"
        ? hasCarbonAttribution(value)
        : true;
const time = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 8640000000000000;
const unchecked = (): ProviderModelState => ({
  state: "unverified",
  checkedAt: null,
  mode: null,
  errorCode: null,
});

// A server precondition rejection is not an OAuth login failure or a transient outage.
export function isProviderRejection(error: ProviderRejectionErrorView | null | undefined): boolean {
  const e = error?.nativeEvidence;
  return (
    e?.upstreamHttpStatus === 200 &&
    e.grpcStatus === 9 &&
    e.wireEnded === true
  );
}
export function modelState(account: ProviderAccountView | null | undefined, model: string): ProviderModelState {
  const value = account?.providerStates?.[model];
  const prior = safeAccountError(account?.lastError);
  if (value?.state === "unverified") return unchecked();
  if (
    value?.state === "verified" &&
    time(value.checkedAt) &&
    typeof value.mode === "number" &&
    value.mode === MODEL_MODE_BY_ID[model] &&
    (!requiresAttribution(model) || value.attributionVerified === true)
  ) {
    if (
      prior?.code === "MODEL_DOWNGRADE_REJECTED" &&
      prior.model === model &&
      time(prior.at) &&
      prior.at >= value.checkedAt
    ) {
      return unchecked();
    }
    if (isPlanGatedModel(account, model)) {
      const subAt = Date.parse((account?.subscription?.updatedAt as string | undefined) || "");
      if (!Number.isFinite(subAt) || subAt >= value.checkedAt) {
        return unchecked();
      }
    }
    return {
      state: "verified",
      checkedAt: value.checkedAt,
      mode: value.mode,
      errorCode: null,
    };
  }
  if (
    value?.state === "rejected" &&
    time(value.checkedAt) &&
    value.upstreamHttpStatus === 200 &&
    value.grpcStatus === 9
  )
    return {
      state: "rejected",
      checkedAt: value.checkedAt,
      mode: null,
      errorCode: "NATIVE_PRECONDITION_REQUIRED",
    };
  // Migrate prior observed failures without requesting Google or pretending they succeeded.
  if (
    prior &&
    (!prior.model || prior.model === model) &&
    isProviderRejection(prior)
  )
    return {
      state: prior.model ? "rejected" : "blocked",
      checkedAt: prior.at,
      mode: null,
      errorCode: "NATIVE_PRECONDITION_REQUIRED",
      scope: prior.model ? "model" : "account",
    };
  return unchecked();
}
export function modelStates(account: ProviderAccountView | null | undefined): Record<string, ProviderModelState> {
  return Object.fromEntries(
    NATIVE_MODEL_IDS.map((model) => [model, modelState(account, model)]),
  );
}

export interface VerifiedTurnResultView {
  model?: unknown;
  resolvedModeCategory?: unknown;
  attribution?: unknown;
}

export function verifiedState(model: string, result: VerifiedTurnResultView | null | undefined, now = Date.now()): ProviderModelState | null {
  if (
    !NATIVE_MODEL_IDS.includes(model) ||
    result?.model !== model ||
    result.resolvedModeCategory !== MODEL_MODE_BY_ID[model] ||
    (requiresAttribution(model) && !hasExpectedAttribution(model, result.attribution))
  )
    return null;
  return {
    state: "verified",
    checkedAt: now,
    mode: result.resolvedModeCategory as number,
    ...(requiresAttribution(model) ? { attributionVerified: true } : {}),
  };
}
export function rejectedState(error: ProviderRejectionErrorView): ProviderModelState | null {
  if (!isProviderRejection(error)) return null;
  return {
    state: "rejected",
    checkedAt: error.at as number,
    upstreamHttpStatus: 200,
    grpcStatus: 9,
  };
}

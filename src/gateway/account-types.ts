// Shared structural types for the Accounts registry (input: stored records and
// OAuth/token payloads; output: typed views consumed by pool/app/tests).
import type { ProviderModelState, VerifiedTurnResultView } from './provider-state.ts';
import type { safeQuota } from './quota.ts';
import type { safeSubscription } from './subscription.ts';
import type { safeTerms } from './terms.ts';
import type { safeAccountError } from './native-evidence.ts';

export type QuotaView = ReturnType<typeof safeQuota>;
export type SubscriptionView = ReturnType<typeof safeSubscription>;
export type TermsView = ReturnType<typeof safeTerms>;
export type SafeAccountErrorView = ReturnType<typeof safeAccountError>;

export interface OAuthConfigView {
  clientId: string;
  clientSecret: string;
  scopes: string[];
  refreshScopes: unknown;
  nativeLoopback: boolean;
  redirectHost: string;
  listenHost: string;
  port: number;
  forceConsent: boolean;
}

export interface LoginTokensView {
  accessToken?: unknown;
  refreshToken?: unknown;
  expiresInSeconds?: unknown;
  [key: string]: unknown;
}

export interface LoginHandleView {
  authorizationUrl: string;
  done: Promise<LoginTokensView>;
  close: () => void;
  completeCallbackUrl?: ((url: string) => Promise<unknown>) | null | undefined;
  [key: string]: unknown;
}

export interface IdentityView {
  email: string;
  subject: string;
  [key: string]: unknown;
}

export interface ProviderSuccessResultView extends VerifiedTurnResultView {
  quotaObservation?: { source?: unknown; status?: unknown; [key: string]: unknown } | null | undefined;
}

export interface LoginFlow {
  status: string;
  phase: string;
  acceptTerms: boolean;
  targetAccountId: string | null;
  termsStatus: string;
  expiresAt: number;
  close: () => void;
  completeCallbackUrl: ((url: string) => Promise<unknown>) | null;
  callbackSubmitted: boolean;
  termsController: AbortController;
  accountId?: string | undefined;
  errorCode?: string | undefined;
  termsEvidence?: unknown;
}

export interface SingleFlightEntry<T> {
  controller: AbortController;
  waiters: number;
  task: Promise<T>;
}

export interface AccessTokenEntry {
  token: string;
  expiresAt: number;
}

export type QuotaRefreshResult = QuotaView & {
  refreshSkippedReason?: string | undefined;
};

export interface TermsAcceptResultView {
  status?: unknown;
  acceptedAt?: unknown;
  version?: unknown;
  legacyVersion?: unknown;
  versionResponseSha256?: unknown;
  [key: string]: unknown;
}

export type LoginFn = (config: OAuthConfigView) => Promise<LoginHandleView>;
export type RefreshTokenFn = (config: OAuthConfigView, refreshToken: string, options: { signal: AbortSignal }) => Promise<LoginTokensView>;
export type IdentifyFn = (input: unknown, options: { signal: AbortSignal }) => Promise<unknown>;
export type QuotaFetchFn = (token: string, options: { signal: AbortSignal }) => Promise<{ payload: unknown; observedAt?: unknown }>;
export type SubscriptionFetchFn = (token: string, options: { signal: AbortSignal }) => Promise<{ payload: unknown; observedAt?: unknown }>;
export type TermsAcceptFn = (
  token: string,
  options: { signal: AbortSignal; now: () => number; beforeAccept: () => void },
) => Promise<TermsAcceptResultView>;

export interface AccountsOptions {
  login?: LoginFn | undefined;
  refresh?: RefreshTokenFn | undefined;
  identify?: IdentifyFn | undefined;
  callbackPort?: number | undefined;
  callbackHost?: string | undefined;
  onChange?: ((action: string, accountId: string) => void) | undefined;
  quotaFetch?: QuotaFetchFn | undefined;
  subscriptionFetch?: SubscriptionFetchFn | undefined;
  termsAccept?: TermsAcceptFn | undefined;
  termsTimeoutMs?: number | undefined;
  refreshRetryDelayMs?: number | undefined;
  now?: (() => number) | undefined;
}

export interface AccountListView {
  id: string;
  label: string | undefined;
  enabled: boolean | undefined;
  status: string;
  authenticationStatus: string;
  modelStates: Record<string, ProviderModelState>;
  createdAt: number | undefined;
  quota: QuotaView;
  subscription: SubscriptionView;
  terms: TermsView;
  lastError?: SafeAccountErrorView | undefined;
  [key: string]: unknown;
}

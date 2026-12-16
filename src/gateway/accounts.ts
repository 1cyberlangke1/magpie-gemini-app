import { acceptGoogleMainTerms, termsFailureCode, safeTerms, safeTermsEvidence } from "./terms.ts";
import { fetchGoogleUsageInfo } from "./quota-transport.ts";
import { decodeUsageInfo, safeQuota, quotaFailureCode, mergeQuotaObservation } from "./quota.ts";
import { fetchGoogleSubscription } from "./subscription-transport.ts";
import { decodeSubscription, safeSubscription, subscriptionFailureCode } from "./subscription.ts";
import crypto from "node:crypto";
import {
  startLoopbackLogin,
  refreshNativeCredential,
} from "../../native-wire/oauth-loopback.ts";
import { fault } from "./state.ts";
import { ensureConnectAttemptTimeout } from "./native-transport.ts";
import { identifyGoogleAccount } from "./oauth-identity.ts";
import { safeAccountError } from "./native-evidence.ts";
import {
  rejectedState,
  verifiedState,
} from "./provider-state.ts";
import type { StateStore, StoredAccountRecord } from "./state.ts";
import { toAccountListView } from './account-list-view.ts';
import { checkedIdentity as checkedIdentityView } from './account-identity.ts';
import { trackBackgroundTask, raceWithShutdown, awaitSingleFlight as awaitSingleFlightShared } from './account-concurrency.ts';
import { bestEffort } from '../best-effort.ts';
import type {
  AccountsOptions,
  AccessTokenEntry,
  AccountListView,
  IdentityView,
  LoginFlow,
  LoginHandleView,
  OAuthConfigView,
  ProviderSuccessResultView,
  QuotaFetchFn,
  QuotaRefreshResult,
  RefreshTokenFn,
  SingleFlightEntry,
  SubscriptionFetchFn,
  SubscriptionView,
  TermsAcceptFn,
  TermsView,
  LoginFn,
  IdentifyFn,
} from './account-types.ts';

export type {
  AccountsOptions,
  AccessTokenEntry,
  AccountListView,
  IdentityView,
  LoginFlow,
  LoginHandleView,
  LoginTokensView,
  OAuthConfigView,
  ProviderSuccessResultView,
  QuotaRefreshResult,
  SingleFlightEntry,
  TermsAcceptResultView,
  TermsView,
} from './account-types.ts';

function errorFieldOf(error: unknown, key: string): unknown {
  return typeof error === 'object' && error !== null ? (error as Record<string, unknown>)[key] : undefined;
}

ensureConnectAttemptTimeout();
export class Accounts {
  readonly store: StateStore;
  readonly login: LoginFn;
  readonly refresh: RefreshTokenFn;
  readonly identify: IdentifyFn;
  readonly callbackPort: number;
  readonly callbackHost: string;
  readonly onChange: (action: string, accountId: string) => void;
  readonly quotaFetch: QuotaFetchFn;
  readonly subscriptionFetch: SubscriptionFetchFn;
  readonly termsAccept: TermsAcceptFn;
  readonly termsTimeoutMs: number;
  readonly refreshRetryDelayMs: number;
  readonly now: () => number;
  readonly subscriptionPending = new Map<string, Promise<SubscriptionView>>();
  readonly subscriptionAttempts = new Map<string, number>();
  readonly subscriptionControllers = new Map<string, AbortController>();
  subscriptionClosed: boolean;
  readonly termsPending = new Map<string, Promise<TermsView>>();
  readonly termsControllers = new Map<string, AbortController>();
  termsClosed: boolean;
  readonly quotaPending = new Map<string, Promise<QuotaRefreshResult>>();
  readonly quotaAttempts = new Map<string, number>();
  readonly quotaControllers = new Map<string, AbortController>();
  quotaClosed: boolean;
  readonly access = new Map<string, AccessTokenEntry>();
  readonly pending = new Map<string, Promise<string>>();
  readonly flows = new Map<string, LoginFlow>();
  loginStarting: boolean;
  closed: boolean;
  readonly shutdownController = new AbortController();
  readonly backgroundTasks = new Set<Promise<unknown>>();

  #termsEntries = new Map<string, SingleFlightEntry<TermsView>>();
  #quotaEntries = new Map<string, SingleFlightEntry<QuotaRefreshResult>>();
  #subscriptionEntries = new Map<string, SingleFlightEntry<SubscriptionView>>();

  constructor(
    store: StateStore,
    {
      login = startLoopbackLogin as unknown as LoginFn,
      refresh = refreshNativeCredential as unknown as RefreshTokenFn,
      identify = identifyGoogleAccount as IdentifyFn,
      callbackPort = 18765,
      callbackHost = "127.0.0.1",
      onChange = () => {},
      quotaFetch = fetchGoogleUsageInfo,
      subscriptionFetch = fetchGoogleSubscription,
      termsAccept = acceptGoogleMainTerms,
      termsTimeoutMs = 35000,
      refreshRetryDelayMs = 150,
      now = () => Date.now(),
    }: AccountsOptions = {},
  ) {
    this.store = store;
    ensureConnectAttemptTimeout();
    this.login = login;
    this.refresh = refresh;
    this.identify = identify;
    this.callbackPort = callbackPort;
    this.callbackHost = callbackHost;
    this.onChange = onChange;
    this.quotaFetch = quotaFetch;
    this.subscriptionFetch = subscriptionFetch;
    this.subscriptionClosed = false;
    this.termsAccept = termsAccept;
    if (!Number.isSafeInteger(termsTimeoutMs) || termsTimeoutMs < 1 || termsTimeoutMs > 35000) throw new TypeError('Invalid terms timeout');
    this.termsTimeoutMs = termsTimeoutMs;
    if (!Number.isSafeInteger(refreshRetryDelayMs) || refreshRetryDelayMs < 0 || refreshRetryDelayMs > 5000) throw new TypeError('Invalid refresh retry delay');
    this.refreshRetryDelayMs = refreshRetryDelayMs;
    this.termsClosed = false;
    this.now = now;
    this.quotaClosed = false;
    this.loginStarting = false;
    this.closed = false;
  }
  #trackBackground<T>(promise: Promise<T>): Promise<T> {
    return trackBackgroundTask(this.backgroundTasks, promise);
  }
  #raceShutdown<T>(promise: Promise<T>, cancelError: () => Error = () => fault("REQUEST_CANCELLED", 499), extraSignal: AbortSignal | null = null): Promise<T> {
    if (this.closed) {
      Promise.resolve(promise).catch(() => {});
      return Promise.reject(cancelError());
    }
    return raceWithShutdown(promise, this.shutdownController.signal, cancelError, extraSignal);
  }
  #awaitSingleFlight<T>(entry: SingleFlightEntry<T>, signal: AbortSignal | null | undefined, cancelCode: string): Promise<T> {
    return awaitSingleFlightShared(entry, signal, cancelCode);
  }
  config(): OAuthConfigView {
    const p = this.store.data.profile;
    if (!p) throw fault("OAUTH_PROFILE_REQUIRED", 409);
    return {
      clientId: p.clientId,
      clientSecret: p.clientSecret,
      scopes: ["https://www.googleapis.com/auth/flexible-api"],
      refreshScopes: p.scopes,
      nativeLoopback: true,
      redirectHost: "localhost",
      listenHost: this.callbackHost,
      port: this.callbackPort,
      forceConsent: true,
    };
  }
  list(): AccountListView[] {
    return this.store.data.accounts.map(toAccountListView);
  }
  record(id: string): StoredAccountRecord {
    const r = this.store.data.accounts.find((a) => a.id === id);
    if (!r) throw fault("ACCOUNT_NOT_FOUND", 404);
    return r;
  }
  recordUpstreamError(id: string, value: unknown): void {
    if (this.closed) return;
    const error = safeAccountError(value);
    if (!error) return;
    const account = this.record(id),
      previous = {
        lastError: account.lastError,
        providerStates: account.providerStates,
      };
    account.lastError = error;
    const rejection = rejectedState(error);
    const errorModel = (error as { model?: unknown }).model;
    if (rejection && typeof errorModel === 'string')
      account.providerStates = {
        ...account.providerStates,
        [errorModel]: rejection,
      };
    else if (
      error.code === "MODEL_DOWNGRADE_REJECTED" &&
      typeof errorModel === 'string' &&
      (account.providerStates?.[errorModel] as { state?: unknown } | undefined)?.state === "verified"
    )
      account.providerStates = {
        ...account.providerStates,
        [errorModel]: { state: "unverified" },
      };
    try {
      this.store.save();
    } catch (failure) {
      account.lastError = previous.lastError;
      account.providerStates = previous.providerStates;
      throw failure;
    }
  }
  recordProviderSuccess(id: string, model: string, result: ProviderSuccessResultView): boolean {
    if (this.closed) return false;
    const state = verifiedState(model, result);
    if (!state) return false;
    const account = this.record(id), previous = { providerStates: account.providerStates, quota: account.quota };
    account.providerStates = { ...account.providerStates, [model]: state };
    const observation = result.quotaObservation;
    if (observation && observation.source === "official" && observation.status === "ok") {
      const clean = safeQuota({ ...observation, observedModel: model });
      if (clean.budgets.length || clean.refills.length || clean.usageRows.length) account.quota = mergeQuotaObservation(account.quota, clean);
    }
    try { this.store.save(); }
    catch (error) { account.providerStates = previous.providerStates; account.quota = previous.quota; throw error; }
    return true;
  }
  private isClosed(): boolean { return this.closed; }
  private isTermsClosed(): boolean { return this.termsClosed; }
  private isQuotaClosed(): boolean { return this.quotaClosed; }
  private isSubscriptionClosed(): boolean { return this.subscriptionClosed; }

  async beginLogin(label: unknown, { acceptTerms = false, accountId }: { acceptTerms?: boolean | undefined; accountId?: string | undefined } = {}): Promise<{ flowId: string; authorizationUrl: string; expiresAt: number; acceptTerms: boolean }> {
    if (typeof acceptTerms !== 'boolean') throw fault('INVALID_TOS_CONSENT');
    if (this.isClosed()) throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    if (
      label !== undefined &&
      (typeof label !== "string" || !label.trim() || label.length > 80)
    )
      throw fault("INVALID_ACCOUNT_LABEL");
    let targetAccountId = null;
    if (accountId !== undefined) {
      if (typeof accountId !== "string" || !accountId.trim() || accountId.length > 128) {
        throw fault("INVALID_ACCOUNT_ID");
      }
      this.record(accountId);
      targetAccountId = accountId;
    }
    if (
      this.loginStarting ||
      [...this.flows.values()].some((v) => v.status === "pending")
    )
      throw fault("LOGIN_ALREADY_PENDING", 409);
    const config = this.config();
    this.loginStarting = true;
    let login: LoginHandleView;
    try {
      login = await this.login(config);
    } catch {
      throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    } finally {
      this.loginStarting = false;
    }
    if (this.isClosed()) {
      const loginHandle = login;
      bestEffort(() => { loginHandle.close(); });
      throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    }
    const id = crypto.randomUUID(),
      expiresAt = Date.now() + 10 * 60000,
      controller: LoginFlow = {
        status: "pending",
        phase: "oauth",
        acceptTerms,
        targetAccountId,
        termsStatus: "unknown",
        expiresAt,
        close: login.close,
        completeCallbackUrl: typeof login.completeCallbackUrl === "function" ? login.completeCallbackUrl : null,
        callbackSubmitted: false,
        termsController: new AbortController(),
      };
    const isPending = (): boolean => controller.status === "pending";
    for (const [key, v] of this.flows)
      if (v.status !== "pending") this.flows.delete(key);
    this.flows.set(id, controller);
    const flowTask = this.#raceShutdown(
      login.done,
      () => fault("OAUTH_LOGIN_FAILED", 502),
      controller.termsController.signal,
    )
      .then(async (tokens) => {
        if (this.isClosed() || !isPending()) return;
        if (!tokens.refreshToken) throw fault("REFRESH_TOKEN_REQUIRED", 502);
        const identity = this.checkedIdentity(
          await this.#raceShutdown(
            this.identify(tokens, { signal: this.shutdownController.signal }),
            () => fault("OAUTH_LOGIN_FAILED", 502),
          ),
        );
        if (this.isClosed() || !isPending()) return;
        const bySubject = this.store.data.accounts.find(
          (a) => a.googleSubject === identity.subject,
        );
        let existing: StoredAccountRecord | null;
        if (targetAccountId !== null) {
          const target = this.store.data.accounts.find((a) => a.id === targetAccountId);
          if (!target) throw fault("ACCOUNT_NOT_FOUND", 404);
          if (
            (target.googleSubject && target.googleSubject !== identity.subject) ||
            (bySubject && bySubject.id !== target.id)
          ) {
            throw fault("OAUTH_ACCOUNT_MISMATCH", 409);
          }
          existing = target;
        } else {
          existing = bySubject ?? null;
          if (!existing && this.store.data.accounts.length >= 64) {
            throw fault("ACCOUNT_LIMIT", 409);
          }
        }
        const account = existing ?? {
          id: "acc_" + crypto.randomBytes(10).toString("hex"),
          createdAt: Date.now(),
        };
        const previous = { ...account };
        if (existing) {
          Object.assign(account, {
            label: typeof existing.label === "string" && existing.label.trim() ? existing.label : identity.email,
            googleSubject: identity.subject,
            status: "ready",
            refreshToken: tokens.refreshToken,
          });
        } else {
          Object.assign(account, {
            label: identity.email,
            googleSubject: identity.subject,
            enabled: true,
            status: "ready",
            refreshToken: tokens.refreshToken,
          });
        }
        if (!existing) this.store.data.accounts.push(account);
        try {
          this.store.save();
        } catch {
          if (existing) {
            for (const key of Object.keys(account)) Reflect.deleteProperty(account, key);
            Object.assign(account, previous);
          } else
            this.store.data.accounts = this.store.data.accounts.filter(
              (a) => a !== account,
            );
          throw fault("STATE_SAVE_FAILED", 500);
        }
        // A newer login owns future refreshes. Existing callers may finish with
        // their old Promise, but its result must not overwrite this login.
        this.pending.delete(account.id);
        this.access.set(account.id, {
          token: tokens.accessToken as string,
          expiresAt:
            Date.now() +
            Math.max(60, Number(tokens.expiresInSeconds) || 3600) * 1000,
        });
        controller.accountId = account.id;
        if (acceptTerms) {
          controller.phase = "terms";
          try {
            await this.acceptTerms(account.id, {
              confirmed: true, accessToken: tokens.accessToken as string, signal: controller.termsController.signal,
              beforeAccept: () => {
                if (this.closed || controller.status !== "pending" || controller.expiresAt <= Date.now()) throw fault("TOS_CANCELLED", 499);
              },
            });
          } catch (error) {
            controller.termsEvidence = safeTermsEvidence(errorFieldOf(error, 'termsEvidence'));
            controller.termsStatus = safeTerms(account.terms).status;
            throw error;
          }
        }
        if (this.isClosed() || !isPending()) return;
        controller.termsStatus = safeTerms(account.terms).status;
        controller.status = "completed";
        this.onChange("account.login", account.id);
      })
      .catch((error: unknown) => {
        if (controller.status !== "pending") return;
        controller.status = "failed";
        const codeValue = errorFieldOf(error, 'code');
        const errorCode = typeof codeValue === 'string' ? codeValue : undefined;
        controller.errorCode = errorCode !== undefined && errorCode.startsWith("TOS_") ? termsFailureCode(error) : [
          "LOGIN_DECLINED",
          "REFRESH_TOKEN_REQUIRED",
          "GOOGLE_VERIFIED_EMAIL_REQUIRED",
          "GOOGLE_IDENTITY_UNAVAILABLE",
          "OAUTH_ACCOUNT_MISMATCH",
          "ACCOUNT_LIMIT",
          "ACCOUNT_NOT_FOUND",
          "ACCOUNT_BUSY",
          "STATE_SAVE_FAILED",
        ].includes(errorCode ?? '')
          ? errorCode
          : "OAUTH_LOGIN_FAILED";
      });
    void this.#trackBackground(flowTask);
    return { flowId: id, authorizationUrl: login.authorizationUrl, expiresAt, acceptTerms };
  }
  async acceptTerms(id: string, { confirmed = false, signal, accessToken, beforeAccept = () => {} }: { confirmed?: boolean | undefined; signal?: AbortSignal | null | undefined; accessToken?: string | undefined; beforeAccept?: (() => void) | undefined } = {}): Promise<TermsView> {
    if (!confirmed) throw fault('CONFIRMATION_REQUIRED');
    if (this.isClosed() || this.isTermsClosed() || signal?.aborted) throw fault('TOS_CANCELLED', 499);
    const account = this.record(id), subject = account.googleSubject;
    const existingEntry = this.#termsEntries.get(id);
    if (existingEntry) return this.#awaitSingleFlight(existingEntry, signal, 'TOS_CANCELLED');
    const pendingTask = this.termsPending.get(id);
    if (pendingTask) return pendingTask;
    if (!account.refreshToken || account.status === 'auth_error') throw fault('ACCOUNT_LOGIN_REQUIRED', 401);
    const controller = new AbortController(); let timedOut = false, attempted = false;
    const isTimedOut = (): boolean => timedOut;
    let rejectAbort: (reason?: unknown) => void = () => {};
    const stopped = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abortError = () => fault(isTimedOut() ? 'TOS_TIMEOUT' : 'TOS_CANCELLED', isTimedOut() ? 504 : 499);
    const onAbort = (): void => { rejectAbort(abortError()); };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.termsTimeoutMs); timer.unref();
    this.termsControllers.set(id, controller);
    const live = () => {
      if (controller.signal.aborted || this.isTermsClosed() || this.isClosed() || !this.store.data.accounts.includes(account) || account.googleSubject !== subject) throw abortError();
    };
    const authorize = () => { live(); beforeAccept(); };
    const bounded = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, stopped]);
    const task = (async (): Promise<TermsView> => {
      try {
        authorize();
        const token = await bounded(accessToken === undefined ? this.getValidAccessToken(id, { accountTest: true }) : Promise.resolve(accessToken));
        authorize(); attempted = true;
        const accepted = await bounded(this.termsAccept(token, { signal: controller.signal, now: this.now, beforeAccept: authorize }));
        live();
        const clean = safeTerms(accepted);
        if (clean.status !== 'accepted' || !clean.acceptedAt || (clean.version === null && clean.legacyVersion === null)) throw fault('TOS_INVALID_RESPONSE', 502);
        const previous = account.terms;
        account.terms = { ...clean, ...(typeof accepted.versionResponseSha256 === 'string' && /^[a-f0-9]{64}$/.test(accepted.versionResponseSha256) ? { versionResponseSha256: accepted.versionResponseSha256 } : {}) };
        try { this.store.save(); } catch { account.terms = previous; throw fault('STATE_SAVE_FAILED', 500); }
        return safeTerms(account.terms);
      } catch (error) {
        const local = ['STATE_SAVE_FAILED', 'ACCOUNT_LOGIN_REQUIRED', 'NATIVE_PERMISSION_OR_AUTH', 'OAUTH_PROFILE_REQUIRED', 'OAUTH_REFRESH_FAILED'];
        const rawCode = errorFieldOf(error, 'code');
        const code = controller.signal.aborted ? (isTimedOut() ? 'TOS_TIMEOUT' : 'TOS_CANCELLED') : local.includes(rawCode as string) ? rawCode as string : termsFailureCode(error);
        const evidence = safeTermsEvidence(errorFieldOf(error, 'termsEvidence'));
        if (attempted && code !== 'STATE_SAVE_FAILED' && !this.termsClosed && !this.closed && (!controller.signal.aborted || isTimedOut()) && this.store.data.accounts.includes(account) && account.googleSubject === subject) {
          const previous = account.terms;
          account.terms = { ...safeTerms(previous), status: 'error', errorCode: code, evidence };
          try { this.store.save(); } catch { account.terms = previous; throw fault('STATE_SAVE_FAILED', 500); }
        }
        const rawStatus = errorFieldOf(error, 'status');
        const failure = fault(code, code === 'STATE_SAVE_FAILED' ? 500 : code === 'TOS_CANCELLED' ? 499 : code === 'TOS_TIMEOUT' ? 504 : typeof rawStatus === 'number' && [401, 403, 409, 429, 499, 504].includes(rawStatus) ? rawStatus : 502);
        (failure as Error & { termsEvidence?: unknown }).termsEvidence = evidence; throw failure;
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', onAbort);
        this.termsPending.delete(id);
        this.termsControllers.delete(id);
        this.#termsEntries.delete(id);
      }
    })();
    const entry = { controller, waiters: 0, task };
    this.#termsEntries.set(id, entry);
    this.termsPending.set(id, task);
    void this.#trackBackground(task);
    return this.#awaitSingleFlight(entry, signal, 'TOS_CANCELLED');
  }
  checkedIdentity(identity: unknown): IdentityView {
    return checkedIdentityView(identity);
  }
  async updateIdentity(id: string, { signal }: { signal?: AbortSignal | null | undefined } = {}): Promise<{ updated: boolean }> {
    if (this.closed || signal?.aborted) throw fault("REQUEST_CANCELLED", 499);
    const task = (async () => {
      const account = this.record(id);
      const accessToken = await this.#raceShutdown(
        this.getValidAccessToken(id),
        () => fault("REQUEST_CANCELLED", 499),
        signal,
      );
      if (this.closed || this.shutdownController.signal.aborted || signal?.aborted) {
        throw fault("REQUEST_CANCELLED", 499);
      }
      const identitySignal = signal
        ? AbortSignal.any([signal, this.shutdownController.signal])
        : this.shutdownController.signal;
      const rawIdentity = await this.#raceShutdown(
        this.identify({ accessToken }, { signal: identitySignal }),
        () => fault("REQUEST_CANCELLED", 499),
        signal,
      );
      if (this.isClosed() || signal?.aborted) throw fault("REQUEST_CANCELLED", 499);
      const identity = this.checkedIdentity(rawIdentity);
      if (this.record(id) !== account) throw fault("ACCOUNT_NOT_FOUND", 404);
      if (
        this.store.data.accounts.some(
          (a) => a.id !== id && a.googleSubject === identity.subject,
        )
      )
        throw fault("DUPLICATE_GOOGLE_ACCOUNT", 409);
      const previous = {
        label: account.label,
        googleSubject: account.googleSubject,
      };
      account.label = identity.email;
      account.googleSubject = identity.subject;
      try {
        this.store.save();
      } catch (error) {
        Object.assign(account, previous);
        throw error;
      }
      this.onChange("account.identity", id);
      return { updated: true };
    })();
    return this.#trackBackground(task);
  }
  flow(id: string): { flowId: string; status: string; phase: string; expiresAt: number; errorCode: string | null; acceptTerms: boolean; termsStatus: string; termsEvidence: ReturnType<typeof safeTermsEvidence> } {
    const f = this.flows.get(id);
    if (!f) throw fault("LOGIN_NOT_FOUND", 404);
    return {
      flowId: id,
      status: f.status,
      phase: f.phase || "oauth",
      expiresAt: f.expiresAt,
      errorCode: f.errorCode ?? null,
      acceptTerms: f.acceptTerms,
      termsStatus: f.termsStatus || 'unknown',
      termsEvidence: safeTermsEvidence(f.termsEvidence),
    };
  }
  async completeLogin(id: string, callbackUrl: unknown): Promise<{ ok: boolean; status: string; phase: string }> {
    if (this.closed) throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    const f = this.flows.get(id);
    if (!f) throw fault("LOGIN_NOT_FOUND", 404);
    if (f.status !== "pending" || f.phase !== "oauth") throw fault("OAUTH_FLOW_NOT_PENDING", 409);
    if (f.expiresAt <= Date.now()) {
      f.status = "failed";
      f.errorCode = "OAUTH_EXPIRED";
      f.termsController.abort();
      bestEffort(() => { f.close(); });
      throw fault("OAUTH_FLOW_EXPIRED", 409);
    }
    if (typeof f.completeCallbackUrl !== "function") throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    const completeCallbackUrl = f.completeCallbackUrl;
    if (typeof callbackUrl !== "string" || !callbackUrl.trim() || callbackUrl.length > 4096) {
      throw fault("INVALID_CALLBACK_URL", 400);
    }
    if (f.callbackSubmitted) throw fault("LOGIN_ALREADY_USED", 409);
    f.callbackSubmitted = true;
    try {
      await this.#raceShutdown(
        completeCallbackUrl(callbackUrl),
        () => fault(this.closed ? "OAUTH_LISTENER_UNAVAILABLE" : "OAUTH_FLOW_NOT_PENDING", this.closed ? 503 : 409),
        f.termsController.signal,
      );
      return { ok: true, status: f.status, phase: f.phase };
    } catch (error) {
      const code = errorFieldOf(error, 'code');
      if (code === "INVALID_CALLBACK_URL" || code === "INVALID_LOGIN_STATE") {
        f.callbackSubmitted = false;
        throw fault(code, 400);
      }
      if (code === "LOGIN_DECLINED") throw fault("LOGIN_DECLINED", 400);
      if (code === "LOGIN_ALREADY_USED") throw fault("LOGIN_ALREADY_USED", 409);
      if (code === "OAUTH_FLOW_NOT_PENDING" || code === "OAUTH_FLOW_EXPIRED") throw fault(code, 409);
      if (code === "OAUTH_LISTENER_UNAVAILABLE") throw fault(code, 503);
      if (this.isClosed()) throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
      if ((f.status as string) === "cancelled") throw fault("OAUTH_FLOW_NOT_PENDING", 409);
      if (f.expiresAt <= Date.now()) throw fault("OAUTH_FLOW_EXPIRED", 409);
      throw fault("OAUTH_LOGIN_FAILED", 502);
    }
  }
  cancelFlow(id: string): void {
    const f = this.flows.get(id);
    if (!f) throw fault("LOGIN_NOT_FOUND", 404);
    if (f.status === "pending") {
      f.status = "cancelled";
      f.termsController.abort();
      f.close();
    }
  }
  update(id: string, input: unknown): void {
    const a = this.record(id);
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some((k) => !["label", "enabled"].includes(k))
    )
      throw fault("INVALID_ACCOUNT_UPDATE");
    const fields = input as { label?: unknown; enabled?: unknown };
    if (fields.enabled !== undefined && typeof fields.enabled !== "boolean")
      throw fault("INVALID_ACCOUNT_UPDATE");
    if (
      fields.label !== undefined &&
      (typeof fields.label !== "string" ||
        !fields.label.trim() ||
        fields.label.length > 80)
    )
      throw fault("INVALID_ACCOUNT_LABEL");
    if (fields.enabled !== undefined) a.enabled = fields.enabled;
    if (typeof fields.label === 'string') a.label = fields.label.trim();
    this.store.save();
  }
  remove(id: string): void {
    this.record(id);
    for (const [flowId, flow] of this.flows) if (flow.status === "pending" && flow.accountId === id) this.cancelFlow(flowId);
    this.termsControllers.get(id)?.abort();
    this.quotaControllers.get(id)?.abort();
    this.subscriptionControllers.get(id)?.abort();
    this.pending.delete(id);
    this.store.data.accounts = this.store.data.accounts.filter(
      (a) => a.id !== id,
    );
    this.access.delete(id);
    this.store.save();
  }
  async refreshQuota(id: string, { signal }: { signal?: AbortSignal | null | undefined } = {}): Promise<QuotaRefreshResult> {
    if (this.closed || this.quotaClosed || signal?.aborted) throw fault('QUOTA_CANCELLED', 499);
    const existingEntry = this.#quotaEntries.get(id);
    if (existingEntry) return this.#awaitSingleFlight(existingEntry, signal, 'QUOTA_CANCELLED');
    const existing = this.quotaPending.get(id);
    if (existing) return existing;
    const account = this.record(id), now = this.now(), last = this.quotaAttempts.get(id);
    if (last !== undefined && now - last < 30000) throw fault('QUOTA_REFRESH_THROTTLED', 429);
    this.quotaAttempts.set(id, now);
    const attemptedAt = new Date(now).toISOString();
    const controller = new AbortController(); let timedOut = false;
    const isAborted = (): boolean => controller.signal.aborted;
    const isTimedOut = (): boolean => timedOut;
    let rejectAbort: (reason?: unknown) => void = () => {};
    const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abortError = () => fault(isTimedOut() ? 'QUOTA_TIMEOUT' : 'QUOTA_CANCELLED', isTimedOut() ? 504 : 499);
    const onAbort = (): void => { rejectAbort(abortError()); };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 15000); timer.unref();
    this.quotaControllers.set(id, controller);
    const bounded = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, cancelled]);
    const task = (async () => {
      try {
        const token = await bounded(this.getValidAccessToken(id));
        if (isAborted() || this.isQuotaClosed() || this.isClosed() || !this.store.data.accounts.includes(account)) throw abortError();
        const response = await bounded(this.quotaFetch(token, { signal: controller.signal }));
        if (isAborted() || this.isQuotaClosed() || this.isClosed() || !this.store.data.accounts.includes(account)) throw abortError();
        const decoded = decodeUsageInfo(response.payload), observedAt = typeof response.observedAt === 'string' ? response.observedAt : new Date(this.now()).toISOString();
        const observedMs = Date.parse(observedAt);
        if (!Number.isFinite(observedMs) || new Date(observedMs).toISOString() !== observedAt) throw fault('QUOTA_INVALID_RESPONSE', 502);
        const rows = decoded.usageRows, prior = safeQuota(account.quota), priorUsageMs = Date.parse(prior.usageUpdatedAt || '');
        const keptNewer = rows.length > 0 && Number.isFinite(priorUsageMs) && observedMs < priorUsageMs;
        const applyRows = rows.length > 0 && !keptNewer;
        const aggregateAt = applyRows && Date.parse(prior.updatedAt || '') > observedMs ? prior.updatedAt : applyRows ? observedAt : prior.updatedAt;
        const next = safeQuota({ ...prior, source: applyRows ? 'official' : prior.source, status: keptNewer ? prior.status : rows.length ? 'ok' : 'missing',
          updatedAt: aggregateAt, usageUpdatedAt: applyRows ? observedAt : prior.usageUpdatedAt,
          lastAttemptAt: attemptedAt, errorCode: keptNewer ? prior.errorCode : null, usageRows: applyRows ? rows : prior.usageRows, provider: 'google-robin' });
        account.quota = next;
        try { this.store.save(); } catch (error) { account.quota = prior; throw error; }
        return { ...safeQuota(next), ...(keptNewer ? { refreshSkippedReason: 'QUOTA_SNAPSHOT_NEWER' } : {}) };
      } catch (error) {
        const code = isAborted() ? (isTimedOut() ? 'QUOTA_TIMEOUT' : 'QUOTA_CANCELLED') : quotaFailureCode(error);
        if (!this.quotaClosed && !this.closed && code !== 'QUOTA_CANCELLED' && this.store.data.accounts.includes(account)) {
          const prior = safeQuota(account.quota);
          account.quota = safeQuota({ ...prior, status: 'error', lastAttemptAt: attemptedAt, errorCode: code });
          try { this.store.save(); } catch { account.quota = prior; }
        }
        const rawStatus = errorFieldOf(error, 'status');
        throw fault(code, code === 'QUOTA_CANCELLED' ? 499 : code === 'QUOTA_TIMEOUT' || rawStatus === 504 ? 504 : rawStatus === 429 ? 429 : 502);
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', onAbort);
        this.quotaPending.delete(id);
        this.quotaControllers.delete(id);
        this.#quotaEntries.delete(id);
      }
    })();
    const entry = { controller, waiters: 0, task };
    this.#quotaEntries.set(id, entry);
    this.quotaPending.set(id, task);
    void this.#trackBackground(task);
    return this.#awaitSingleFlight(entry, signal, 'QUOTA_CANCELLED');
  }
  async refreshSubscription(id: string, { signal }: { signal?: AbortSignal | null | undefined } = {}): Promise<SubscriptionView> {
    if (this.closed || this.subscriptionClosed || signal?.aborted) throw fault("SUBSCRIPTION_CANCELLED", 499);
    const existingEntry = this.#subscriptionEntries.get(id);
    if (existingEntry) return this.#awaitSingleFlight(existingEntry, signal, "SUBSCRIPTION_CANCELLED");
    const existing = this.subscriptionPending.get(id);
    if (existing) return existing;
    const account = this.record(id), now = this.now(), last = this.subscriptionAttempts.get(id);
    if (!account.enabled) throw fault("ACCOUNT_DISABLED", 409);
    if (account.status === "auth_error") throw fault("ACCOUNT_LOGIN_REQUIRED", 401);
    if (!account.refreshToken) throw fault("ACCOUNT_LOGIN_REQUIRED", 401);
    if (last !== undefined && now - last < 30000) throw fault("SUBSCRIPTION_REFRESH_THROTTLED", 429);
    this.subscriptionAttempts.set(id, now);
    const prior = account.subscription, snapshot = safeSubscription(prior), attemptedAt = new Date(now).toISOString();
    const controller = new AbortController(); let timedOut = false;
    const isAborted = (): boolean => controller.signal.aborted;
    const isTimedOut = (): boolean => timedOut;
    let rejectAbort: (reason?: unknown) => void = () => {};
    const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abortError = () => fault(isTimedOut() ? "SUBSCRIPTION_TIMEOUT" : "SUBSCRIPTION_CANCELLED", isTimedOut() ? 504 : 499);
    const onAbort = (): void => { rejectAbort(abortError()); };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 15000); timer.unref();
    this.subscriptionControllers.set(id, controller);
    const bounded = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, cancelled]);
    const task = (async () => {
      try {
        const token = await bounded(this.getValidAccessToken(id));
        if (isAborted() || this.isSubscriptionClosed() || this.isClosed() || !this.store.data.accounts.includes(account)) throw abortError();
        const response = await bounded(this.subscriptionFetch(token, { signal: controller.signal }));
        if (isAborted() || this.isSubscriptionClosed() || this.isClosed() || !this.store.data.accounts.includes(account)) throw abortError();
        const decoded = decodeSubscription(response.payload);
        const observedAt = typeof response.observedAt === "string" ? response.observedAt : new Date(this.now()).toISOString();
        const next = safeSubscription({ ...decoded, source: "official", provider: "google-robin", updatedAt: observedAt, lastAttemptAt: attemptedAt });
        account.subscription = next;
        try { this.store.save(); } catch (error) { account.subscription = prior; throw error; }
        return next;
      } catch (error) {
        const code = isAborted()
          ? (isTimedOut() ? "SUBSCRIPTION_TIMEOUT" : "SUBSCRIPTION_CANCELLED")
          : subscriptionFailureCode(error);
        if (!this.subscriptionClosed && !this.closed && code !== "SUBSCRIPTION_CANCELLED" && this.store.data.accounts.includes(account)) {
          account.subscription = safeSubscription({ ...snapshot, status: "error", lastAttemptAt: attemptedAt, errorCode: code });
          try { this.store.save(); } catch { account.subscription = prior; }
        }
        const rawStatus = errorFieldOf(error, 'status');
        const status = code === "SUBSCRIPTION_CANCELLED" ? 499
          : code === "SUBSCRIPTION_TIMEOUT" || rawStatus === 504 ? 504
          : typeof rawStatus === 'number' && [401, 403, 429, 499, 504].includes(rawStatus) ? rawStatus : 502;
        throw fault(code, status);
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", onAbort);
        this.subscriptionPending.delete(id);
        this.subscriptionControllers.delete(id);
        this.#subscriptionEntries.delete(id);
      }
    })();
    const entry = { controller, waiters: 0, task };
    this.#subscriptionEntries.set(id, entry);
    this.subscriptionPending.set(id, task);
    void this.#trackBackground(task);
    return this.#awaitSingleFlight(entry, signal, "SUBSCRIPTION_CANCELLED");
  }
  async getValidAccessToken(id: string, { accountTest = false, forceRefresh = false }: { accountTest?: boolean | undefined; forceRefresh?: boolean | undefined } = {}): Promise<string> {
    if (this.closed) throw fault("OAUTH_REFRESH_FAILED", 502);
    const a = this.record(id);
    if (!a.enabled && !accountTest) throw fault("ACCOUNT_DISABLED", 503);
    if (a.status === "auth_error") throw fault("NATIVE_PERMISSION_OR_AUTH", 401);
    const current = this.access.get(id);
    if (!forceRefresh && current && current.expiresAt > Date.now() + 60000) return current.token;
    const pendingTask = this.pending.get(id);
    if (pendingTask) return pendingTask;
    if (!a.refreshToken) throw fault("ACCOUNT_LOGIN_REQUIRED", 401);
    const config = this.config(), refreshToken = a.refreshToken;
    const ownsCurrentGrant = () => !this.closed && this.store.data.accounts.includes(a) && a.refreshToken === refreshToken;
    const AUTH_REVOKED_CODES = ["invalid_grant", "invalid_client", "unauthorized_client", "access_denied"];
    const taskRef: { task: Promise<string> | null } = { task: null };
    const task = (async (): Promise<string> => {
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const tokens = await this.#raceShutdown(
              this.refresh(config, refreshToken, { signal: this.shutdownController.signal }),
              () => fault("OAUTH_REFRESH_FAILED", 502),
            );
            if (typeof tokens.accessToken !== "string" || !tokens.accessToken) throw fault("INVALID_REFRESH_RESPONSE", 502);
            if (ownsCurrentGrant()) {
              if (tokens.refreshToken) { a.refreshToken = tokens.refreshToken as string; this.store.save(); }
              this.access.set(id, { token: tokens.accessToken, expiresAt: Date.now() + Math.max(60, Number(tokens.expiresInSeconds) || 3600) * 1000 });
            }
            return tokens.accessToken;
          } catch (e) {
            const errorCode = errorFieldOf(e, 'code');
            if (AUTH_REVOKED_CODES.includes(errorCode as string)) {
              if (ownsCurrentGrant()) { a.status = "auth_error"; this.access.delete(id); this.store.save(); }
              throw fault("NATIVE_PERMISSION_OR_AUTH", 401);
            }
            const rawMessage = errorFieldOf(e, 'message');
            const nonRetryable = errorCode === "invalid_scope" ||
              errorCode === "INVALID_REFRESH_RESPONSE" ||
              /\(HTTP 4(?:0[0-79]|1\d|2[0-8]|[3-9]\d)\)/.test(typeof rawMessage === 'string' ? rawMessage : "");
            if (nonRetryable || attempt === 1 || this.closed || this.shutdownController.signal.aborted || !ownsCurrentGrant()) {
              throw fault("OAUTH_REFRESH_FAILED", 502);
            }
            if (this.refreshRetryDelayMs > 0) {
              let retryTimer: ReturnType<typeof setTimeout> | undefined;
              await this.#raceShutdown(
                new Promise((resolve) => {
                  retryTimer = setTimeout(resolve, this.refreshRetryDelayMs);
                }),
                () => fault("OAUTH_REFRESH_FAILED", 502),
              ).finally(() => { clearTimeout(retryTimer); });
            }
            if (!ownsCurrentGrant()) throw fault("OAUTH_REFRESH_FAILED", 502);
          }
        }
        throw fault("OAUTH_REFRESH_FAILED", 502);
      } finally {
        if (this.pending.get(id) === taskRef.task) this.pending.delete(id);
      }
    })();
    taskRef.task = task;
    this.pending.set(id, task);
    void this.#trackBackground(task);
    return task;
  }
  invalidate(id: string, { authError = false }: { authError?: boolean | undefined } = {}): void {
    this.access.delete(id);
    if (authError && !this.closed) {
      this.record(id).status = "auth_error";
      this.store.save();
    }
  }
  close(): Promise<PromiseSettledResult<unknown>[]> {
    this.closed = true;
    this.shutdownController.abort();
    this.termsClosed = true;
    for (const controller of this.termsControllers.values()) controller.abort();
    this.quotaClosed = true;
    for (const controller of this.quotaControllers.values()) controller.abort();
    this.subscriptionClosed = true;
    for (const controller of this.subscriptionControllers.values()) controller.abort();
    for (const f of this.flows.values())
      if (f.status === "pending") {
        f.status = "cancelled";
        f.termsController.abort();
        f.close();
      }
    this.access.clear();
    return Promise.allSettled([...this.backgroundTasks]);
  }
}

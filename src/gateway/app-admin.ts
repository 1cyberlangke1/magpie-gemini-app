// Admin HTTP API routes (input: /admin/api/* requests; output: JSON responses).
// Extracted from the gateway server handler; dependencies arrive via context.
import type http from "node:http";
import * as protocol from "../native-provider.ts";
import { fault, type GatewaySettings, type StateStore } from './state.ts';
import { json, readJson, only, sensitiveMethods, type BodyBudget } from './app-http.ts';
import type { Security } from './security.ts';
import type { Accounts } from './accounts.ts';
import type { AccountPool } from './pool.ts';
import type { AdmissionQueue, QueueGrant } from './admission-queue.ts';
import type { ContinuationCache, ContinuationPlan } from './continuation-cache.ts';
import type { QuotaRefreshJobs } from './quota-refresh-jobs.ts';
import type { NativeDirectProvider } from '../native-provider.ts';
import type { SessionIdentity } from './request-identity.ts';
import type {
  AppCanonicalBody,
  GatewayResponseLike,
  GatewayRuntimeState,
  RequestBodyView,
} from './app.ts';

export type GatewayExecuteFn = (
  req: http.IncomingMessage,
  res: GatewayResponseLike,
  body: RequestBodyView,
  opts: {
    owner: string;
    route: string;
    playground?: boolean | undefined;
    mcp?: boolean | undefined;
    accountTestId?: string | null | undefined;
    canonical?: AppCanonicalBody | null | undefined;
    identity?: SessionIdentity | null | undefined;
    admissionGrant?: QueueGrant | null | undefined;
    continuationPlan?: ContinuationPlan | null | undefined;
  },
) => Promise<void>;

export interface AdminOverviewView {
  version: unknown;
  mode: unknown;
  toolProtocol: unknown;
  ready: unknown;
  uptimeSeconds: unknown;
  metrics: Record<string, unknown>;
  prefixCache: unknown;
  modelTelemetry: unknown;
  accounts: unknown[];
  sessions: unknown[];
  keyCount: number;
  settings: unknown;
  failovers: unknown[];
  [key: string]: unknown;
}

export interface AdminRouteContext {
  store: StateStore;
  security: Security;
  gatewayAccounts: Accounts;
  pool: AccountPool;
  quotaRefreshJobs: QuotaRefreshJobs;
  continuationCache: ContinuationCache;
  admission: AdmissionQueue;
  gatewayProvider: NativeDirectProvider;
  auditEvent: (action: string, target?: string | null) => void;
  overview: () => AdminOverviewView;
  effectiveSettings: () => GatewaySettings & { port: number; host: string };
  execute: GatewayExecuteFn;
  controllers: Set<AbortController>;
  runtime: GatewayRuntimeState;
  bodyBudget: BodyBudget;
  adminAllowedOrigins: Set<string>;
  isAdminHost: boolean;
}

export async function handleAdminRoute(
  ctx: AdminRouteContext,
  req: http.IncomingMessage,
  res: GatewayResponseLike,
  p: string,
): Promise<void> {
  const {
    store, security, gatewayAccounts, pool, quotaRefreshJobs, continuationCache,
    admission, gatewayProvider, auditEvent, overview, effectiveSettings,
    execute, controllers, runtime, bodyBudget, adminAllowedOrigins, isAdminHost,
  } = ctx;

      if (p.startsWith("/admin/api/")) {
        if (req.method === "POST" && p === "/admin/api/login") {
          security.checkOrigin(req, adminAllowedOrigins);
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, ["password"]);
          const login = security.login(body.password, req.socket.remoteAddress ?? "");
          res.setHeader("Set-Cookie", security.cookie(login.token));
          auditEvent("admin.login");
          return json(res, { csrf: login.csrf, authRequired: security.adminAuthRequired });
        }
        if (p === "/admin/api/session" && req.method === "GET") {
          let session: { csrf: string; token?: string | undefined; expiresAt?: number | undefined } | null = security.session(req);
          if (!session && !security.adminAuthRequired) {
            const remote = req.socket.remoteAddress;
            const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
            const site = req.headers["sec-fetch-site"];
            if (
              !loopback ||
              (req.headers.origin &&
                !adminAllowedOrigins.has(req.headers.origin)) ||
              (site && site === "cross-site")
            )
              throw fault("ORIGIN_REJECTED", 403);
            if (site && !["same-origin", "none"].includes(site)) throw fault("ORIGIN_REJECTED", 403);
            if (!isAdminHost) throw fault("HOST_REJECTED", 403);
            const bootstrap = security.issueSession(remote);
            res.setHeader("Set-Cookie", security.cookie(bootstrap.token));
            session = { csrf: bootstrap.csrf };
          }
          if (!session) throw fault("ADMIN_LOGIN_REQUIRED", 401);
          return json(res, { authenticated: true, csrf: session.csrf, authRequired: security.adminAuthRequired });
        }
        const session = sensitiveMethods.has(req.method as string)
          ? security.requireMutation(req, adminAllowedOrigins)
          : security.requireAdmin(req);
        if (p === "/admin/api/logout" && req.method === "POST") {
          security.logout(session);
          res.setHeader("Set-Cookie", security.cookie("", { clear: true }));
          auditEvent("admin.logout");
          return json(res, { ok: true });
        }
        if (req.method === "GET" && p === "/admin/api/overview")
          return json(res, overview());
        if (req.method === "GET" && p === "/admin/api/accounts")
          return json(res, { accounts: pool.snapshotAccounts() });
        if (req.method === 'POST' && p === '/admin/api/accounts/quota-refresh') {
          const input = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(input, ['trigger']);
          const result = quotaRefreshJobs.start(input as { trigger?: string | undefined });
          if (!result.reused) auditEvent('quota.batch.started', result.job.id);
          return json(res, result, 202);
        }
        const quotaJob = p.match(/^\/admin\/api\/accounts\/quota-refresh\/(quota_refresh_[a-f0-9-]{36})$/);
        if (quotaJob && req.method === 'GET') return json(res, { job: quotaRefreshJobs.get(quotaJob[1] as string) });
        if (req.method === "POST" && p === "/admin/api/accounts/login") {
          const b = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(b, ["label", "acceptTerms", "accountId"]);
          const result = await gatewayAccounts.beginLogin(b.label, {
            acceptTerms: b.acceptTerms === undefined ? false : b.acceptTerms as boolean,
            ...(b.accountId !== undefined ? { accountId: b.accountId as string } : {}),
          });
          auditEvent("account.login.started");
          return json(res, result, 201);
        }
        const flow = p.match(
          /^\/admin\/api\/accounts\/login\/([a-zA-Z0-9-]+)$/,
        );
        if (flow && req.method === "GET")
          return json(res, gatewayAccounts.flow(flow[1] as string));
        if (flow && req.method === "DELETE") {
          gatewayAccounts.cancelFlow(flow[1] as string);
          auditEvent("account.login.cancelled");
          return json(res, { ok: true });
        }
        const flowCallback = p.match(
          /^\/admin\/api\/accounts\/login\/([a-zA-Z0-9-]+)\/callback$/,
        );
        if (flowCallback && req.method === "POST") {
          const b = await readJson(req, 8192);
          if (req.aborted || res.destroyed) return;
          if (
            !b ||
            typeof b !== "object" ||
            Array.isArray(b) ||
            Object.keys(b).some((k) => k !== "callbackUrl")
          ) {
            throw fault("INVALID_CALLBACK_URL", 400);
          }
          const result = await gatewayAccounts.completeLogin(flowCallback[1] as string, b.callbackUrl);
          if (req.aborted || res.destroyed) return;
          auditEvent("account.login.callback");
          return json(res, result);
        }
        const acceptTerms = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/terms\/accept$/);
        if (acceptTerms && req.method === 'POST') {
          const input = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(input, ['confirmed']);
          if (input.confirmed !== true) throw fault('CONFIRMATION_REQUIRED');
          const controller = new AbortController();
          const cancel = () => { if (!res.writableEnded) controller.abort(); };
          req.once('aborted', cancel); res.once('close', cancel); controllers.add(controller);
          if (req.aborted || res.destroyed) cancel();
          try {
            const terms = await gatewayAccounts.acceptTerms(acceptTerms[1] as string, { confirmed: true, signal: controller.signal });
            auditEvent('account.terms.accepted', acceptTerms[1] as string);
            return json(res, { terms, generationRequests: 0 });
          } finally {
            req.off('aborted', cancel); res.off('close', cancel); controllers.delete(controller);
          }
        }
        const identity = p.match(
          /^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/identity$/,
        );
        if (identity && req.method === "POST") {
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, []);
          const controller = new AbortController();
          const cancel = () => { if (!res.writableEnded) controller.abort(); };
          req.once("aborted", cancel); res.once("close", cancel); controllers.add(controller);
          if (req.aborted || res.destroyed) cancel();
          try {
            return json(res, await gatewayAccounts.updateIdentity(identity[1] as string, { signal: controller.signal }));
          } finally {
            req.off("aborted", cancel); res.off("close", cancel); controllers.delete(controller);
          }
        }
        const accountTest = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/test$/);
        if (accountTest && req.method === "POST") {
          const input = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(input, ["model"]);
          const model = protocol.canonicalModel(input.model);
          if (!protocol.NATIVE_MODELS.includes(model)) throw fault("UNSUPPORTED_MODEL");
          return await execute(req, res, { model, messages: [{ role: "user", content: "Reply with OK." }], thinking_level: 2 }, { owner: "admin-account-test", route: "chat", accountTestId: accountTest[1] as string });
        }
        const subscriptionRefresh = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/subscription$/);
        if (subscriptionRefresh && req.method === "POST") {
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, []);
          const controller = new AbortController();
          const cancel = () => { if (!res.writableEnded) controller.abort(); };
          req.once("aborted", cancel); res.once("close", cancel); controllers.add(controller);
          if (req.aborted || res.destroyed) cancel();
          try {
            const subscription = await gatewayAccounts.refreshSubscription(subscriptionRefresh[1] as string, { signal: controller.signal });
            auditEvent("subscription.refresh", subscriptionRefresh[1] as string);
            return json(res, { subscription });
          } finally {
            req.off("aborted", cancel); res.off("close", cancel); controllers.delete(controller);
          }
        }
        const quotaRefresh = p.match(new RegExp("^/admin/api/accounts/([a-zA-Z0-9_-]+)/quota$"));
        if (quotaRefresh && req.method === "POST") {
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(body, []);
          const controller = new AbortController();
          const cancel = () => { if (!res.writableEnded) controller.abort(); };
          req.once("aborted", cancel); res.once("close", cancel); controllers.add(controller);
          if (req.aborted || res.destroyed) cancel();
          try {
            const quota = await gatewayAccounts.refreshQuota(quotaRefresh[1] as string, { signal: controller.signal });
            auditEvent("quota.refresh", quotaRefresh[1] as string);
            return json(res, { quota });
          } finally {
            req.off("aborted", cancel); res.off("close", cancel); controllers.delete(controller);
          }
        }
        const acc = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)$/);
        if (acc && req.method === "PATCH") {
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          gatewayAccounts.update(acc[1] as string, body);
          if (runtime.active) runtime.settingsInvalidationPending = true;
          else (gatewayProvider as { sessions?: { clear(): void } | undefined }).sessions?.clear();
          auditEvent("account.updated", acc[1] as string);
          return json(res, { ok: true });
        }
        if (acc && req.method === "DELETE") {
          gatewayAccounts.remove(acc[1] as string);
          pool.forgetAccount(acc[1] as string);
          if (runtime.active) runtime.settingsInvalidationPending = true;
          else (gatewayProvider as { sessions?: { clear(): void } | undefined }).sessions?.clear();
          auditEvent("account.removed", acc[1] as string);
          return json(res, { ok: true });
        }
        if (p === "/admin/api/keys" && req.method === "GET")
          return json(res, { keys: store.listKeys() });
        if (p === "/admin/api/keys" && req.method === "POST") {
          const b = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(b, ["label"]);
          const key = store.createKey(b.label);
          auditEvent("key.created", key.id);
          return json(res, key, 201);
        }
        const keyReveal = p.match(/^\/admin\/api\/keys\/([a-zA-Z0-9_-]+)\/reveal$/);
        if (keyReveal && req.method === "POST") {
          const b = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          only(b, []);
          const revealed = store.revealKey(keyReveal[1] as string);
          auditEvent("key.revealed", revealed.id);
          return json(res, revealed);
        }
        const key = p.match(/^\/admin\/api\/keys\/([a-zA-Z0-9_-]+)$/);
        if (key && req.method === "DELETE") {
          store.revokeKey(key[1] as string);
          (gatewayProvider as { sessions?: { clear(): void } | undefined }).sessions?.clear();
          auditEvent("key.revoked", key[1] as string);
          return json(res, { ok: true });
        }
        if (p === "/admin/api/settings" && req.method === "GET")
          return json(res, effectiveSettings());
        if (p === "/admin/api/settings" && req.method === "PATCH") {
          const body = await readJson(req, 4096);
          if (req.aborted || res.destroyed) return;
          const value = store.updateSettings(body);
          admission.reconfigure();
          if (value.prefixCacheEnabled !== true) continuationCache.clear();
          // Accepted work keeps its settings snapshot; saving never aborts it.
          if (runtime.active) runtime.settingsInvalidationPending = true;
          else {
            (gatewayProvider as { sessions?: { clear(): void } | undefined }).sessions?.clear();
          }
          auditEvent("settings.updated");
          return json(res, { ...effectiveSettings(), ...value, port: effectiveSettings().port });
        }
        if (p === "/admin/api/diagnostics" && req.method === "GET") {
          const o = overview();
          return json(res, {
            version: o.version,
            mode: o.mode,
            toolProtocol: o.toolProtocol,
            ready: o.ready,
            uptimeSeconds: o.uptimeSeconds,
            metrics: o.metrics,
            prefixCache: o.prefixCache,
            modelTelemetry: o.modelTelemetry,
            counts: {
              accounts: o.accounts.length,
              sessions: o.sessions.length,
              keys: o.keyCount,
              failovers: o.failovers.length,
            },
            settings: o.settings,
            liveVerification: "not_implied_by_health",
          });
        }
        if (p === "/admin/api/playground" && req.method === "POST") {
          const b = await readJson(req, store.settings().maxBodyBytes, { budget: bodyBudget });
          if (req.aborted || res.destroyed) return;
          return await execute(req, res, b, {
            owner: "admin-playground",
            route: "chat",
            playground: true,
          });
        }
        throw fault("ENDPOINT_NOT_FOUND", 404);
      }

}

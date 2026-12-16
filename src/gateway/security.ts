import crypto from "node:crypto";
import { fault } from "./state.ts";

export interface SecurityStore {
  runtimeAdminRequired: boolean;
  verifyRuntimePassword(password: unknown): boolean;
  authenticate(apiKey: string): { id: string } | null | undefined;
}

export interface SecurityRequestHeaders {
  cookie?: string | string[] | undefined;
  origin?: string | string[] | undefined;
  authorization?: string | string[] | undefined;
  "sec-fetch-site"?: string | string[] | undefined;
  "x-csrf-token"?: string | string[] | undefined;
  [key: string]: string | string[] | undefined;
}

export interface SecurityRequest {
  headers: SecurityRequestHeaders;
}

export interface SecuritySession {
  csrf: string;
  expiresAt: number;
}

export interface AuthenticatedSession extends SecuritySession {
  token: string;
}

interface LoginAttempt {
  count: number;
  until: number;
}

const equal = (a: unknown, b: unknown): boolean => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};
export class Security {
  readonly store: SecurityStore;
  readonly now: () => number;
  readonly secureCookies: boolean;
  readonly adminAuthRequired: boolean;
  readonly sessions: Map<string, SecuritySession>;
  readonly attempts: Map<string, LoginAttempt>;

  constructor(
    store: SecurityStore,
    { now = Date.now, secureCookies = false }: { now?: (() => number) | undefined; secureCookies?: boolean | undefined } = {},
  ) {
    this.store = store;
    this.now = now;
    this.secureCookies = secureCookies;
    this.adminAuthRequired = store.runtimeAdminRequired;
    this.sessions = new Map();
    this.attempts = new Map();
  }
  issueSession(address: string): { token: string; csrf: string } {
    const now = this.now();
    const token = crypto.randomBytes(32).toString("base64url"),
      csrf = crypto.randomBytes(24).toString("base64url");
    this.sweep();
    if (this.sessions.size >= 256) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    this.sessions.set(token, { csrf, expiresAt: now + 8 * 3600000 });
    return { token, csrf };
  }
  login(password: unknown, address: string): { token: string; csrf: string } {
    const now = this.now();
    for (const [k, v] of this.attempts)
      if (v.until <= now) this.attempts.delete(k);
    const prior = this.attempts.get(address);
    if (prior && prior.count >= 8) throw fault("LOGIN_RATE_LIMITED", 429);
    if (!prior && this.attempts.size >= 1024)
      throw fault("LOGIN_RATE_LIMITED", 429);
    if (!this.store.verifyRuntimePassword(password)) {
      const next = prior ?? { count: 0, until: now + 60000 };
      next.count++;
      this.attempts.set(address, next);
      throw fault("INVALID_ADMIN_LOGIN", 401);
    }
    this.attempts.delete(address);
    return this.issueSession(address);
  }
  sweep(): void {
    for (const [key, v] of this.sessions)
      if (v.expiresAt <= this.now()) this.sessions.delete(key);
  }
  session(req: SecurityRequest): AuthenticatedSession | null {
    this.sweep();
    const raw = req.headers.cookie ?? "";
    if (typeof raw !== "string" || raw.length > 4096) return null;
    for (const part of raw.split(";")) {
      const trimmed = part.trim();
      if (!trimmed.startsWith("gateway_admin=")) continue;
      const token = trimmed.slice(14);
      const session = this.sessions.get(token);
      if (session) return { ...session, token };
    }
    return null;
  }
  requireAdmin(req: SecurityRequest): AuthenticatedSession {
    const session = this.session(req);
    if (!session) throw fault("ADMIN_LOGIN_REQUIRED", 401);
    return session;
  }
  requireMutation(req: SecurityRequest, origin: string | Set<string>): AuthenticatedSession {
    this.checkOrigin(req, origin);
    const s = this.requireAdmin(req);
    if (!equal(req.headers["x-csrf-token"], s.csrf))
      throw fault("CSRF_REJECTED", 403);
    return s;
  }
  checkOrigin(req: SecurityRequest, origin: string | Set<string>): void {
    const allowed = origin instanceof Set ? origin : new Set([origin]);
    if (
      typeof req.headers.origin !== "string" ||
      !allowed.has(req.headers.origin)
    )
      throw fault("ORIGIN_REJECTED", 403);
    const site = req.headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none")
      throw fault("ORIGIN_REJECTED", 403);
  }
  cookie(token: string, { clear = false }: { clear?: boolean | undefined } = {}): string {
    return `gateway_admin=${clear ? "" : token}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${clear ? 0 : 8 * 3600}${this.secureCookies ? "; Secure" : ""}`;
  }
  logout(session: { token: string }): void {
    this.sessions.delete(session.token);
  }
  apiOwner(req: SecurityRequest): string {
    const auth = req.headers.authorization;
    if (typeof auth !== "string" || !auth.startsWith("Bearer "))
      throw fault("INVALID_API_KEY", 401);
    const owner = this.store.authenticate(auth.slice(7));
    if (!owner) throw fault("INVALID_API_KEY", 401);
    return owner.id;
  }
}

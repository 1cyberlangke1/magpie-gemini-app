/// <reference lib="dom" />
// Typed shapes for the synthetic gateway fixture + browser-side globals used inside Playwright evaluate callbacks (executed in the page, type-checked here).
import { fixture } from "../gateway-fixture.ts";

declare global {
  interface Window {
    __signInOpenArgs?: unknown[];
    __writeTextCalls?: string[];
    UPSTREAM_ERROR_EXECUTED?: boolean;
    syntheticHidden?: boolean;
  }
}

export interface FixtureRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface SeenTurn {
  modeCategory?: number;
  messages?: Array<{ content?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export interface GatewayFixture {
  app: {
    accounts: {
      getValidAccessToken: (id: string, options?: unknown) => Promise<string>;
      subscriptionAttempts: { clear: () => void; [key: string]: unknown };
      quotaAttempts: { clear: () => void; [key: string]: unknown };
      flows: Map<string, { status?: string; [key: string]: unknown }>;
      [key: string]: unknown;
    };
    overview: () => { requests: Array<{ id: string; [key: string]: unknown }> };
    quotaRefreshJobs: { active: { id: string; promise: Promise<unknown> }; jobs: Map<string, unknown> };
    provider: { openTurn: (...args: unknown[]) => unknown; [key: string]: unknown };
    [key: string]: unknown;
  };
  store: {
    data: {
      accounts: Array<{ id: string; enabled: boolean; label?: string; terms?: { status?: string }; [key: string]: unknown }>;
      keys: Array<{ id: string; revokedAt?: unknown; [key: string]: unknown }>;
      [key: string]: unknown;
    };
    listKeys: () => Array<{ id: string; label: string; preview: string; revokedAt?: unknown; [key: string]: unknown }>;
    settings: () => { allowRemoteImages?: boolean; mcpEnabled?: boolean; [key: string]: unknown };
    updateSettings: (patch: Record<string, unknown>) => void;
    save: () => void;
    [key: string]: unknown;
  };
  base: string;
  key: { key: string; [key: string]: unknown };
  api: (path: string, options?: FixtureRequestOptions) => Promise<Response>;
  admin: (path: string, options?: FixtureRequestOptions) => Promise<Response>;
  request: (path: string, options?: FixtureRequestOptions) => Promise<Response>;
  cookie?: string;
  csrf?: string;
  seen: SeenTurn[];
  cancelled: number;
  close: () => Promise<void>;
}

// Input: untyped fixture() result. Output: typed GatewayFixture (single boundary cast; runtime object unchanged).
export const asGatewayFixture = (value: unknown): GatewayFixture => value as GatewayFixture;

// Input: same options as gateway fixture(). Output: typed GatewayFixture.
export async function typedFixture(options?: Parameters<typeof fixture>[0]): Promise<GatewayFixture> {
  return asGatewayFixture(await fixture(options));
}

// Gateway settings defaults, validation, and env parsing (input: unknown settings; output: validated settings or fault).
import { fault } from './oauth-client-defaults.ts';


// Retired compaction fields may remain in an existing state file, but are never
// exposed or applied. Do not rewrite operator state merely to upgrade runtime.
const LEGACY_DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

export type GatewaySettings = {
  host: string;
  port: number;
  timeoutMs: number;
  maxConcurrent: number;
  maxBodyBytes: number;
  maxPromptBytes: number;
  maxRequestImages: number;
  continuation: boolean;
  allowRemoteImages: boolean;
  mcpEnabled: boolean;
  nativeYoutubeEnabled: boolean;
  prefixCacheEnabled: boolean;
  queueWaitMs: number;
  queueMaxPending: number;
  downgradeBackoffRetries: number;
  sessionTtlMs: number;
  maxSessions: number;
}

export function currentStoredSettings(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fault('INVALID_SETTINGS');
  const current: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  delete current.contextCompaction;
  delete current.compactionThresholdBytes;
  if (current.maxBodyBytes === LEGACY_DEFAULT_MAX_BODY_BYTES) current.maxBodyBytes = defaults.maxBodyBytes;
  return current;
}
export const defaults: Readonly<GatewaySettings> = Object.freeze({
  host: "127.0.0.1",
  port: 18989,
  timeoutMs: 180000,
  maxConcurrent: 8,
  maxBodyBytes: 128 * 1024 * 1024,
  maxPromptBytes: 0,
  maxRequestImages: 24,
  continuation: false,
  allowRemoteImages: false,
  mcpEnabled: true,
  nativeYoutubeEnabled: false,
  prefixCacheEnabled: false,
  queueWaitMs: 0,
  queueMaxPending: 16,
  downgradeBackoffRetries: 0,
  sessionTtlMs: 3600000,
  maxSessions: 256,
});
export function parseNativeYoutubeEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "1") return true;
  if (raw === "0") return false;
  throw fault("INVALID_NATIVE_YOUTUBE");
}
export function parsePrefixCacheEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "1") return true;
  if (raw === "0") return false;
  throw fault("INVALID_PREFIX_CACHE");
}
function parseStrictIntEnv(raw: string | undefined, code: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) throw fault(code);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw fault(code);
  return n;
}
export function parseQueueWaitMsEnv(raw: string | undefined): number | undefined {
  const n = parseStrictIntEnv(raw, "INVALID_QUEUE_WAIT_MS");
  if (n === undefined) return undefined;
  if (n !== 0 && (n < 100 || n > 90000)) throw fault("INVALID_QUEUE_WAIT_MS");
  return n;
}
export function parseQueueMaxPendingEnv(raw: string | undefined): number | undefined {
  const n = parseStrictIntEnv(raw, "INVALID_QUEUE_MAX_PENDING");
  if (n === undefined) return undefined;
  if (n < 1 || n > 32) throw fault("INVALID_QUEUE_MAX_PENDING");
  return n;
}
export function parseDowngradeBackoffRetriesEnv(raw: string | undefined): number | undefined {
  const n = parseStrictIntEnv(raw, "INVALID_DOWNGRADE_BACKOFF_RETRIES");
  if (n === undefined) return undefined;
  if (n < 0 || n > 2) throw fault("INVALID_DOWNGRADE_BACKOFF_RETRIES");
  return n;
}
export function validateSettings(input: unknown, { partial = false }: { partial?: boolean | undefined } = {}): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw fault("INVALID_SETTINGS");
  const allowed = partial
    ? [
        "timeoutMs",
        "maxConcurrent",
        "continuation",
        "allowRemoteImages",
        "mcpEnabled",
        "nativeYoutubeEnabled",
        "prefixCacheEnabled",
        "queueWaitMs",
        "queueMaxPending",
        "downgradeBackoffRetries",
        "sessionTtlMs",
        "maxSessions",
        "maxPromptBytes",
        "maxRequestImages",
      ]
    : Object.keys(defaults);
  if (Object.keys(input).some((k) => !allowed.includes(k)))
    throw fault("UNSUPPORTED_SETTING");
  const ranges: Record<string, readonly [number, number]> = {
    port: [0, 65535],
    timeoutMs: [1000, 600000],
    maxConcurrent: [1, 64],
    maxBodyBytes: [1024, 256 * 1024 * 1024],
    maxPromptBytes: [0, 16 * 1024 * 1024],
    maxRequestImages: [0, 256],
    queueMaxPending: [1, 32],
    downgradeBackoffRetries: [0, 2],
    sessionTtlMs: [1000, 86400000],
    maxSessions: [1, 4096],
  };
  for (const [k, v] of Object.entries(input)) {
    if (k === "host") {
      if (
        typeof v !== "string" ||
        !["127.0.0.1", "0.0.0.0", "::1", "::"].includes(v)
      )
        throw fault("INVALID_BIND_HOST");
    } else if (k === "continuation") {
      if (typeof v !== "boolean") throw fault("INVALID_SETTINGS");
      if (v) throw fault("UNSUPPORTED_CONTINUATION");
    } else if (k === "allowRemoteImages" || k === "mcpEnabled" || k === "nativeYoutubeEnabled" || k === "prefixCacheEnabled") {
      if (typeof v !== "boolean") throw fault("INVALID_SETTINGS");
    } else if (k === "queueWaitMs") {
      if (!Number.isSafeInteger(v) || (v !== 0 && ((v as number) < 100 || (v as number) > 90000)))
        throw fault("INVALID_SETTINGS");
    } else {
      const range = ranges[k];
      if (range === undefined || !Number.isSafeInteger(v) || (v as number) < range[0] || (v as number) > range[1])
        throw fault("INVALID_SETTINGS");
    }
  }
  return input as Record<string, unknown>;
}

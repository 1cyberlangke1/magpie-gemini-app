import { ACCOUNT_MODELS, isProviderRejection } from "./provider-state.ts";
import { METADATA_ERROR_CODES } from "./native-search-metadata.ts";
import { isExplicitQuotaFailure } from "./quota-failover.ts";

export const TELEMETRY_ERROR_CATEGORIES = Object.freeze([
  "quota",
  "auth",
  "precondition",
  "transient",
  "soft_error",
  "protocol",
  "other",
]);

export type TelemetryErrorCategory = "quota" | "auth" | "precondition" | "transient" | "soft_error" | "protocol" | "other";

export interface TelemetryEntry {
  requests: number;
  successes: number;
  failures: number;
  inFlight: number;
  outputBytes: number;
  retries: number;
  softErrors: number;
  quotaErrors: number;
  errorCounts: Record<TelemetryErrorCategory, number>;
  lastUsedAt: number | null;
}

export type TelemetryMatrix = Record<string, TelemetryEntry>;

export interface TelemetryErrorView {
  code?: unknown;
  status?: unknown;
  grpcStatus?: unknown;
  partialResult?: unknown;
  nativeEvidence?: { upstreamHttpStatus?: unknown; grpcStatus?: unknown; wireEnded?: unknown } | null | undefined;
}

export interface TelemetrySnapshot {
  zeroPromptLogging: true;
  models: string[];
  byModel: TelemetryMatrix;
}

const ACCOUNT_MODEL_IDS: readonly string[] = ACCOUNT_MODELS;

const QUOTA_CODES = new Set([
  "NATIVE_QUOTA_EXHAUSTED",
  "NATIVE_QUOTA_INSUFFICIENT",
  "NATIVE_RATE_LIMITED",
  "RATE_LIMITED",
  "UPSTREAM_QUOTA",
  "QUOTA_EXHAUSTED",
]);

const AUTH_CODES = new Set([
  "NATIVE_PERMISSION_OR_AUTH",
  "NATIVE_AUTH_REJECTED",
  "NATIVE_PERMISSION_REJECTED",
  "NATIVE_CREDENTIAL_REQUIRED",
  "ACCOUNT_LOGIN_REQUIRED",
  "NATIVE_AUTH_FAILED",
  "AUTH_REQUIRED",
  "INVALID_API_KEY",
  "INVALID_OWNER",
]);

const TRANSIENT_CODES = new Set([
  "NATIVE_CONNECTION_FAILED",
  "NATIVE_STREAM_FAILED",
  "NATIVE_STREAM_RESET",
  "NATIVE_STREAM_CLOSED_EARLY",
  "NATIVE_HTTP_REJECTED",
  "NATIVE_TRANSPORT_TIMEOUT",
  "NATIVE_TURN_TIMEOUT",
  "OAUTH_REFRESH_FAILED",
  "UPSTREAM_UNAVAILABLE",
  "NATIVE_UPSTREAM_UNAVAILABLE",
  "NATIVE_TURN_FAILED",
  "NATIVE_TURN_ABORTED",
  "REQUEST_CANCELLED",
]);

const PROTOCOL_CODES = new Set([
  "MALFORMED_TOOL_CALL",
  "INVALID_TOOL_JSON",
  "TRUNCATED_TOOL_CALL",
  "INVALID_TOOL_CALL",
  "INVALID_TOOL_ARGUMENTS",
  "UNDECLARED_TOOL",
  "TOOL_ARGUMENT_SCHEMA_MISMATCH",
  "TOOL_CHOICE_NOT_SATISFIED",
  "TOOL_CHOICE_MISMATCH",
  "TOOL_CALL_NOT_ALLOWED",
  "PARALLEL_TOOL_CALLS_DISABLED",
  "TOOL_PROTOCOL_VIOLATION",
  "INVALID_STRUCTURED_OUTPUT",
  "INVALID_STRUCTURED_OUTPUT_JSON",
  "STRUCTURED_OUTPUT_INVALID",
  "STRUCTURED_OUTPUT_SCHEMA_MISMATCH",
  "STRUCTURED_OUTPUT_SCHEMA_VIOLATION",
  "STRUCTURED_OUTPUT_VALIDATION_FAILED",
  "INVALID_NATIVE_RESPONSE",
  "INVALID_NATIVE_EVENT",
  "NON_MONOTONIC_NATIVE_RESPONSE",
  "MISSING_NATIVE_MODE_EVIDENCE",
  "MODEL_DOWNGRADE_REJECTED",
  "NATIVE_SEARCH_NOT_OBSERVED",
  "NATIVE_YOUTUBE_NOT_OBSERVED",
  "UNSUPPORTED_NATIVE_TOOL_EVENT",
  "UNSUPPORTED_NATIVE_TOOL_REPORT",
  "INVALID_NATIVE_THINKING_LEVEL",
  "EMPTY_NATIVE_RESPONSE",
  "INCOMPLETE_NATIVE_RESPONSE",
  "NATIVE_OUTPUT_NOT_TEXT",
  "NATIVE_RESPONSE_REFUSED",
  "NATIVE_RESPONSE_LIMIT",
  "RESPONSE_TOO_LARGE",
  "NATIVE_METADATA_LIMIT",
  "NATIVE_TOOL_STATUS_LIMIT",
  "NATIVE_THINKING_MISMATCH",
  "NATIVE_ASYNC_RESPONSE_UNSUPPORTED",
  "NATIVE_FRAME_REJECTED",
  "NATIVE_INVALID_STATUS",
  "NATIVE_RECEIVE_LIMIT",
  "NATIVE_READER_BUSY",
  "NATIVE_TEXT_SNAPSHOT_TOOLS_FORBIDDEN",
  "INVALID_NATIVE_IMAGE_UPLOAD",
  "NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE",
  ...Object.values(METADATA_ERROR_CODES),
]);

function createEmptyEntry(): TelemetryEntry {
  return {
    requests: 0,
    successes: 0,
    failures: 0,
    inFlight: 0,
    outputBytes: 0,
    retries: 0,
    softErrors: 0,
    quotaErrors: 0,
    errorCounts: {
      quota: 0,
      auth: 0,
      precondition: 0,
      transient: 0,
      soft_error: 0,
      protocol: 0,
      other: 0,
    },
    lastUsedAt: null,
  };
}

function cloneEntry(entry: TelemetryEntry): TelemetryEntry {
  return {
    ...entry,
    errorCounts: { ...entry.errorCounts },
  };
}

function createAccountMatrix(): TelemetryMatrix {
  return Object.fromEntries(ACCOUNT_MODEL_IDS.map((model) => [model, createEmptyEntry()]));
}

function cloneAccountMatrix(matrix: TelemetryMatrix | null | undefined): TelemetryMatrix {
  return Object.fromEntries(
    ACCOUNT_MODEL_IDS.map((model) => [model, cloneEntry(matrix?.[model] ?? createEmptyEntry())]),
  );
}

/**
 * Measure byte size strictly from output content and serialized tool call metadata.
 * Never retains, logs, or inspects prompt or response text.
 */
export function measureOutputBytes(result: unknown): number {
  if (!result || typeof result !== "object") return 0;
  const view = result as { content?: unknown; calls?: unknown };
  const content = typeof view.content === "string" ? view.content : "";
  let bytes = Buffer.byteLength(content);
  if (Array.isArray(view.calls)) {
    for (const call of view.calls as unknown[]) {
      if (call !== undefined) {
        const serialized = JSON.stringify(call);
        if (serialized) bytes += Buffer.byteLength(serialized);
      }
    }
  }
  return bytes;
}

/**
 * Classify an error strictly by structured status/code fields for telemetry counters.
 */
export function classifyTelemetryError(error: TelemetryErrorView | null | undefined): TelemetryErrorCategory {
  const code = typeof error?.code === "string" ? error.code : "";
  if (code === "NATIVE_SOFT_ERROR_RESPONSE") return "soft_error";
  if (
    isExplicitQuotaFailure(error) ||
    error?.status === 429 ||
    error?.grpcStatus === 8 ||
    QUOTA_CODES.has(code)
  ) {
    return "quota";
  }
  if (error?.status === 401 || error?.status === 403 || AUTH_CODES.has(code)) {
    return "auth";
  }
  if (
    PROTOCOL_CODES.has(code) ||
    code.startsWith("STRUCTURED_OUTPUT_") ||
    code.endsWith("_STRUCTURED_OUTPUT") ||
    code.startsWith("METADATA_")
  ) {
    return "protocol";
  }
  if (code === "NATIVE_PRECONDITION_REQUIRED" || isProviderRejection(error)) {
    return "precondition";
  }
  if (TRANSIENT_CODES.has(code)) return "transient";
  return "other";
}

/**
 * Bounded in-memory telemetry tracking request, byte, retry, and failure counters
 * across (accountId, model) pairs and gateway-wide model totals without retaining
 * prompt text, response text, or credential data.
 */
export class ModelTelemetry {
  #now: () => number;
  #maxAccounts: number;
  #byAccount = new Map<string, TelemetryMatrix>();
  #byModel: TelemetryMatrix = createAccountMatrix();
  #forgotten = new Set<string>();

  constructor({ now = () => Date.now(), maxAccounts = 1024 }: { now?: (() => number) | undefined; maxAccounts?: number | undefined } = {}) {
    this.#now = now;
    this.#maxAccounts = Number.isInteger(maxAccounts) && maxAccounts > 0 ? maxAccounts : 1024;
  }

  #accountTotalInFlight(matrix: TelemetryMatrix): number {
    let total = 0;
    for (const model of ACCOUNT_MODEL_IDS) total += matrix[model]?.inFlight ?? 0;
    return total;
  }

  #evictIdleIfFull(): void {
    if (this.#byAccount.size < this.#maxAccounts) return;
    for (const [id, matrix] of this.#byAccount) {
      if (this.#accountTotalInFlight(matrix) === 0) {
        this.#byAccount.delete(id);
        this.#forgotten.delete(id);
        if (this.#byAccount.size < this.#maxAccounts) return;
      }
    }
  }

  #touchAccount(accountId: string): TelemetryMatrix {
    let matrix = this.#byAccount.get(accountId);
    if (!matrix) {
      this.#evictIdleIfFull();
      matrix = createAccountMatrix();
    } else {
      this.#byAccount.delete(accountId);
    }
    this.#byAccount.set(accountId, matrix);
    return matrix;
  }

  #cleanupIfForgotten(accountId: string): void {
    if (!this.#forgotten.has(accountId)) return;
    const matrix = this.#byAccount.get(accountId);
    if (!matrix || this.#accountTotalInFlight(matrix) === 0) {
      this.#byAccount.delete(accountId);
      this.#forgotten.delete(accountId);
    }
  }

  #pairs(accountId: string, model: string): [TelemetryEntry, TelemetryEntry] | null {
    if (!ACCOUNT_MODEL_IDS.includes(model) || typeof accountId !== "string" || !accountId) {
      return null;
    }
    const matrix = this.#touchAccount(accountId);
    return [matrix[model] as TelemetryEntry, this.#byModel[model] as TelemetryEntry];
  }

  start(accountId: string, model: string, { isRetry = false }: { isRetry?: boolean | undefined } = {}): void {
    const entries = this.#pairs(accountId, model);
    if (!entries) return;
    this.#forgotten.delete(accountId);
    const at = this.#now();
    for (const entry of entries) {
      entry.requests++;
      entry.inFlight++;
      if (isRetry) entry.retries++;
      entry.lastUsedAt = at;
    }
  }

  succeed(accountId: string, model: string, result: unknown): void {
    const entries = this.#pairs(accountId, model);
    if (!entries) return;
    const bytes = measureOutputBytes(result);
    const at = this.#now();
    for (const entry of entries) {
      if (entry.inFlight > 0) entry.inFlight--;
      entry.successes++;
      entry.outputBytes += bytes;
      entry.lastUsedAt = at;
    }
    this.#cleanupIfForgotten(accountId);
  }

  fail(accountId: string, model: string, error: TelemetryErrorView): void {
    const entries = this.#pairs(accountId, model);
    if (!entries) return;
    const category = classifyTelemetryError(error);
    const partialBytes = measureOutputBytes(error?.partialResult);
    const at = this.#now();
    for (const entry of entries) {
      if (entry.inFlight > 0) entry.inFlight--;
      entry.failures++;
      entry.outputBytes += partialBytes;
      entry.errorCounts[category]++;
      if (category === "soft_error") entry.softErrors++;
      if (category === "quota") entry.quotaErrors++;
      entry.lastUsedAt = at;
    }
    this.#cleanupIfForgotten(accountId);
  }

  /**
   * Drop per-account counters once all in-flight attempts finish while preserving
   * gateway-wide byModel totals.
   */
  forgetAccount(accountId: string): void {
    const matrix = this.#byAccount.get(accountId);
    if (!matrix) {
      this.#forgotten.delete(accountId);
      return;
    }
    if (this.#accountTotalInFlight(matrix) === 0) {
      this.#byAccount.delete(accountId);
      this.#forgotten.delete(accountId);
    } else {
      this.#forgotten.add(accountId);
    }
  }

  hasAccount(accountId: string): boolean {
    return this.#byAccount.has(accountId);
  }

  account(accountId: string): TelemetryMatrix {
    return cloneAccountMatrix(this.#byAccount.get(accountId));
  }

  snapshot(): TelemetrySnapshot {
    return {
      zeroPromptLogging: true,
      models: [...ACCOUNT_MODEL_IDS],
      byModel: cloneAccountMatrix(this.#byModel),
    };
  }
}

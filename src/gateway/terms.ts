// Native Gemini main-service terms only. Triggered by a user-initiated OAuth login.
import crypto from "node:crypto";
import { parse, lengthDelimited as message, varintField as integer } from "../../native-wire/protobuf.ts";
import { buildRequestMetadata } from "../../native-wire/robin-current.ts";
import { sanitizeUpstreamMessage } from "./native-evidence.ts";
import { connectHttp2, resolveOutboundUserAgent } from "./outbound-proxy.ts";
import { classifyUnaryGrpcOutcome, sendUnaryGrpcRaw } from "./unary-grpc-transport.ts";
export const TERMS_VERSION_RPC = "/assistant.mobile.robin.RobinService/GetTermsOfServiceVersion";
export const TERMS_ACCEPT_RPC = "/assistant.mobile.robin.RobinService/AcceptTermsOfService";
const origin = "https://robinfrontend-pa.googleapis.com";
/** 输入：错误码与状态；输出：带 termsEvidence 槽位的错误；行为：证据在结算时回填。 */
export interface SafeTermsEvidence {
  operation: string;
  upstreamHttpStatus: number | null;
  grpcStatus: number | null;
  upstreamMessage: string | null;
  rstCode?: number;
}
export interface TermsFailure extends Error {
  code: string;
  status: number;
  termsEvidence?: SafeTermsEvidence | null;
}
export interface TermsRpcOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
  userAgent?: string | undefined;
}
export type TermsRpcFunction = (accessToken: string, rpc: string, payload: Buffer, options?: TermsRpcOptions) => Promise<Buffer>;
const fail = (code: string, status: number = 502): TermsFailure => Object.assign(new Error(code), { code, status });
const SAFE = new Set(["TOS_CREDENTIAL_REQUIRED", "TOS_CANCELLED", "TOS_TIMEOUT", "TOS_RATE_LIMITED", "TOS_AUTH_REJECTED", "TOS_HTTP_REJECTED", "TOS_INVALID_STATUS", "TOS_PRECONDITION_REQUIRED", "TOS_UPSTREAM_REJECTED", "TOS_CONNECTION_FAILED", "TOS_STREAM_RESET", "TOS_STREAM_FAILED", "TOS_STREAM_CLOSED_EARLY", "TOS_RESPONSE_TOO_LARGE", "TOS_INVALID_RESPONSE", "TOS_INCOMPLETE_RESPONSE", "TOS_VERSION_MISSING", "TOS_COMPLETION_FAILED"]);
/** 输入：任意错误；输出：安全错误码；行为：未知一律归一为完成失败。 */
export const termsFailureCode = (error: unknown): string => {
  if (typeof error !== "object" || error === null) return "TOS_COMPLETION_FAILED";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && SAFE.has(code) ? code : "TOS_COMPLETION_FAILED";
};
export async function termsRpc(accessToken: string, rpc: string, payload: Buffer, { signal, timeoutMs = 10000, connect = connectHttp2, userAgent = resolveOutboundUserAgent() }: TermsRpcOptions = {}): Promise<Buffer> {
  if (![TERMS_VERSION_RPC, TERMS_ACCEPT_RPC].includes(rpc) || !Buffer.isBuffer(payload) || payload.length > 4096) throw fail("TOS_INVALID_RESPONSE");
  if (typeof accessToken !== "string" || !accessToken || accessToken.length > 65536 || /\s/.test(accessToken)) throw fail("TOS_CREDENTIAL_REQUIRED", 401);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) throw fail("TOS_INVALID_RESPONSE", 400);
  if (signal?.aborted) throw fail("TOS_CANCELLED", 499);
  const outcome = await sendUnaryGrpcRaw({
    origin,
    rpcPath: rpc,
    accessToken,
    payload,
    timeoutMs,
    signal,
    connect,
    userAgent,
    failFastStatus: true,
    watchSocketEarlyClose: true,
    unrefTimer: false,
  });
  const classified = classifyUnaryGrpcOutcome(outcome);
  if (classified) {
    const error = fail(`TOS_${classified.suffix}`, classified.status);
    error.termsEvidence = safeTermsEvidence({
      operation: rpc === TERMS_VERSION_RPC ? "version" : "accept",
      upstreamHttpStatus: outcome.httpStatus,
      grpcStatus: outcome.grpcStatus,
      upstreamMessage: outcome.grpcMessage,
      rstCode: outcome.rstCode,
    });
    throw error;
  }
  return outcome.frame as Buffer;
}
/** 输入：protobuf 载荷；输出：字段数组；行为：超限统一抛 TOS_INVALID_RESPONSE。 */
function fields(payload: Buffer): ReturnType<typeof parse> {
  if (!Buffer.isBuffer(payload) || payload.length > 512 * 1024) throw fail("TOS_INVALID_RESPONSE");
  try { return parse(payload); } catch { throw fail("TOS_INVALID_RESPONSE"); }
}
function one(list: ReturnType<typeof parse>, number: number, wire: number): ReturnType<typeof parse>[number] | undefined {
  const found = list.filter(f => f.number === number);
  if (found.length > 1 || found.some(f => f.wire !== wire)) throw fail("TOS_INVALID_RESPONSE");
  return found[0];
}
function versionValue(field: ReturnType<typeof parse>[number] | undefined): number | null {
  if (!field) return null;
  let value = 0n;
  const lastByte = field.payload.at(-1);
  if (!field.payload.length || field.payload.length > 5 || (lastByte !== undefined && (lastByte & 128))) throw fail("TOS_INVALID_RESPONSE");
  for (let i = 0; i < field.payload.length; i++) { const byte = field.payload[i] as number; value |= BigInt(byte & 127) << BigInt(i * 7); }
  if (value > 0x7fffffffn) throw fail("TOS_INVALID_RESPONSE");
  return value > 0n ? Number(value) : null;
}
function termsMetadata(language: string): Buffer {
  // Same implemented client/surface as the gateway's native generation codec.
  // Do not borrow a device ID, App version, audit token or consent flag.
  return buildRequestMetadata({ clientType: 21, uiSource: 1, languageCode: language, interfaceLanguageCode: language });
}
/** 输入：令牌与语言/RPC 注入；输出：版本与响应哈希；行为：无任一版本字段即失败。 */
export interface FetchGoogleTermsVersionOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  rpc?: TermsRpcFunction | undefined;
  language?: string | undefined;
}
export interface GoogleTermsVersion {
  version: number | null;
  legacyVersion: number | null;
  versionResponseSha256: string;
}
export async function fetchGoogleTermsVersion(accessToken: string, { signal, timeoutMs, rpc = termsRpc, language = "en" }: FetchGoogleTermsVersionOptions = {}): Promise<GoogleTermsVersion> {
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(language) || language.length > 35) throw fail("TOS_INVALID_RESPONSE");
  if (signal?.aborted) throw fail("TOS_CANCELLED", 499);
  const rpcOptions = { signal, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
  const response = await rpc(accessToken, TERMS_VERSION_RPC, Buffer.concat([message(1, Buffer.from(language)), message(2, termsMetadata(language))]), rpcOptions);
  const fs = fields(response), version = versionValue(one(fs, 1, 0)), legacyVersion = versionValue(one(fs, 2, 0));
  for (const n of [3, 4, 5]) one(fs, n, 2);
  if (version === null && legacyVersion === null) throw fail("TOS_VERSION_MISSING");
  return { version, legacyVersion, versionResponseSha256: crypto.createHash("sha256").update(response).digest("hex") };
}
/** 输入：令牌与接受前钩子/时钟；输出：已接受条款摘要；行为：先读版本再接受。 */
export interface AcceptGoogleMainTermsOptions extends FetchGoogleTermsVersionOptions {
  beforeAccept?: (() => void) | undefined;
  now?: (() => number) | undefined;
}
export type AcceptedGoogleMainTerms = {
  status: string;
  version: number;
  legacyVersion: number;
  versionResponseSha256: string;
  acceptedAt: string;
}
export async function acceptGoogleMainTerms(accessToken: string, { signal, timeoutMs, rpc = termsRpc, beforeAccept = () => {}, now = Date.now, language = "en" }: AcceptGoogleMainTermsOptions = {}): Promise<AcceptedGoogleMainTerms> {
  const current = await fetchGoogleTermsVersion(accessToken, { signal, ...(timeoutMs !== undefined ? { timeoutMs } : {}), rpc, language });
  const versionNo = current.legacyVersion;
  if (versionNo === null) throw fail("TOS_VERSION_MISSING");
  if (signal?.aborted) throw fail("TOS_CANCELLED", 499);
  beforeAccept();
  const at = now(), seconds = Math.floor(at / 1000), nanos = (at % 1000) * 1000000;
  if (!Number.isSafeInteger(at) || at < 0) throw fail("TOS_INVALID_RESPONSE");
  // The native main-terms builder uses the numeric oneof setter (wire 6),
  // not the old standalone enum (wire 1). Locale is already in metadata.
  const userAgent = resolveOutboundUserAgent();
  const body = Buffer.concat([
    message(4, Buffer.from(userAgent)), integer(5, 21),
    integer(6, versionNo), message(7, termsMetadata(language)),
    message(10, Buffer.concat([integer(1, seconds), ...(nanos ? [integer(2, nanos)] : [])])),
  ]);
  const rpcOptions = { signal, ...(timeoutMs !== undefined ? { timeoutMs } : {}), userAgent };
  const accepted = fields(await rpc(accessToken, TERMS_ACCEPT_RPC, body, rpcOptions));
  one(accepted, 1, 2);
  return { status: "accepted", version: versionNo, legacyVersion: versionNo, versionResponseSha256: current.versionResponseSha256, acceptedAt: new Date(at).toISOString() };
}

/** 输入：任意条款状态；输出：安全摘要；行为：未知状态归一为 unknown。 */
export interface SafeTerms {
  status: string;
  version: number | null;
  legacyVersion: number | null;
  acceptedAt: string | null;
  errorCode: string | null;
  evidence: SafeTermsEvidence | null;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
export function safeTerms(value: unknown): SafeTerms {
  const record: Record<string, unknown> = isRecord(value) ? value : {};
  const version = (v: unknown): number | null => Number.isSafeInteger(v) && typeof v === "number" && v > 0 && v <= 0x7fffffff ? v : null;
  const time = (v: unknown): string | null => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v ? v : null;
  const statusValue = record.status;
  const errorCode = record.errorCode;
  return { status: typeof statusValue === "string" && ["accepted", "error"].includes(statusValue) ? statusValue : "unknown", version: version(record.version), legacyVersion: version(record.legacyVersion), acceptedAt: time(record.acceptedAt), errorCode: typeof errorCode === "string" && SAFE.has(errorCode) ? errorCode : null, evidence: safeTermsEvidence(record.evidence) };
}

/** 输入：任意证据；输出：白名单证据或 null；行为：operation 不在白名单直接丢弃。 */
export function safeTermsEvidence(value: unknown): SafeTermsEvidence | null {
  if (!isRecord(value)) return null;
  if (typeof value.operation !== "string" || !["version", "accept"].includes(value.operation)) return null;
  const operation: string = value.operation;
  const bounded = (v: unknown, min: number, max: number): number | null => Number.isSafeInteger(v) && typeof v === "number" && v >= min && v <= max ? v : null;
  const rstCode = bounded(value.rstCode, 1, 0xffffffff);
  return {
    operation,
    upstreamHttpStatus: bounded(value.upstreamHttpStatus, 100, 599),
    grpcStatus: bounded(value.grpcStatus, 0, 16),
    upstreamMessage: sanitizeUpstreamMessage(value.upstreamMessage),
    ...(rstCode !== null ? { rstCode } : {}),
  };
}

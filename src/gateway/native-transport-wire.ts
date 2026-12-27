/** Native turn wire framing and protocol constants.
 * Split from native-transport.ts by responsibility: this module owns the
 * pure request-byte construction (initial message + prompt text + trailer
 * frame) and connection-attempt timeout tuning; the transport module owns
 * the live HTTP/2 stream lifecycle.
 */
import net from "node:net";
import zlib from "node:zlib";
import { promisify } from "node:util";
import {
  lengthDelimited as m,
  varintField as v,
  varint,
  MAX_MESSAGE_BYTES,
} from "../../native-wire/protobuf.ts";
import {
  frameGrpcMessage,
  NATIVE_VERSION,
} from "../../native-wire/robin-current.ts";
import { fault } from "./oauth-client-defaults.ts";

const gzipAsync = promisify(zlib.gzip);
const MAX_TURN_WIRE_BYTES = 16 * 1024 * 1024;
const DEFAULT_HTTP2_CONNECT_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_ENV = "GEMINI_CONNECT_TIMEOUT_MS";
const OPENCODE_CONNECT_TIMEOUT_ENV = "OPENCODE_GEMINI_CONNECT_TIMEOUT_MS";
const GZIP_MIN_FRAME_BYTES = 1024;
const REQUEST_GZIP_ENV = "GEMINI_REQUEST_GZIP";
const OPENCODE_REQUEST_GZIP_ENV = "OPENCODE_GEMINI_REQUEST_GZIP";

export function resolveConnectTimeoutMs(
  connectTimeoutMs: unknown,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (connectTimeoutMs !== undefined && connectTimeoutMs !== null) {
    if (typeof connectTimeoutMs !== "number" || !Number.isSafeInteger(connectTimeoutMs) || connectTimeoutMs < 0) {
      throw fault("INVALID_CONNECT_TIMEOUT");
    }
    return connectTimeoutMs;
  }
  for (const key of [CONNECT_TIMEOUT_ENV, OPENCODE_CONNECT_TIMEOUT_ENV]) {
    const raw = env[key];
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!/^\d{1,9}$/.test(trimmed)) throw fault("INVALID_CONNECT_TIMEOUT");
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value)) throw fault("INVALID_CONNECT_TIMEOUT");
    return value;
  }
  return DEFAULT_HTTP2_CONNECT_TIMEOUT_MS;
}

export function resolveRequestGzip(
  requestGzip: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (typeof requestGzip === "boolean") return requestGzip;
  if (requestGzip !== undefined && requestGzip !== null) {
    throw fault("INVALID_REQUEST_GZIP");
  }
  for (const key of [REQUEST_GZIP_ENV, OPENCODE_REQUEST_GZIP_ENV]) {
    const raw = env[key];
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().toLowerCase();
    if (!normalized) continue;
    return normalized === "1" || normalized === "true";
  }
  return false;
}

export const DEFAULT_HTTP2_PING_INTERVAL_MS = 15_000;
export const DEFAULT_HTTP2_PING_TIMEOUT_MS = 30_000;
export const MAX_HTTP2_PING_INTERVAL_MS = 300_000;
export const MIN_HTTP2_PING_INTERVAL_MS = 1_000;
export const HTTP2_PING_INTERVAL_ENV = "GATEWAY_HTTP2_PING_INTERVAL_MS";
// Operator override for the keepalive PING cadence. `0` disables periodic PING
// entirely. Sub-second values and anything above MAX_HTTP2_PING_INTERVAL_MS are
// rejected rather than silently clamped: `=15` (seconds typo) would otherwise
// blast ~67 PINGs/s and trip upstream `too_many_pings` on the first silent turn.
export function parseHttp2PingIntervalEnv(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d{1,6}$/.test(trimmed)) throw fault("INVALID_HTTP2_PING_INTERVAL");
  const value = Number(trimmed);
  if (value > MAX_HTTP2_PING_INTERVAL_MS || (value > 0 && value < MIN_HTTP2_PING_INTERVAL_MS)) {
    throw fault("INVALID_HTTP2_PING_INTERVAL");
  }
  return value;
}
export function resolveHttp2PingIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  return parseHttp2PingIntervalEnv(env[HTTP2_PING_INTERVAL_ENV]) ?? DEFAULT_HTTP2_PING_INTERVAL_MS;
}
export const MIN_CONNECT_ATTEMPT_TIMEOUT_MS = 5000;
// Node v22 defaults Happy Eyeballs per-family attempt timeout to 250ms, which aborts
// IPv4 connects over high-RTT VPN tunnels when IPv6 returns immediate EHOSTUNREACH.
/** 输入：最小尝试超时；输出：无；行为：仅在默认尝试超时更小时抬升。 */
export function ensureConnectAttemptTimeout(minMs: number = MIN_CONNECT_ATTEMPT_TIMEOUT_MS): void {
  if (
    typeof net.getDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    net.getDefaultAutoSelectFamilyAttemptTimeout() < minMs
  ) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(minMs);
  }
}
ensureConnectAttemptTimeout();
export const NATIVE_ORIGIN = "https://robinfrontend-pa.googleapis.com";
export const NATIVE_RPC =
  "/assistant.mobile.robin.RobinService/ProcessQuery";
// ProcessQuery compatibility snapshot shared with native-wire/robin-current.ts.
// A protocol constant, not a runtime App dependency or copied device identity.
export const NATIVE_COMPATIBILITY_VERSION = NATIVE_VERSION;
const FRAME2_LEAD = Buffer.concat([v(1, 1), varint(1007n * 8n + 2n)]);
const FRAME2_INNER_TAG = varint(1n * 8n + 2n);
const FRAME3_PAYLOAD = Buffer.concat([v(1, 1), m(1007, m(2, Buffer.alloc(0)))]);
const FRAME3_WIRE = frameGrpcMessage(FRAME3_PAYLOAD);

interface TurnFrameMetrics {
  textLenVarint: Buffer;
  outerLenVarint: Buffer;
  frame2Len: number;
  totalBytes: number;
}

function computeTurnFrameMetrics(initial: Buffer, textBytes: Buffer): TurnFrameMetrics {
  if (!Buffer.isBuffer(initial) || initial.length > MAX_MESSAGE_BYTES) {
    throw new RangeError("Message exceeds budget");
  }
  const textLenVarint = varint(textBytes.length);
  const innerLen = FRAME2_INNER_TAG.length + textLenVarint.length + textBytes.length;
  const outerLenVarint = varint(innerLen);
  const frame2Len = FRAME2_LEAD.length + outerLenVarint.length + innerLen;
  if (frame2Len > MAX_MESSAGE_BYTES) {
    throw new RangeError("Message exceeds budget");
  }
  const totalBytes = 5 + initial.length + 5 + frame2Len + FRAME3_WIRE.length;
  if (totalBytes > MAX_TURN_WIRE_BYTES) throw fault("PROMPT_TOO_LARGE", 413);
  return { textLenVarint, outerLenVarint, frame2Len, totalBytes };
}

function writeFrame2Payload(
  target: Buffer,
  offset: number,
  outerLenVarint: Buffer,
  textLenVarint: Buffer,
  textBytes: Buffer,
): number {
  offset += FRAME2_LEAD.copy(target, offset);
  offset += outerLenVarint.copy(target, offset);
  offset += FRAME2_INNER_TAG.copy(target, offset);
  offset += textLenVarint.copy(target, offset);
  offset += textBytes.copy(target, offset);
  return offset;
}

/** 输入：初始帧与提示文本字节；输出：完整三帧 wire；行为：超限抛错不截断。 */
export function buildTurnWire(initial: Buffer, textBytes: Buffer): Buffer {
  const { textLenVarint, outerLenVarint, frame2Len, totalBytes } = computeTurnFrameMetrics(initial, textBytes);
  const wire = Buffer.allocUnsafe(totalBytes);
  let offset = 0;
  wire[offset] = 0;
  wire.writeUInt32BE(initial.length, offset + 1);
  offset += 5;
  offset += initial.copy(wire, offset);
  wire[offset] = 0;
  wire.writeUInt32BE(frame2Len, offset + 1);
  offset += 5;
  offset = writeFrame2Payload(wire, offset, outerLenVarint, textLenVarint, textBytes);
  FRAME3_WIRE.copy(wire, offset);
  return wire;
}

/** 输入：初始帧与提示文本字节；输出：按帧 gzip 压缩后的 wire 与压缩标记；行为：仅在压缩后更小时启用 gzip。 */
export async function buildGzipTurnWire(
  initial: Buffer,
  textBytes: Buffer,
): Promise<{ wire: Buffer; compressed: boolean }> {
  const { textLenVarint, outerLenVarint, frame2Len } = computeTurnFrameMetrics(initial, textBytes);
  const frame2Payload = Buffer.allocUnsafe(frame2Len);
  writeFrame2Payload(frame2Payload, 0, outerLenVarint, textLenVarint, textBytes);
  const rawPayloads = [initial, frame2Payload, FRAME3_PAYLOAD];
  let anyCompressed = false;
  const encodedFrames = await Promise.all(
    rawPayloads.map(async (raw) => {
      if (raw.length < GZIP_MIN_FRAME_BYTES) return { flag: 0, payload: raw };
      const gz = await gzipAsync(raw);
      if (gz.length < raw.length) {
        anyCompressed = true;
        return { flag: 1, payload: gz };
      }
      return { flag: 0, payload: raw };
    }),
  );
  const totalBytes = encodedFrames.reduce((sum, frame) => sum + 5 + frame.payload.length, 0);
  const wire = Buffer.allocUnsafe(totalBytes);
  let offset = 0;
  for (const frame of encodedFrames) {
    wire[offset] = frame.flag;
    wire.writeUInt32BE(frame.payload.length, offset + 1);
    offset += 5;
    offset += frame.payload.copy(wire, offset);
  }
  return { wire, compressed: anyCompressed };
}

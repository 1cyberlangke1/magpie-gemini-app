/** Native turn wire framing and protocol constants.
 * Split from native-transport.ts by responsibility: this module owns the
 * pure request-byte construction (initial message + prompt text + trailer
 * frame) and connection-attempt timeout tuning; the transport module owns
 * the live HTTP/2 stream lifecycle.
 */
import net from "node:net";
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
  if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw.trim())) throw fault("INVALID_HTTP2_PING_INTERVAL");
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value > MAX_HTTP2_PING_INTERVAL_MS) throw fault("INVALID_HTTP2_PING_INTERVAL");
  if (value > 0 && value < MIN_HTTP2_PING_INTERVAL_MS) throw fault("INVALID_HTTP2_PING_INTERVAL");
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
const FRAME3_WIRE = frameGrpcMessage(
  Buffer.concat([v(1, 1), m(1007, m(2, Buffer.alloc(0)))]),
);
/** 输入：初始帧与提示文本字节；输出：完整三帧 wire；行为：超限抛错不截断。 */
export function buildTurnWire(initial: Buffer, textBytes: Buffer): Buffer {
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
  if (totalBytes > 16 * 1024 * 1024) throw fault("PROMPT_TOO_LARGE", 413);
  const wire = Buffer.allocUnsafe(totalBytes);
  let offset = 0;
  wire[offset] = 0;
  wire.writeUInt32BE(initial.length, offset + 1);
  offset += 5;
  offset += initial.copy(wire, offset);
  wire[offset] = 0;
  wire.writeUInt32BE(frame2Len, offset + 1);
  offset += 5;
  offset += FRAME2_LEAD.copy(wire, offset);
  offset += outerLenVarint.copy(wire, offset);
  offset += FRAME2_INNER_TAG.copy(wire, offset);
  offset += textLenVarint.copy(wire, offset);
  offset += textBytes.copy(wire, offset);
  FRAME3_WIRE.copy(wire, offset);
  return wire;
}

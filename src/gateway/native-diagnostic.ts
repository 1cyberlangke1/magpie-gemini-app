// Host-consented, default-off, one logical request. Never retain wire bytes or strings.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { bestEffort } from '../best-effort.ts';

export const NATIVE_DIAGNOSTIC_FILES = Object.freeze({
  arm: 'native-diagnostic.arm.private.json',
  claimed: 'native-diagnostic.claimed.private.json',
  result: 'native-diagnostic.result.private.json',
});
export const NATIVE_DIAGNOSTIC_LIMITS = Object.freeze({
  expiryMs: 24 * 60 * 60 * 1000, attempts: 16, events: 64,
  firstFrames: 8, lastFrames: 8, fieldsPerLayer: 8, scanFieldsPerLayer: 64, reportBytes: 512 * 1024,
});
const L = NATIVE_DIAGNOSTIC_LIMITS;
const eventNames = new Set(['provider_stop', 'provider_cleanup', 'provider_success', 'provider_failure',
  'early_stop_post_tool_hallucination', 'early_stop_post_tool_error',
  'post_complete_idle_finish', 'post_complete_idle_timeout', 'post_tool_error_idle_finish',
  'post_tool_idle_timeout', 'post_output_idle_timeout',
  'transport_open', 'local_stream_close', 'local_session_destroy', 'local_signal_abort', 'local_cancel',
  'transport_failure', 'transport_deadline', 'transport_ping_timeout', 'peer_headers', 'peer_trailers', 'peer_reset',
  'peer_goaway', 'stream_error', 'stream_close', 'stream_end', 'peer_data', 'local_half_close',
  'peer_connection_end', 'peer_connection_close']);
const numberKeys = new Set(['httpStatus', 'grpcStatus', 'rstCode', 'requestedCode', 'goawayCode',
  'bytes', 'mode', 'thinking', 'timeoutMs']);
const failureCodes = new Set(['NATIVE_STREAM_RESET', 'NATIVE_CONNECTION_FAILED', 'NATIVE_STREAM_FAILED',
  'NATIVE_STREAM_CLOSED_EARLY', 'NATIVE_HTTP_REJECTED', 'NATIVE_INVALID_STATUS', 'NATIVE_RECEIVE_LIMIT',
  'NATIVE_FRAME_REJECTED', 'NATIVE_TRANSPORT_TIMEOUT', 'REQUEST_CANCELLED', 'NATIVE_TURN_ABORTED',
  'NATIVE_TURN_TIMEOUT', 'NATIVE_QUOTA_EXHAUSTED', 'NATIVE_QUOTA_INSUFFICIENT', 'NATIVE_RATE_LIMITED',
  'NATIVE_PERMISSION_OR_AUTH', 'MODEL_DOWNGRADE_REJECTED', 'INCOMPLETE_NATIVE_RESPONSE',
  'INVALID_NATIVE_RESPONSE', 'EMPTY_NATIVE_RESPONSE', 'NATIVE_SOFT_ERROR_RESPONSE',
  'NATIVE_AUTH_REJECTED', 'NATIVE_PERMISSION_REJECTED', 'NATIVE_PRECONDITION_REQUIRED',
  'NATIVE_TURN_FAILED', 'NATIVE_UPSTREAM_UNAVAILABLE', 'NATIVE_RESPONSE_LIMIT', 'INVALID_NATIVE_EVENT', 'NATIVE_AUTH_FAILED',
  'NATIVE_READER_BUSY', 'ACCOUNT_LOGIN_REQUIRED', 'OAUTH_REFRESH_FAILED',
  'NATIVE_RESPONSE_REFUSED', 'NATIVE_OUTPUT_NOT_TEXT', 'NATIVE_ASYNC_RESPONSE_UNSUPPORTED',
  'MISSING_NATIVE_MODE_EVIDENCE', 'UNSUPPORTED_NATIVE_TOOL_EVENT', 'INVALID_NATIVE_THINKING_LEVEL',
  'INVALID_NATIVE_IMAGE_UPLOAD', 'NON_MONOTONIC_NATIVE_RESPONSE', 'PARALLEL_TOOL_CALLS_DISABLED',
  'MALFORMED_TOOL_CALL', 'ACCOUNT_COOLDOWN', 'SESSION_ACCOUNT_UNAVAILABLE', 'NO_AVAILABLE_ACCOUNTS']);
/** 输入：任意错误码；输出：白名单码/OTHER/null；行为：未知不透传。 */
const safeCode = (code: unknown): string | null => code == null ? null : typeof code === 'string' && failureCodes.has(code) ? code : 'OTHER_ERROR';
const uint = (value: unknown): boolean => Number.isSafeInteger(value) && typeof value === 'number' && value >= 0 && value <= 0xffffffff;
/** 输入：观察者/方法名/参数；输出：无；行为：观察异常永不影响控制流。 */
export function observeNative(observer: unknown, method: string, ...args: unknown[]): void {
  try {
    const target = observer as Record<string, unknown> | null | undefined;
    const methodFn = target?.[method];
    if (typeof methodFn === 'function') (methodFn as (...callArgs: unknown[]) => unknown).apply(target, args);
  } catch { /* Observability is never control flow. */ }
}

// Scan only fixed envelope/model layers. Skip all values, including strings and IDs.
// Scan at most64 fields per layer, retain8; no generic recursion or text conversion.
/** 输入：任意帧字节；输出：字段元数据；行为：仅扫描固定层级不保留文本。 */
export interface NativeFrameField { layer: number; number: number; wire: number; bytes: number }
export interface NativeFrameMetadataResult {
  invalid?: boolean;
  bytes?: number;
  fields?: NativeFrameField[];
  scalars?: Record<string, number>;
  truncated?: boolean;
  nativeToolsPresent?: boolean;
  refusalPresent?: boolean;
}
export function nativeFrameMetadata(bytes: unknown): NativeFrameMetadataResult {
  if (!Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024) return { invalid: true };
  const result: NativeFrameMetadataResult = { bytes: bytes.length, fields: [], scalars: {} };
  const descended = new Set<number>();
  const varint = (buffer: Buffer, position: number): [bigint, number] => {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      const b = buffer[position++];
      if (b === undefined || (i === 9 && b > 1)) throw Error();
      value |= BigInt(b & 127) << BigInt(i * 7);
      if (!(b & 128)) return [value, position];
    }
    throw Error();
  };
  const scan = (buffer: Buffer, layer: number, descendNumber: number): void => {
    let position = 0, count = 0;
    while (position < buffer.length && count++ < L.scanFieldsPerLayer) {
      let key: bigint; [key, position] = varint(buffer, position);
      const number = Number(key >> 3n), wire = Number(key & 7n);
      if (number < 1 || number > 0x1fffffff) throw Error();
      let start = position, end: number, scalar: bigint = 0n;
      if (wire === 0) [scalar, end] = varint(buffer, position);
      else if (wire === 1 || wire === 5) end = position + (wire === 1 ? 8 : 4);
      else if (wire === 2) {
        let length: bigint; [length, start] = varint(buffer, position);
        if (length > BigInt(buffer.length)) throw Error();
        end = start + Number(length);
      } else throw Error();
      if (end > buffer.length) throw Error();
      if (count <= L.fieldsPerLayer) result.fields?.push({ layer, number, wire, bytes: end - start });
      else result.truncated = true;
      if (layer === 2 && number === 7) result.nativeToolsPresent = true;
      if (layer === 2 && [13, 17].includes(number)) result.refusalPresent = true;
      if ((layer === 2 && [9, 11, 31, 41, 42].includes(number)) || (layer === 3 && number === 19)) {
        if (wire === 0 && scalar <= 0x7fffffffn && result.scalars) result.scalars[`${String(layer)}:${String(number)}`] = Number(scalar);
      }
      if (wire === 2 && number === descendNumber && layer < 3 && !descended.has(layer)) {
        descended.add(layer);
        scan(buffer.subarray(start, end), layer + 1, 1);
      }
      position = end;
    }
    if (position < buffer.length) result.truncated = true;
  };
  try { scan(bytes, 0, 1003); } catch { result.invalid = true; }
  return result;
}

function privateRegular(stat: fs.Stats): boolean {
  return stat.isFile() && (stat.mode & 0o777) === 0o600 &&
    (typeof process.getuid !== 'function' || stat.uid === process.getuid());
}
/** 输入：诊断目录与时钟；输出：追踪对象；行为：默认关闭、仅主机同意时启用。 */
export interface NativeDiagnosticOptions {
  now?: (() => number) | undefined;
  monotonic?: (() => number) | undefined;
}
export interface NativeDiagnosticEventEntry { name: string; atMs: number; [key: string]: unknown }
export interface NativeDiagnosticFrame extends NativeFrameMetadataResult { number: number; atMs: number }
export interface NativeDiagnosticAttempt {
  number: number;
  atMs: number;
  events: NativeDiagnosticEventEntry[];
  tailEvents: NativeDiagnosticEventEntry[];
  eventCount: number;
  frameCount: number;
  firstFrames: NativeDiagnosticFrame[];
  lastFrames: NativeDiagnosticFrame[];
}
export interface NativeDiagnosticReport {
  version: number;
  requestId: string;
  startedAt: number;
  attempts: NativeDiagnosticAttempt[];
  omittedAttempts: number;
  durationMs?: number;
  status?: number | null;
  errorCode?: string | null;
  providerAttempts?: number | null;
  cleanupWindowMs?: number;
  truncated?: boolean;
}
export interface NativeDiagnosticAttemptObserver {
  event(name: string, values?: Record<string, unknown>): void;
  frame(bytes: unknown): void;
}
export interface NativeDiagnosticTrace {
  attempt(): NativeDiagnosticAttemptObserver | null;
  finish(options?: { status?: unknown; errorCode?: unknown; providerAttempts?: unknown }): void;
}
export class NativeDiagnostic {
  directory: string | null;
  now: () => number;
  monotonic: () => number;
  constructor(directory: unknown, { now = Date.now, monotonic = () => performance.now() }: NativeDiagnosticOptions = {}) {
    this.directory = typeof directory === 'string' && directory ? directory : null;
    this.now = now; this.monotonic = monotonic;
  }
  claim(requestId: string): NativeDiagnosticTrace | null {
    if (process.platform === 'win32') return null;
    let fd: number | undefined;
    try {
      if (!this.directory || !/^req_[a-f0-9-]{36}$/.test(requestId)) return null;
      const armPath = path.join(this.directory, NATIVE_DIAGNOSTIC_FILES.arm);
      const armStat = fs.lstatSync(armPath, { throwIfNoEntry: false });
      if (!armStat || !privateRegular(armStat)) return null;
      const directory = fs.lstatSync(this.directory);
      if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) return null;
      const files = {
        arm: path.join(this.directory, NATIVE_DIAGNOSTIC_FILES.arm),
        claimed: path.join(this.directory, NATIVE_DIAGNOSTIC_FILES.claimed),
        result: path.join(this.directory, NATIVE_DIAGNOSTIC_FILES.result),
      };
      if (fs.existsSync(files.claimed) || fs.existsSync(files.result)) return null;
      fd = fs.openSync(files.arm, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!privateRegular(stat) || stat.size > 256 || stat.size < 1) return null;
      const buffer = Buffer.alloc(257);
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (length > 256) return null;
      const arm = JSON.parse(buffer.subarray(0, length).toString('utf8')) as { expiresAt?: unknown; version?: unknown };
      const now = this.now();
      const expiresAt = arm.expiresAt;
      if (Object.keys(arm).sort().join(',') !== 'expiresAt,version' || arm.version !== 1 ||
        typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + L.expiryMs) return null;
      // link is atomic and unlike rename cannot overwrite another process's claim.
      fs.linkSync(files.arm, files.claimed);
      const claimed = fs.lstatSync(files.claimed);
      if (!privateRegular(claimed) || claimed.ino !== stat.ino || claimed.dev !== stat.dev) return null;
      fs.unlinkSync(files.arm);
      return this.trace(requestId, files.result);
    } catch { return null; }
    finally { if (fd !== undefined) { const openFd = fd; bestEffort(() => { fs.closeSync(openFd); }); } }
  }
  trace(requestId: string, destination: string): NativeDiagnosticTrace {
    const started = this.monotonic(), elapsed = (): number => Math.max(0, Math.round(this.monotonic() - started));
    const report: NativeDiagnosticReport = { version: 1, requestId, startedAt: this.now(), attempts: [], omittedAttempts: 0 };
    let finished = false;
    return {
      attempt: (): NativeDiagnosticAttemptObserver | null => {
        if (finished) return null;
        if (report.attempts.length >= L.attempts) { report.omittedAttempts++; return null; }
        const attempt: NativeDiagnosticAttempt = { number: report.attempts.length + 1, atMs: elapsed(), events: [], tailEvents: [],
          eventCount: 0, frameCount: 0, firstFrames: [], lastFrames: [] };
        report.attempts.push(attempt);
        const observer: NativeDiagnosticAttemptObserver = {
          event: (name: string, values: Record<string, unknown> = {}): void => {
            if (!eventNames.has(name)) return;
            const entry: NativeDiagnosticEventEntry = { name, atMs: elapsed() };
            for (const key of numberKeys) if (uint(values[key])) entry[key] = values[key];
            if (values.code !== undefined) entry.code = safeCode(values.code);
            attempt.eventCount++;
            if (attempt.events.length < 48) attempt.events.push(entry);
            else { attempt.tailEvents.push(entry); if (attempt.tailEvents.length > 16) attempt.tailEvents.shift(); }
          },
          frame: (bytes: unknown): void => {
            const frame: NativeDiagnosticFrame = { number: ++attempt.frameCount, atMs: elapsed(), ...nativeFrameMetadata(bytes) };
            if (attempt.firstFrames.length < L.firstFrames) attempt.firstFrames.push(frame);
            else { attempt.lastFrames.push(frame); if (attempt.lastFrames.length > L.lastFrames) attempt.lastFrames.shift(); }
          },
        };
        return observer;
      },
      finish: ({ status, errorCode, providerAttempts }: { status?: unknown; errorCode?: unknown; providerAttempts?: unknown } = {}): void => {
        if (finished) return;
        finished = true;
        const durationMs = elapsed();
        report.durationMs = durationMs;
        report.status = typeof status === 'number' && uint(status) ? status : null;
        report.errorCode = safeCode(errorCode);
        report.providerAttempts = typeof providerAttempts === 'number' && uint(providerAttempts) ? providerAttempts : null;
        // Observe async stream close after existing cleanup without delaying a response.
        setTimeout(() => {
          bestEffort(() => {
            let temporary: string | undefined;
            try {
              report.cleanupWindowMs = elapsed() - durationMs;
              let json = JSON.stringify(report);
              if (Buffer.byteLength(json) > L.reportBytes) {
                report.truncated = true;
                for (const attempt of report.attempts) { attempt.firstFrames = []; attempt.lastFrames = []; }
                json = JSON.stringify(report);
              }
              if (Buffer.byteLength(json) > L.reportBytes) return;
              temporary = destination + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
              fs.writeFileSync(temporary, json, { flag: 'wx', mode: 0o600 });
              fs.linkSync(temporary, destination); // Never overwrite a prior result.
            } finally {
              if (temporary) { const tempPath = temporary; bestEffort(() => { fs.unlinkSync(tempPath); }); }
            }
          });
        }, 300);
        // Keep this single bounded timer referenced so graceful exit writes the result.
      },
    };
  }
}

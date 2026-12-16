// HTTP boundary helpers: Host/probe parsing, JSON body reading, and response writing
// (input: raw headers/body bytes; output: parsed hosts or bounded JSON values).
import net from "node:net";
import type http from "node:http";
import { MAX_IMAGE_GEN_REFERENCE_IMAGES } from './native-image-generation.ts';
import { MAX_VIDEO_GEN_REFERENCE_IMAGES } from './native-video-generation.ts';
import { fault, type GatewaySettings } from './state.ts';
import type { GatewayResponseLike, RequestBodyView } from './app.ts';

export const sensitiveMethods = new Set(["POST", "PATCH", "DELETE", "PUT"]);

export interface ParsedHost {
  hostname: string;
  bareHost: string;
  port: string;
  family: number;
}

export interface ProbeHostRule {
  hostname: string;
  port: string;
}

export function hasDuplicateHostHeader(rawHeaders: string[]): boolean {
  if (!Array.isArray(rawHeaders)) return false;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const headerName = rawHeaders[i] ?? "";
    if (typeof headerName === "string" && headerName.toLowerCase() === "host") {
      count++;
      if (count > 1) return true;
    }
  }
  return false;
}
/** Parse and canonicalize an HTTP Host header while keeping explicit default ports intact. */
export function parseHostHeader(raw: unknown): ParsedHost | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 255)
    return null;
  if (raw.startsWith("[")) {
    const match = raw.match(/^\[([0-9a-fA-F:.]+)\](?::([1-9][0-9]{0,4}))?$/);
    const ipPart = match?.[1] ?? "";
    if (!match || net.isIP(ipPart) !== 6) return null;
    const port = match[2] ?? "";
    if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
    let parsed: URL;
    try {
      parsed = new URL(`http://[${ipPart}]`);
    } catch {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    return { hostname, bareHost: hostname.slice(1, -1), port, family: 6 };
  }
  const match = raw.match(/^([A-Za-z0-9._-]+)(?::([1-9][0-9]{0,4}))?$/);
  if (!match) return null;
  const hostPart = match[1] ?? "";
  const port = match[2] ?? "";
  if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
  let parsed: URL;
  try {
    parsed = new URL(`http://${hostPart}`);
  } catch {
    return null;
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.port
  )
    return null;
  const hostname = parsed.hostname.toLowerCase();
  // Reject non-canonical IPv4 shorthand forms such as 127.1 or 2130706433.
  if (hostPart.toLowerCase() !== hostname) return null;
  return { hostname, bareHost: hostname, port, family: net.isIP(hostname) };
}
export function isPrivateIPv4Bytes(a: number, b: number): boolean {
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}
export function parseIPv6Words(bareHost: string): number[] | null {
  const halves = bareHost.split("::");
  if (halves.length > 2) return null;
  const leftPart = halves[0] ?? "";
  const rightPart = halves[1] ?? "";
  const left = leftPart ? leftPart.split(":") : [];
  const right = rightPart ? rightPart.split(":") : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [
    ...left,
    ...Array.from({ length: missing }, () => "0"),
    ...right,
  ];
  return groups.length === 8 ? groups.map((g) => parseInt(g, 16)) : null;
}
/** Parse optional GATEWAY_ALLOWED_PROBE_HOSTS (comma-separated string or array of host[:port]). */
export function parseProbeHosts(value: unknown): readonly ProbeHostRule[] {
  if (value === undefined || value === null || value === "")
    return Object.freeze([]);
  let items: unknown[];
  if (Array.isArray(value)) {
    if (value.length === 0) return Object.freeze([]);
    items = value;
  } else if (typeof value === "string") {
    if (Buffer.byteLength(value) > 8192) throw fault("INVALID_PROBE_HOSTS", 400);
    items = value.split(",").map((s) => s.trim());
  } else {
    throw fault("INVALID_PROBE_HOSTS", 400);
  }
  if (items.length > 64) throw fault("INVALID_PROBE_HOSTS", 400);
  const rules: ProbeHostRule[] = [];
  for (const entry of items) {
    let raw: string;
    const candidate = entry as { hostname?: unknown; port?: unknown } | null;
    if (typeof entry === "string") {
      raw = entry.trim();
    } else if (
      candidate &&
      typeof candidate === "object" &&
      !Array.isArray(candidate) &&
      typeof candidate.hostname === "string" &&
      typeof candidate.port === "string"
    ) {
      raw = candidate.port ? `${candidate.hostname}:${candidate.port}` : candidate.hostname;
    } else {
      throw fault("INVALID_PROBE_HOSTS", 400);
    }
    const parsed = parseHostHeader(raw);
    if (!parsed) throw fault("INVALID_PROBE_HOSTS", 400);
    rules.push(Object.freeze({ hostname: parsed.hostname, port: parsed.port }));
  }
  return Object.freeze(rules);
}
/** Return true for built-in container/internal probe hosts or explicitly configured probe hosts. */
export function isInternalProbeHost(parsedHost: ParsedHost, customProbeHosts: readonly ProbeHostRule[] = []): boolean {
  if (
    customProbeHosts.some(
      (rule) =>
        rule.hostname === parsedHost.hostname &&
        (rule.port === "" || (parsedHost.port || "80") === rule.port),
    )
  )
    return true;
  if (parsedHost.family === 4) {
    const octets = parsedHost.bareHost.split(".").map(Number);
    const a = octets[0] ?? 0;
    const b = octets[1] ?? 0;
    return isPrivateIPv4Bytes(a, b);
  }
  if (parsedHost.family === 6) {
    const words = parseIPv6Words(parsedHost.bareHost);
    if (!words) return false;
    if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return true;
    const w6 = words[6] ?? 0;
    if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff)
      return isPrivateIPv4Bytes(w6 >> 8, w6 & 0xff);
    const w0 = words[0] ?? 0;
    return (w0 & 0xfe00) === 0xfc00 || (w0 & 0xffc0) === 0xfe80;
  }
  return (
    parsedHost.hostname === "localhost" ||
    /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(parsedHost.hostname) ||
    /\.(?:internal|local|localhost|home\.arpa|svc|svc\.cluster\.local)$/.test(
      parsedHost.hostname,
    )
  );
}
export function json(res: GatewayResponseLike, value: unknown, status = 200, extraHeaders: Record<string, string> | null = null): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify(value));
}
export function effectiveMaxImages(settings: GatewaySettings | null | undefined): number | undefined {
  const limit = settings?.maxRequestImages;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) return undefined;
  return limit;
}
export function effectiveImageGenMaxRefs(settings: GatewaySettings | null | undefined): number {
  const opMax = effectiveMaxImages(settings);
  return opMax !== undefined ? Math.min(opMax, MAX_IMAGE_GEN_REFERENCE_IMAGES) : MAX_IMAGE_GEN_REFERENCE_IMAGES;
}
export function effectiveVideoGenMaxRefs(settings: GatewaySettings | null | undefined): number {
  const opMax = effectiveMaxImages(settings);
  return opMax !== undefined ? Math.min(opMax, MAX_VIDEO_GEN_REFERENCE_IMAGES) : MAX_VIDEO_GEN_REFERENCE_IMAGES;
}
export interface BodyBudget {
  reserve(n: number): boolean;
  release(): void;
  transfer(): () => void;
}

export async function readJson(req: http.IncomingMessage, limit: number, { distinguishNonObject = false, budget = null }: { distinguishNonObject?: boolean | undefined; budget?: BodyBudget | null | undefined } = {}): Promise<RequestBodyView> {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? ""))
    throw fault("JSON_CONTENT_TYPE_REQUIRED", 415);
  const chunks: Buffer[] = [];
  let length = 0;
  const stream = req as AsyncIterable<Buffer>;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > limit) {
      req.resume();
      throw fault("REQUEST_TOO_LARGE", 413);
    }
    if (budget && !budget.reserve(chunk.length)) {
      req.resume();
      throw fault("GATEWAY_BUSY", 429);
    }
    chunks.push(chunk);
  }
  let text: string;
  let parsed: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
    parsed = JSON.parse(text);
  } catch {
    throw fault("INVALID_JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw fault(distinguishNonObject ? "INVALID_REQUEST" : "INVALID_JSON");
  }
  const value = parsed as Record<string, unknown>;
  // An operator-facing byte limit must compare UTF-8 bytes, otherwise non-ASCII input
  // is undercounted by up to 3x. `length` is the raw received body byte count.
  Object.defineProperty(value, "__promptBytes", { value: length, enumerable: false });
  return value;
}
export function only(obj: Record<string, unknown>, keys: string[]): void {
  const unexpected = Object.keys(obj).find((k) => !keys.includes(k));
  if (unexpected !== undefined) {
    const error = fault("UNSUPPORTED_PARAMETER") as Error & { param?: string | undefined };
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(unexpected)) error.param = unexpected;
    throw error;
  }
}

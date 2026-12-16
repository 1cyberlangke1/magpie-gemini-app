// Offline acceptance infrastructure, not a production module.
// No real credentials/state/upstream. Import only from explicitly scoped probes.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (ms: number): Promise<void> => new Promise<void>(r => setTimeout(r, ms));
interface TextPartLike {
  type?: unknown;
  text?: unknown;
}
export const textOf = (m: unknown): string => {
  const message: { content?: unknown } | null | undefined = m as { content?: unknown } | null | undefined;
  if (typeof message?.content === 'string') return message.content;
  const parts = (message?.content ?? []) as TextPartLike[];
  return parts.filter(p => ['text', 'input_text', 'output_text'].includes(p.type as string)).map(p => p.text).join('');
};
export const sha256 = (p: string): string => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
export function requireIsolation(): string {
  const scratch: string | undefined = process.env.PI_SCRATCH_DIR;
  assert.ok(scratch && path.isAbsolute(scratch), 'PI_SCRATCH_DIR required');
  const scratchDir: string = scratch;
  assert.ok(process.env.HOME?.startsWith(scratchDir + path.sep), 'HOME must be inside scratch');
  assert.ok(process.env.PI_CODING_AGENT_DIR?.startsWith(scratchDir + path.sep), 'agent directory must be inside scratch');
  assert.equal(process.env.PI_OFFLINE, '1', 'PI_OFFLINE=1 required');
  fs.mkdirSync(process.env.HOME as string, { recursive: true, mode: 0o700 });
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR as string, { recursive: true, mode: 0o700 });
  return scratchDir;
}
export interface NetworkGuard {
  allowed: Set<string>;
  readonly blocked: number;
}

export function installNetworkGuard(): NetworkGuard {
  const allowed = new Set<string>();
  let blocked = 0;
  const fetchOriginal = globalThis.fetch;
  const connectDescriptor = Object.getOwnPropertyDescriptor(net.Socket.prototype, 'connect');
  const connectOriginal: unknown = connectDescriptor?.value;
  if (typeof connectOriginal !== 'function') throw new TypeError('net.Socket.prototype.connect missing');
  type FetchInputLike = string | URL | { url: string };
  globalThis.fetch = (input: FetchInputLike, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!allowed.has(url.origin)) { blocked++; throw Error('NON_FIXTURE_FETCH_BLOCKED'); }
    return fetchOriginal(input as Parameters<typeof fetchOriginal>[0], init);
  };
  const patchedConnect = function(this: net.Socket, ...args: unknown[]): net.Socket {
    let a: unknown = args[0]; if (Array.isArray(a)) a = a[0];
    const aRecord: Readonly<Record<string, unknown>> | null = typeof a === 'object' && a !== null ? a as Readonly<Record<string, unknown>> : null;
    const host: unknown = aRecord !== null ? aRecord.host : typeof args[1] === 'string' ? args[1] : 'localhost';
    const port: unknown = aRecord !== null ? aRecord.port : a;
    if (!['127.0.0.1', 'localhost'].includes(host as string) || ![...allowed].some(o => Number(new URL(o).port) === Number(port))) {
      blocked++; throw Error('NON_FIXTURE_SOCKET_BLOCKED');
    }
    const result: unknown = Reflect.apply(connectOriginal, this, args);
    if (!(result instanceof net.Socket)) throw new TypeError('net.Socket.connect returned unexpected value');
    return result;
  };
  net.Socket.prototype.connect = patchedConnect;
  syncBuiltinESMExports();
  return { allowed, get blocked() { return blocked; } };
}
export interface FixtureRequestBody {
  messages?: unknown[] | undefined;
  [key: string]: unknown;
}

export interface FixtureRequestRecord {
  ordinal: number;
  bodyBytes?: number | undefined;
  bodyChars?: number | undefined;
  messageCount?: number | undefined;
  summary?: boolean | undefined;
  [key: string]: unknown;
}

export interface FixtureWireRecord {
  ordinal: number;
  status: number | undefined;
  summary: boolean | undefined;
  incomplete: boolean;
  done: boolean;
  finishReason: unknown;
  code: unknown;
}

export interface FixtureRespondDescriptor {
  emitHeaders?: boolean | undefined;
  snapshots?: readonly string[] | undefined;
  text?: string | undefined;
  error?: unknown;
  status?: number | undefined;
  delayMs?: number | undefined;
}

export interface FixtureOpenTurnOptions {
  modeCategory?: number | undefined;
  [key: string]: unknown;
}

export type FixtureRespond = (request: FixtureRequestRecord, attempt: number, options: FixtureOpenTurnOptions) => FixtureRespondDescriptor;

export interface GatewayFixtureOptions {
  scratch: string;
  guard: NetworkGuard;
  respond: FixtureRespond;
  onBody?: ((body: FixtureRequestBody) => Record<string, unknown>) | undefined;
  maxRequests?: number | undefined;
  recovery?: boolean | undefined;
}

interface FixtureStore {
  directory: string;
  runtimeAdminRequired: boolean;
  runtimeAdmin: null;
  save: () => void;
  data: {
    version: number;
    admin: null;
    settings: Record<string, unknown>;
    accounts: unknown[];
    keys: unknown[];
    profile: Record<string, unknown>;
  };
  createKey: (name: string) => { key: string };
  [key: string]: unknown;
}

interface FixtureGatewayLike {
  server: {
    listeners: (event: string) => unknown[];
    removeListener: (event: string, listener: unknown) => unknown;
    on: (event: string, listener: (req: IncomingMessage, res: ServerResponse) => void) => unknown;
    closeAllConnections?: (() => void) | undefined;
  };
  listen: (options: { host: string; port: number }) => Promise<string>;
  close: () => Promise<void>;
}

interface StateModuleLike {
  StateStore: { prototype: object };
  defaults: Record<string, unknown>;
}
interface GatewayModuleLike {
  createGateway: (options: unknown) => FixtureGatewayLike;
}
interface ProtobufModuleLike {
  lengthDelimited: (number: number, value: Buffer) => Buffer;
  varintField: (number: number, value: number | bigint) => Buffer;
}
interface ToolProtocolModuleLike {
  protocolError: (code: unknown, status: number) => Error;
}

export interface GatewayFixtureSession {
  dir: string;
  base: string;
  key: string;
  app: FixtureGatewayLike;
  store: FixtureStore;
  requests: FixtureRequestRecord[];
  wires: FixtureWireRecord[];
  attempts: number;
  close: () => Promise<void>;
}

export async function gatewayFixture({ scratch, guard, respond, onBody, maxRequests = 16, recovery = false }: GatewayFixtureOptions): Promise<GatewayFixtureSession> {
  const [{ StateStore, defaults }, { createGateway }, { lengthDelimited: m, varintField: v }, { protocolError }] = await Promise.all([
    import(pathToFileURL(path.join(ROOT, 'src/gateway/state.ts')).href),
    import(pathToFileURL(path.join(ROOT, 'src/gateway/app.ts')).href),
    import(pathToFileURL(path.join(ROOT, 'native-wire/protobuf.ts')).href),
    import(pathToFileURL(path.join(ROOT, 'src/tool-protocol.ts')).href),
  ]) as unknown as [StateModuleLike, GatewayModuleLike, ProtobufModuleLike, ToolProtocolModuleLike];
  const dir = fs.mkdtempSync(path.join(scratch, 'offline-client-'));
  fs.chmodSync(dir, 0o700);
  const store = Object.create(StateStore.prototype) as FixtureStore;
  Object.assign(store, { directory: dir, runtimeAdminRequired: false, runtimeAdmin: null, save() {},
    data: { version: 1, admin: null, settings: { ...defaults, host: '127.0.0.1', port: 0, timeoutMs: 5000 }, accounts: [], keys: [], profile: {} } });
  const key = store.createKey('synthetic offline client');
  const accounts = { list: () => [{ id: 'synthetic-account', enabled: true, status: 'ready', authenticationStatus: 'signed_in' }],
    getValidAccessToken: (): Promise<string> => Promise.resolve('synthetic-never-network'), recordProviderSuccess(): void {}, recordUpstreamError(): void {}, close(): void {} };
  const str = (n: number, s: string): Buffer => m(n, Buffer.from(s));
  const frame = (text: string, complete: boolean, mode = 3): Buffer => m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([str(1, 'synthetic-response'), m(2, str(1, text))])), v(9, complete ? 1 : 0), ...(mode === 1 ? [str(30, 'Used 4 Hydrogen High model')] : mode === 3 ? [str(30, 'Used 4 Neon High model')] : mode === 8 ? [str(30, 'Used 4 Carbon High model')] : []), v(41, mode), v(42, 2) ])));
  const requests: FixtureRequestRecord[] = [], wires: FixtureWireRecord[] = [];
  let attempts = 0;
  const app = createGateway({ store, accounts, allowFailover: false, allowQuotaFailover: recovery, allowEmptyResponseFailover: recovery, allowAutomaticRecovery: recovery,
    openTurn: (_token: unknown, options: FixtureOpenTurnOptions) => {
      attempts++;
      const request = requests.at(-1); // Sequential probes: internal retries reuse the same HTTP request.
      assert.ok(request, 'upstream attempt must correspond to an observed HTTP request');
      const descriptor = respond(request, attempts, options);
      return { cancel() {}, events: { async *[Symbol.asyncIterator]() {
        if (descriptor.emitHeaders) yield { type: 'headers', httpStatus: 200 };
        const snapshots: readonly string[] = descriptor.snapshots ?? (descriptor.text !== undefined ? [descriptor.text] : []);
        for (let i = 0; i < snapshots.length; i++) {
          yield { type: 'frame', bytes: frame(snapshots[i] as string, !descriptor.error && i === snapshots.length - 1, options.modeCategory ?? 3) };
          await sleep(descriptor.delayMs ?? 5);
        }
        if (descriptor.error) throw protocolError(descriptor.error, descriptor.status ?? 502);
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      } } };
    } });
  const original = app.server.listeners('request')[0] as (req: IncomingMessage, res: ServerResponse) => void;
  app.server.removeListener('request', original);
  app.server.on('request', (req: IncomingMessage, res: ServerResponse): void => {
    assert.equal(req.url, '/v1/chat/completions', 'only Chat fixture requests expected');
    assert.ok(requests.length < maxRequests, 'bounded request budget');
    const chunks: Buffer[] = [], bytes: Buffer[] = [];
    const record: FixtureRequestRecord = { ordinal: requests.length + 1 };
    requests.push(record);
    const emit = req.emit.bind(req);
    req.emit = function(this: IncomingMessage, type: string, data: unknown, ...args: unknown[]): boolean {
      if (type === 'data') chunks.push(Buffer.from(data as Uint8Array));
      if (type === 'end') {
        const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString('utf8')) as FixtureRequestBody;
        const texts: string[] = (body.messages ?? []).map(textOf);
        Object.assign(record, { bodyBytes: raw.length, bodyChars: raw.toString('utf8').length,
          messageCount: body.messages?.length ?? 0,
          summary: texts.some(t => t.startsWith('<conversation>\n') || t.startsWith('# Conversation\n')),
          ...onBody?.(body) });
      }
      return emit(type, data, ...args);
    } as typeof req.emit;
    const writeOriginal = res.write.bind(res);
    const endOriginal = res.end.bind(res);
    res.write = function(this: ServerResponse, chunk: unknown, ...args: unknown[]): boolean {
      if (chunk) bytes.push(Buffer.from(chunk as Uint8Array));
      const writeCall = writeOriginal as (this: ServerResponse, chunk: unknown, ...a: unknown[]) => boolean;
      return writeCall.call(this, chunk, ...args);
    } as typeof res.write;
    res.end = function(this: ServerResponse, chunk: unknown, ...args: unknown[]): ServerResponse {
      if (chunk) bytes.push(Buffer.from(chunk as Uint8Array));
      const endCall = endOriginal as (this: ServerResponse, chunk: unknown, ...a: unknown[]) => ServerResponse;
      return endCall.call(this, chunk, ...args);
    } as typeof res.end;
    res.on('finish', (): void => {
      const raw = Buffer.concat(bytes).toString('utf8');
      const rows: string[] = raw.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6));
      interface WireEventLike {
        choices?: Array<{ finish_reason?: unknown }> | undefined;
        incomplete?: unknown;
        incomplete_details?: { code?: unknown } | undefined;
        error?: { code?: unknown } | undefined;
      }
      const events: WireEventLike[] = rows.filter(l => l !== '[DONE]').map(l => JSON.parse(l) as WireEventLike);
      const terminal: WireEventLike | undefined = events.find(e => e.choices?.some(c => c.finish_reason != null));
      const envelope: { error?: { code?: unknown } | undefined } | null = raw.startsWith('{') ? JSON.parse(raw) as { error?: { code?: unknown } | undefined } : null;
      wires.push({ ordinal: record.ordinal, status: res.statusCode, summary: record.summary,
        incomplete: events.some(e => Boolean(e.incomplete)), done: rows.includes('[DONE]'),
        finishReason: terminal?.choices?.[0]?.finish_reason ?? null,
        code: terminal?.incomplete_details?.code ?? envelope?.error?.code ?? events.find(e => Boolean(e.error))?.error?.code ?? null });
    });
    original(req, res);
  });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  guard.allowed.add(base);
  return { dir, base, key: key.key, app, store, requests, wires, get attempts() { return attempts; },
    async close() { app.server.closeAllConnections?.(); await app.close(); guard.allowed.delete(base); fs.rmSync(dir, { recursive: true, force: true }); } };
}

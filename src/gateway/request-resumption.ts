import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fault } from './state.ts';

export interface StreamingResponseLike {
  setHeader(name: string, value: string): unknown;
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: Buffer | string): unknown;
  end(chunk?: Buffer | string): unknown;
  destroy(): unknown;
  destroyed: boolean;
  writableEnded: boolean;
  writableLength: number;
}

interface ResponseSubscriber {
  res: StreamingResponseLike;
  resumed: boolean;
  started: boolean;
}

export interface SharedResponseSnapshot {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  incomplete: boolean;
}

export interface ResumptionRunRequest {
  aborted?: boolean | null | undefined;
  headers?: Record<string, unknown> | undefined;
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

export interface ResumptionRunResponse {
  destroyed: boolean;
  writableEnded: boolean;
  writableLength: number;
  setHeader(name: string, value: string): unknown;
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: Buffer | string): unknown;
  end(chunk?: Buffer | string): unknown;
  destroy(): unknown;
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

export interface ResumptionBodyView {
  stream?: unknown;
  [key: string]: unknown;
}

export interface ResumptionIdentity {
  owner?: unknown;
  sessionId?: unknown;
  route?: unknown;
  body?: unknown;
  bodyScope?: unknown;
}

export interface ResumptionBodyIdentity {
  owner?: unknown;
  route?: unknown;
  body?: unknown;
  bodyScope?: unknown;
}

export interface ResumptionRunParams {
  req: ResumptionRunRequest;
  res: ResumptionRunResponse;
  owner?: unknown;
  sessionId?: unknown;
  route?: unknown;
  body: ResumptionBodyView;
  bodyScope?: unknown;
}

export interface ResumptionOptions {
  maxEntries?: number | undefined;
  maxBytes?: number | undefined;
  ttlMs?: number | undefined;
}

interface ResumptionEntry {
  settled: boolean;
  attachments: Set<symbol>;
  bytes: number;
  timer: ReturnType<typeof setTimeout> | null;
  promise: Promise<SharedResponseSnapshot> | null;
  response: SharedResponse;
  delivered: boolean;
  bodyKey: string;
}

interface BodyScopeRecord {
  body: unknown;
  digest: string | null;
}

// Bounded RAM replay plus live fan-out. Streaming subscribers receive bytes as
// written; interrupted responses are not retained as successful resumptions.
class SharedResponse extends EventEmitter {
  headers: Record<string, string> = {}; headersSent = false; writableEnded = false; destroyed = false; statusCode = 200;
  chunks: Buffer[] = []; bytes = 0; incomplete = false; subscribers = new Set<ResponseSubscriber>();
  setHeader(name: string, value: unknown): void { this.headers[name.toLowerCase()] = String(value); }
  #head(sink: ResponseSubscriber): void {
    if (sink.started || sink.res.destroyed || !this.headersSent) return;
    sink.res.setHeader('X-Gemini-Request-Resumed', String(sink.resumed));
    sink.res.writeHead(this.statusCode, this.headers); sink.started = true;
  }
  #send(sink: ResponseSubscriber, bytes: Buffer): void {
    if (sink.res.destroyed || sink.res.writableEnded) { this.subscribers.delete(sink); return; }
    try {
      this.#head(sink); sink.res.write(bytes);
      // The same explicit response-size bound applies to a slow follower's
      // socket queue. It cannot grow without bound or stall every other caller.
      if (sink.res.writableLength > 8 * 1024 * 1024) { this.subscribers.delete(sink); sink.res.destroy(); }
    } catch { this.subscribers.delete(sink); sink.res.destroy(); }
  }
  attach(res: StreamingResponseLike, resumed: boolean): () => boolean {
    const sink = { res, resumed, started: false }; this.subscribers.add(sink);
    this.#head(sink);
    if (this.headersSent) for (const bytes of this.chunks) this.#send(sink, bytes);
    if (this.writableEnded && !res.destroyed && !res.writableEnded) { this.#head(sink); res.end(); }
    return () => this.subscribers.delete(sink);
  }
  writeHead(status: number, headers: Record<string, unknown> = {}): this {
    this.statusCode = status;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    this.headersSent = true; for (const sink of this.subscribers) this.#head(sink); return this;
  }
  flushHeaders(): void { for (const sink of this.subscribers) this.#head(sink); }
  write(chunk: Buffer | string | Uint8Array): boolean {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.bytes + bytes.length > 8 * 1024 * 1024) throw fault('RESUMABLE_OUTPUT_LIMIT', 502);
    this.bytes += bytes.length; this.chunks.push(bytes);
    for (const sink of this.subscribers) this.#send(sink, bytes);
    return true;
  }
  writeKeepalive(chunk: Buffer | string | Uint8Array): void {
    if (this.writableEnded || !this.headersSent) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (const sink of this.subscribers) this.#send(sink, bytes);
  }
  discard(): void {
    if (this.subscribers.size && this.headersSent) throw fault('OUTPUT_ALREADY_STARTED', 502);
    this.chunks = []; this.bytes = 0; this.headersSent = false; this.writableEnded = false; this.incomplete = false;
  }
  end(chunk?: Buffer | string | Uint8Array): void {
    if (this.writableEnded) return;
    if (chunk !== undefined) this.write(chunk);
    this.writableEnded = true;
    for (const sink of this.subscribers) if (!sink.res.destroyed && !sink.res.writableEnded) { this.#head(sink); sink.res.end(); }
    this.emit('finish');
  }
  snapshot(): SharedResponseSnapshot { return { status: this.statusCode, headers: this.headers, body: Buffer.concat(this.chunks), incomplete: this.incomplete }; }
}
export class RequestResumption {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly ttlMs: number;
  #secret = crypto.randomBytes(32);
  #entries = new Map<string, ResumptionEntry>();
  #bodyCounts = new Map<string, number>();
  #bodyScopes = new WeakMap<object, BodyScopeRecord>();
  #bytes = 0;
  #resumed = 0;
  #detached = 0;
  constructor({ maxEntries = 64, maxBytes = 32 * 1024 * 1024, ttlMs = 60000 }: ResumptionOptions = {}) {
    this.maxEntries = maxEntries; this.maxBytes = maxBytes; this.ttlMs = ttlMs;
  }
  #drop(key: string, entry: ResumptionEntry): void {
    if (this.#entries.get(key) !== entry) return;
    if (entry.timer !== null) clearTimeout(entry.timer); this.#entries.delete(key); this.#bytes -= entry.bytes;
    const count = (this.#bodyCounts.get(entry.bodyKey) ?? 0) - 1;
    if (count > 0) this.#bodyCounts.set(entry.bodyKey, count);
    else this.#bodyCounts.delete(entry.bodyKey);
  }
  // Private request-scoped lazy digest token bound strictly to this registry AND
  // exact `body` object identity. Preserves JSON.stringify equivalence and key order.
  scopeBody(body: unknown): object {
    const token = Object.freeze({});
    this.#bodyScopes.set(token, { body, digest: null });
    return token;
  }
  #digestOf(body: unknown, bodyScope: unknown): string {
    const rec = bodyScope && typeof bodyScope === 'object' ? this.#bodyScopes.get(bodyScope) : undefined;
    if (rec && Object.is(rec.body, body)) {
      if (rec.digest === null) {
        rec.digest = crypto.createHmac('sha256', this.#secret)
          .update(JSON.stringify(body === undefined ? null : body))
          .digest('hex');
      }
      return rec.digest;
    }
    return crypto.createHmac('sha256', this.#secret)
      .update(JSON.stringify(body === undefined ? null : body))
      .digest('hex');
  }
  #key(owner: unknown, sessionId: unknown, route: unknown, body: unknown, bodyScope: unknown): string {
    return crypto.createHmac('sha256', this.#secret)
      .update(JSON.stringify(['session', owner, sessionId, route, this.#digestOf(body, bodyScope)]))
      .digest('hex');
  }
  #bodyKey(owner: unknown, route: unknown, body: unknown, bodyScope: unknown): string {
    return crypto.createHmac('sha256', this.#secret)
      .update(JSON.stringify(['body', owner, route, this.#digestOf(body, bodyScope)]))
      .digest('hex');
  }
  get size(): number { return this.#entries.size; }
  has({ owner, sessionId, route, body, bodyScope }: ResumptionIdentity): boolean {
    return this.#entries.has(this.#key(owner, sessionId, route, body, bodyScope));
  }
  hasBodyCandidate({ owner, route, body, bodyScope }: ResumptionBodyIdentity): boolean {
    return this.#bodyCounts.has(this.#bodyKey(owner, route, body, bodyScope));
  }
  snapshot(): { pending: number; retained: number; retainedBytes: number; resumed: number; detached: number } { return { pending: [...this.#entries.values()].filter(e => !e.settled).length,
    retained: this.#entries.size, retainedBytes: this.#bytes, resumed: this.#resumed, detached: this.#detached }; }
  close(): void { for (const [key, entry] of this.#entries) this.#drop(key, entry); }

  async run(
    { req, res, owner, sessionId, route, body, bodyScope }: ResumptionRunParams,
    execute: (request: EventEmitter & { headers: Record<string, unknown> }, response: SharedResponse) => Promise<void> | void,
  ): Promise<void> {
    if (req.aborted || res.destroyed) return;
    const rec = bodyScope && typeof bodyScope === 'object' ? this.#bodyScopes.get(bodyScope) : undefined;
    const scope = rec && Object.is(rec.body, body) ? bodyScope : this.scopeBody(body);
    const key = this.#key(owner, sessionId, route, body, scope), streaming = body.stream === true;
    let existingEntry = this.#entries.get(key);
    const resumed = !!existingEntry;
    if (!existingEntry) {
      if (this.#entries.size >= this.maxEntries) throw fault('RESUMABLE_REQUEST_CAPACITY', 503);
      const response = new SharedResponse();
      const bodyKey = this.#bodyKey(owner, route, body, scope);
      const createdEntry: ResumptionEntry = { settled: false, attachments: new Set(), bytes: 0, timer: null, promise: null, response, delivered: false, bodyKey };
      existingEntry = createdEntry;
      this.#entries.set(key, createdEntry);
      this.#bodyCounts.set(bodyKey, (this.#bodyCounts.get(bodyKey) ?? 0) + 1);
      const request = new EventEmitter() as EventEmitter & { headers: Record<string, unknown> }; request.headers = { ...req.headers };
      // Run execute's synchronous prefix immediately (e.g. body-budget ownership transfer)
      // before awaiting Promise.race so a same-tick leader disconnect cannot release early.
      createdEntry.promise = (async () => execute(request, response))().then(() => {
        const result = response.snapshot();
        if (this.#entries.get(key) !== createdEntry) return result;
        if (result.status >= 400 || result.incomplete) { this.#drop(key, createdEntry); return result; }
        createdEntry.bytes = result.body.length;
        for (const [otherKey, other] of this.#entries) {
          if (this.#bytes + createdEntry.bytes <= this.maxBytes) break;
          if (other !== createdEntry && other.settled && other.attachments.size === 0) this.#drop(otherKey, other);
        }
        if (this.#bytes + createdEntry.bytes > this.maxBytes) { createdEntry.bytes = 0; throw fault('RESUMABLE_CACHE_LIMIT', 503); }
        this.#bytes += createdEntry.bytes; return result;
      }).catch((error: unknown) => {
        this.#drop(key, createdEntry); throw error;
      }).finally(() => {
        createdEntry.settled = true;
        if (createdEntry.delivered && createdEntry.attachments.size === 0) this.#drop(key, createdEntry);
        if (this.#entries.get(key) === createdEntry) {
          const timer = setTimeout(() => { this.#drop(key, createdEntry); }, this.ttlMs); timer.unref();
          createdEntry.timer = timer;
        }
      });
      createdEntry.promise.catch(() => {});
    } else this.#resumed++;
    const entry: ResumptionEntry = existingEntry;
    const attachment = Symbol(); entry.attachments.add(attachment);
    let detached: ((value: null) => void) = () => {};
    let detachOutput: () => void = () => {};
    const lost = new Promise<null>(resolve => { detached = resolve; });
    const disconnect = () => {
      if (res.writableEnded) return;
      detachOutput();
      if (entry.attachments.delete(attachment)) this.#detached++;
      detached(null);
    };
    const finish = () => {
      entry.delivered = true; entry.attachments.delete(attachment);
      if (entry.settled && entry.attachments.size === 0) this.#drop(key, entry);
    };
    req.once('aborted', disconnect); res.once('close', disconnect); res.once('finish', finish);
    const isResDestroyed = (): boolean => res.destroyed;
    try {
      if (streaming) detachOutput = entry.response.attach(res, resumed);
      const result = await Promise.race([entry.promise as Promise<SharedResponseSnapshot>, lost]);
      if (!result || isResDestroyed() || streaming) return;
      res.setHeader('X-Gemini-Request-Resumed', String(resumed));
      res.writeHead(result.status, result.headers); res.end(result.body);
    } finally {
      req.off('aborted', disconnect); res.off('close', disconnect);
      detachOutput(); entry.attachments.delete(attachment);
    }
  }
}

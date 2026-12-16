import test from 'node:test';
import { asParam } from "./gateway-fixture-types.ts";
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fixture } from './gateway-fixture.ts';
import { parse, varintField as integer, lengthDelimited as message } from '../native-wire/protobuf.ts';
import { frameGrpcMessage } from '../native-wire/robin-current.ts';
import { acceptGoogleMainTerms, termsRpc, TERMS_VERSION_RPC, TERMS_ACCEPT_RPC } from '../src/gateway/terms.ts';
import type { TermsRpcOptions } from '../src/gateway/terms.ts';
import type { UntypedRecord } from "./gateway-fixture-types.ts";
import { must, runAsync } from './strict-helpers.ts';
type ProtoField = ReturnType<typeof parse>[number];
interface MockRequest extends EventEmitter { close(): void; rstCode: number; end(framed: Buffer): void }
interface MockClient extends EventEmitter { socket?: EventEmitter; destroy(): void; request(headers: Record<string, string>): MockRequest }
interface TermsView { status?: unknown; version?: unknown; evidence?: { grpcStatus?: unknown; [key: string]: unknown }; [key: string]: unknown }
interface TermsErrorView { termsEvidence?: { operation?: unknown; rstCode?: unknown } | null; [key: string]: unknown }

void test('explicit OAuth consent accepts only returned main terms; failure/cancel retain login without generation or touching other accounts', async t => {
  const prevUa = process.env.GEMINI_USER_AGENT;
  delete process.env.GEMINI_USER_AGENT;
  t.after(() => { if (prevUa === undefined) delete process.env.GEMINI_USER_AGENT; else process.env.GEMINI_USER_AGENT = prevUa; });
  const calls: UntypedRecord[] = []; let rejectAccept = false, holdVersion = false, omitNumericVersion = false;
  const connect = asParam<NonNullable<TermsRpcOptions['connect']>>((origin: string) => {
    assert.equal(origin, 'https://robinfrontend-pa.googleapis.com');
    const client = new EventEmitter() as MockClient; client.destroy = () => {};
    client.request = (headers: Record<string, string>) => {
      const request = new EventEmitter() as MockRequest; request.close = () => {}; request.rstCode = 0;
      request.end = (framed: Buffer) => {
        assert.equal(headers.authorization, 'Bearer synthetic-login-access');
        const path = headers[':path'], fields = parse(framed.subarray(5)); calls.push({ path, fields });
        if (path === TERMS_VERSION_RPC && holdVersion) return;
        queueMicrotask(() => {
          request.emit('response', { ':status': 200 });
          const payload = path === TERMS_VERSION_RPC ? Buffer.concat([integer(1, 17), ...(omitNumericVersion ? [] : [integer(2, 25)]), message(3, Buffer.alloc(0))]) : Buffer.alloc(0);
          request.emit('data', frameGrpcMessage(payload));
          request.emit('trailers', { 'grpc-status': path === TERMS_ACCEPT_RPC && rejectAccept ? '9' : '0', ...(path === TERMS_ACCEPT_RPC && rejectAccept ? { 'grpc-message': encodeURIComponent('Synthetic acceptance rejected for synthetic@example.invalid') } : {}) }); request.emit('end');
        });
      };
      return request;
    };
    return client;
  });
  const f = await fixture({ accountCount: 1, termsAccept: (token: string, options?: { signal?: AbortSignal; beforeAccept?: () => void; [key: string]: unknown }) => acceptGoogleMainTerms(token, { ...options, rpc: (token: string, path: string, payload: Buffer, { signal }: TermsRpcOptions = {}) => termsRpc(token, path, payload, { signal, connect }) }) });
  t.after(() => f.close());
  const prior = structuredClone(f.store.data.accounts[0]);
  f.app.accounts.login = () => runAsync(() => ({ authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?synthetic', done: Promise.resolve({ accessToken: 'synthetic-login-access', refreshToken: 'synthetic-login-refresh', expiresInSeconds: 3600 }), close() {} }));
  const begin = async (): Promise<string> => { const r = await f.admin('accounts/login', { method: 'POST', body: { acceptTerms: true } }); assert.equal(r.status, 201); return ((await r.json()) as { flowId: string }).flowId; };
  const settle = async (id: string) => { for (let i = 0; i < 50 && f.app.accounts.flow(id).status === 'pending'; i++) await new Promise(resolve => setImmediate(resolve)); return f.app.accounts.flow(id); };
  assert.equal(calls.length, 0);
  const first = await begin();
  assert.equal((await settle(first)).status, 'completed');
  assert.deepEqual(calls.map(c => c.path), [TERMS_VERSION_RPC, TERMS_ACCEPT_RPC]);
  assert.deepEqual((must(calls[0]).fields as ProtoField[]).map((f: ProtoField) => f.number), [1, 2]);
  assert.deepEqual((must(calls[1]).fields as ProtoField[]).map((f: ProtoField) => f.number), [4, 5, 6, 7, 10]);
  const metadata = parse(must((must(calls[0]).fields as ProtoField[]).find((f: ProtoField) => f.number === 2)).payload);
  assert.equal(must(metadata.find(f => f.number === 4)).payload[0], 21);
  assert.equal(must(metadata.find(f => f.number === 5)).payload[0], 1);
  assert.deepEqual(must((must(calls[1]).fields as ProtoField[]).find((f: ProtoField) => f.number === 7)).payload, must((must(calls[0]).fields as ProtoField[]).find((f: ProtoField) => f.number === 2)).payload);
  assert.equal(must((must(calls[1]).fields as ProtoField[]).find((f: ProtoField) => f.number === 5)).payload[0], 21);
  assert.equal(must((must(calls[1]).fields as ProtoField[]).find((f: ProtoField) => f.number === 6)).payload[0], 25);
  assert.equal((must(calls[1]).fields as ProtoField[]).some((f: ProtoField) => f.number === 1), false);
  assert.equal(must((must(calls[1]).fields as ProtoField[]).find((f: ProtoField) => f.number === 4)).payload.toString(), 'node');
  const added = f.store.data.accounts[1]; assert.equal((must(added).terms as TermsView).status, 'accepted'); assert.equal((must(added).terms as TermsView).version, 25);
  assert.equal(must(f.app.accounts.list()[1]).authenticationStatus, 'signed_in');
  assert.ok(Object.values(must(f.app.accounts.list()[1]).modelStates).every(s => s.state === 'unverified'));
  assert.deepEqual(f.store.data.accounts[0], prior); assert.equal(f.seen.length, 0);
  rejectAccept = true;
  const failed = await begin(), failure = await settle(failed);
  assert.equal(failure.status, 'failed'); assert.equal(failure.errorCode, 'TOS_PRECONDITION_REQUIRED');
  assert.equal(failure.termsStatus, 'error');
  assert.equal(must(failure.termsEvidence).operation, 'accept'); assert.equal(must(failure.termsEvidence).grpcStatus, 9);
  assert.match(must(must(failure.termsEvidence).upstreamMessage), /\[email redacted\]/);
  assert.equal(must((must(added).terms as TermsView).evidence).grpcStatus, 9);
  assert.equal(f.store.data.accounts.length, 2); assert.equal((must(added).terms as TermsView).status, 'error');
  assert.equal(must(f.app.accounts.list()[1]).authenticationStatus, 'signed_in');
  assert.equal(calls.length, 4); assert.equal(f.seen.length, 0);
  holdVersion = true;
  const cancelled = await begin();
  for (let i = 0; i < 50 && calls.length < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.app.accounts.flow(cancelled).phase, 'terms');
  f.app.accounts.cancelFlow(cancelled); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.app.accounts.flow(cancelled).status, 'cancelled'); assert.equal(calls.length, 5);
  assert.deepEqual(f.store.data.accounts[0], prior); assert.equal(f.seen.length, 0);
  holdVersion = false; omitNumericVersion = true;
  const missingNumber = await begin(), missing = await settle(missingNumber);
  assert.equal(missing.status, 'failed'); assert.equal(missing.errorCode, 'TOS_VERSION_MISSING');
  assert.equal(calls.length, 6); assert.equal(must(calls.at(-1)).path, TERMS_VERSION_RPC);
  assert.deepEqual(f.store.data.accounts[0], prior); assert.equal(f.seen.length, 0);
});


void test('termsRpc distinguishes underlying socket early close (TOS_STREAM_CLOSED_EARLY) from peer HTTP/2 RST_STREAM (TOS_STREAM_RESET + rstCode) (#35)', async () => {
  // 1. Peer RST_STREAM (rstCode = 8, socket NOT closed early) -> TOS_STREAM_RESET with operation + rstCode
  const connectPeerReset = asParam<NonNullable<TermsRpcOptions['connect']>>(() => {
    const client = new EventEmitter() as MockClient;
    client.socket = new EventEmitter();
    client.destroy = () => {};
    client.request = () => {
      const req = new EventEmitter() as MockRequest;
      req.close = () => {};
      req.rstCode = 0;
      req.end = () => {
        queueMicrotask(() => {
          req.rstCode = 8;
          req.emit('close');
        });
      };
      return req;
    };
    return client;
  });
  await assert.rejects(
    () => termsRpc('synthetic-token', TERMS_VERSION_RPC, Buffer.alloc(0), { connect: connectPeerReset }),
    (err) => {
      assert.equal((err as UntypedRecord).code, 'TOS_STREAM_RESET');
      assert.equal((err as TermsErrorView).termsEvidence?.operation, 'version');
      assert.equal((err as TermsErrorView).termsEvidence?.rstCode, 8);
      return true;
    },
  );

  // 2. Underlying TCP/TLS socket closes early (e.g. proxy/WSL drop) BEFORE Node sets local rstCode=8 -> TOS_STREAM_CLOSED_EARLY
  const connectSocketDrop = asParam<NonNullable<TermsRpcOptions['connect']>>(() => {
    const client = new EventEmitter() as MockClient;
    client.socket = new EventEmitter();
    client.destroy = () => {};
    client.request = () => {
      const req = new EventEmitter() as MockRequest;
      req.close = () => {};
      req.rstCode = 0;
      req.end = () => {
        queueMicrotask(() => {
          must(client.socket).emit('close');
          req.rstCode = 8; // synthetic NGHTTP2_CANCEL from Node socketOnClose
          req.emit('close');
        });
      };
      return req;
    };
    return client;
  });
  await assert.rejects(
    () => termsRpc('synthetic-token', TERMS_ACCEPT_RPC, Buffer.alloc(0), { connect: connectSocketDrop }),
    (err) => {
      assert.equal((err as UntypedRecord).code, 'TOS_STREAM_CLOSED_EARLY');
      assert.equal((err as TermsErrorView).termsEvidence?.operation, 'accept');
      assert.equal((err as TermsErrorView).termsEvidence?.rstCode, undefined);
      return true;
    },
  );
});

void test('acceptGoogleMainTerms sends consistent GEMINI_USER_AGENT override in both HTTP/2 header and protobuf field 4 (#37)', async t => {
  const prevUa = process.env.GEMINI_USER_AGENT;
  process.env.GEMINI_USER_AGENT = 'ops-tos-client/1.5';
  t.after(() => { if (prevUa === undefined) delete process.env.GEMINI_USER_AGENT; else process.env.GEMINI_USER_AGENT = prevUa; });
  const seen: UntypedRecord[] = [];
  const res = await acceptGoogleMainTerms('synthetic-token', {
    rpc: (_tok, rpcPath, payload, opts) => runAsync(() => {
      seen.push({ rpcPath, fields: parse(payload), userAgent: opts?.userAgent });
      return rpcPath === TERMS_VERSION_RPC ? Buffer.concat([integer(1, 2), integer(2, 9)]) : Buffer.alloc(0);
    }),
  });
  assert.equal(res.status, 'accepted');
  assert.equal(seen.length, 2);
  assert.equal(must(seen[1]).userAgent, 'ops-tos-client/1.5');
  assert.equal(must((must(seen[1]).fields as ProtoField[]).find((f: ProtoField) => f.number === 4)).payload.toString('utf8'), 'ops-tos-client/1.5');
});

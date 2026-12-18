import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { frameGrpcMessage } from '../native-wire/robin-current.ts';
import {
  acceptGoogleMainTerms,
  safeTerms,
  TERMS_ACCEPT_RPC,
  TERMS_VERSION_RPC,
  termsRpc,
  type TermsFailure,
} from '../src/gateway/terms.ts';
import {
  fetchGoogleSubscription,
  SUBSCRIPTION_RPC,
  type SubscriptionFailure,
} from '../src/gateway/subscription-transport.ts';
import { decodeSubscription } from '../src/gateway/subscription.ts';
import {
  identifyGoogleAccount,
  type IdentityFetch,
} from '../src/gateway/oauth-identity.ts';
import { asParam } from './gateway-fixture-types.ts';
import { runAsync } from './strict-helpers.ts';

type StreamHandler = (
  stream: http2.ServerHttp2Stream,
  headers: http2.IncomingHttpHeaders,
) => void;

interface LocalHttp2Server {
  url: string;
  connect: () => http2.ClientHttp2Session;
  close: () => Promise<void>;
}

async function startLocalHttp2Server(handler: StreamHandler): Promise<LocalHttp2Server> {
  const server = http2.createServer();
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on('session', (session) => {
    sessions.add(session);
    session.once('close', () => {
      sessions.delete(session);
    });
  });
  server.on('stream', handler);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${String(addr.port)}`;
  return {
    url,
    connect: () => http2.connect(url),
    close: () =>
      new Promise<void>((resolve) => {
        for (const session of sessions) {
          session.destroy();
        }
        server.close(() => {
          resolve();
        });
      }),
  };
}

void test('terms.ts: acceptGoogleMainTerms completes version + accept flow over local HTTP/2 server', async (t) => {
  const seenPaths: string[] = [];
  const seenAuths: string[] = [];
  const server = await startLocalHttp2Server((stream, headers) => {
    const rpcPath = headers[':path'] ?? '';
    seenPaths.push(rpcPath);
    seenAuths.push(headers.authorization ?? '');
    stream.resume();
    stream.once('end', () => {
      if (rpcPath === TERMS_VERSION_RPC) {
        const versionPayload = Buffer.concat([v(1, 2), v(2, 42)]);
        stream.respond(
          { ':status': 200, 'content-type': 'application/grpc' },
          { waitForTrailers: true },
        );
        stream.once('wantTrailers', () => {
          stream.sendTrailers({ 'grpc-status': '0' });
        });
        stream.end(frameGrpcMessage(versionPayload));
        return;
      }
      if (rpcPath === TERMS_ACCEPT_RPC) {
        const acceptPayload = m(1, Buffer.from('ok'));
        stream.respond(
          { ':status': 200, 'content-type': 'application/grpc' },
          { waitForTrailers: true },
        );
        stream.once('wantTrailers', () => {
          stream.sendTrailers({ 'grpc-status': '0' });
        });
        stream.end(frameGrpcMessage(acceptPayload));
        return;
      }
      stream.respond({ ':status': 404 });
      stream.end();
    });
  });
  t.after(() => server.close());

  let beforeAcceptCalled = false;
  const fixedNow = Date.UTC(2026, 0, 15, 12, 0, 0);
  const result = await acceptGoogleMainTerms('terms-test-token', {
    beforeAccept: () => {
      beforeAcceptCalled = true;
    },
    now: () => fixedNow,
    rpc: (token, rpc, payload, opts) =>
      termsRpc(token, rpc, payload, { ...opts, connect: server.connect }),
  });

  assert.equal(beforeAcceptCalled, true);
  assert.deepEqual(seenPaths, [TERMS_VERSION_RPC, TERMS_ACCEPT_RPC]);
  assert.deepEqual(seenAuths, ['Bearer terms-test-token', 'Bearer terms-test-token']);
  assert.equal(result.status, 'accepted');
  assert.equal(result.version, 42);
  assert.equal(result.legacyVersion, 42);
  assert.equal(result.acceptedAt, new Date(fixedNow).toISOString());
  assert.match(result.versionResponseSha256, /^[0-9a-f]{64}$/);

  const sanitized = safeTerms(result);
  assert.equal(sanitized.status, 'accepted');
  assert.equal(sanitized.version, 42);
});

void test('terms.ts: handles HTTP 401, 429, 500, gRPC errors, timeout, and abort', async (t) => {
  let mode: 'http401' | 'http429' | 'http500' | 'grpc9' | 'grpc13' | 'hang' = 'http401';
  const server = await startLocalHttp2Server((stream) => {
    stream.resume();
    if (mode === 'hang') {
      return;
    }
    if (mode === 'http401') {
      stream.respond({ ':status': 401 });
      stream.end();
      return;
    }
    if (mode === 'http429') {
      stream.respond({ ':status': 429 });
      stream.end();
      return;
    }
    if (mode === 'http500') {
      stream.respond({ ':status': 500 });
      stream.end();
      return;
    }
    if (mode === 'grpc9') {
      stream.respond({
        ':status': 200,
        'grpc-status': '9',
        'grpc-message': 'Precondition%20required',
      });
      stream.end();
      return;
    }
    stream.respond({
      ':status': 200,
      'grpc-status': '13',
      'grpc-message': 'Internal%20error',
    });
    stream.end();
  });
  t.after(() => server.close());

  const invoke = (extra: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
    termsRpc('terms-err-token', TERMS_VERSION_RPC, Buffer.alloc(0), {
      connect: server.connect,
      ...extra,
    });

  // HTTP 401
  mode = 'http401';
  await assert.rejects(invoke(), (err: TermsFailure) => {
    assert.equal(err.code, 'TOS_AUTH_REJECTED');
    assert.equal(err.status, 401);
    assert.equal(err.termsEvidence?.upstreamHttpStatus, 401);
    return true;
  });

  // HTTP 429
  mode = 'http429';
  await assert.rejects(invoke(), (err: TermsFailure) => {
    assert.equal(err.code, 'TOS_RATE_LIMITED');
    assert.equal(err.status, 429);
    assert.equal(err.termsEvidence?.upstreamHttpStatus, 429);
    return true;
  });

  // HTTP 500
  mode = 'http500';
  await assert.rejects(invoke(), (err: TermsFailure) => {
    assert.equal(err.code, 'TOS_HTTP_REJECTED');
    assert.equal(err.status, 502);
    assert.equal(err.termsEvidence?.upstreamHttpStatus, 500);
    return true;
  });

  // gRPC precondition error (9)
  mode = 'grpc9';
  await assert.rejects(invoke(), (err: TermsFailure) => {
    assert.equal(err.code, 'TOS_PRECONDITION_REQUIRED');
    assert.equal(err.termsEvidence?.grpcStatus, 9);
    assert.equal(err.termsEvidence.upstreamMessage, 'Precondition required');
    return true;
  });

  // gRPC generic upstream error (13)
  mode = 'grpc13';
  await assert.rejects(invoke(), (err: TermsFailure) => {
    assert.equal(err.code, 'TOS_UPSTREAM_REJECTED');
    assert.equal(err.termsEvidence?.grpcStatus, 13);
    return true;
  });

  // Timeout
  mode = 'hang';
  await assert.rejects(invoke({ timeoutMs: 40 }), (err: TermsFailure) => {
    assert.equal(err.code, 'TOS_TIMEOUT');
    assert.equal(err.status, 504);
    return true;
  });

  // Pre-aborted signal
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(invoke({ signal: preAborted.signal }), (err: TermsFailure) => {
    assert.equal(err.code, 'TOS_CANCELLED');
    assert.equal(err.status, 499);
    return true;
  });

  // In-flight abort
  const inflightAbort = new AbortController();
  setTimeout(() => { inflightAbort.abort(); }, 25);
  await assert.rejects(invoke({ signal: inflightAbort.signal, timeoutMs: 5000 }), (err: TermsFailure) => {
    assert.equal(err.code, 'TOS_CANCELLED');
    assert.equal(err.status, 499);
    return true;
  });
});

void test('subscription-transport.ts: GetUserStatus succeeds and handles HTTP, gRPC, timeout, and abort errors', async (t) => {
  let mode: 'ok' | 'http401' | 'http429' | 'http500' | 'grpc9' | 'hang' = 'ok';
  const seenPaths: string[] = [];

  const server = await startLocalHttp2Server((stream, headers) => {
    seenPaths.push(headers[':path'] ?? '');
    stream.resume();
    if (mode === 'hang') {
      return;
    }
    if (mode === 'ok') {
      assert.equal(headers[':path'], SUBSCRIPTION_RPC);
      assert.equal(headers.authorization, 'Bearer sub-test-token');
      assert.equal(headers['content-type'], 'application/grpc');
      stream.once('end', () => {
        stream.respond(
          { ':status': 200, 'content-type': 'application/grpc' },
          { waitForTrailers: true },
        );
        stream.once('wantTrailers', () => {
          stream.sendTrailers({ 'grpc-status': '0' });
        });
        // field 21 = 2 (pro), field 29 = 0 (not forced)
        stream.end(frameGrpcMessage(Buffer.concat([v(21, 2), v(29, 0)])));
      });
      return;
    }
    if (mode === 'http401') {
      stream.respond({ ':status': 401 });
      stream.end();
      return;
    }
    if (mode === 'http429') {
      stream.respond({ ':status': 429 });
      stream.end();
      return;
    }
    if (mode === 'http500') {
      stream.respond({ ':status': 500 });
      stream.end();
      return;
    }
    stream.respond({ ':status': 200, 'grpc-status': '9' });
    stream.end();
  });
  t.after(() => server.close());

  // Success path
  const okRes = await fetchGoogleSubscription('sub-test-token', {
    connect: server.connect,
  });
  assert.equal(okRes.httpStatus, 200);
  assert.equal(okRes.grpcStatus, 0);
  assert.equal(seenPaths[0], SUBSCRIPTION_RPC);
  const decoded = decodeSubscription(okRes.payload);
  assert.equal(decoded.tier, 'pro');
  assert.equal(decoded.isForced, false);

  // HTTP 401
  mode = 'http401';
  await assert.rejects(
    fetchGoogleSubscription('sub-test-token', { connect: server.connect }),
    (err: SubscriptionFailure) => err.code === 'SUBSCRIPTION_AUTH_REJECTED' && err.status === 401,
  );

  // HTTP 429
  mode = 'http429';
  await assert.rejects(
    fetchGoogleSubscription('sub-test-token', { connect: server.connect }),
    (err: SubscriptionFailure) => err.code === 'SUBSCRIPTION_RATE_LIMITED' && err.status === 429,
  );

  // HTTP 500
  mode = 'http500';
  await assert.rejects(
    fetchGoogleSubscription('sub-test-token', { connect: server.connect }),
    (err: SubscriptionFailure) => err.code === 'SUBSCRIPTION_HTTP_REJECTED' && err.status === 502,
  );

  // gRPC 9
  mode = 'grpc9';
  await assert.rejects(
    fetchGoogleSubscription('sub-test-token', { connect: server.connect }),
    (err: SubscriptionFailure) => err.code === 'SUBSCRIPTION_PRECONDITION_REQUIRED',
  );

  // Timeout
  mode = 'hang';
  await assert.rejects(
    fetchGoogleSubscription('sub-test-token', { connect: server.connect, timeoutMs: 40 }),
    (err: SubscriptionFailure) => err.code === 'SUBSCRIPTION_TIMEOUT' && err.status === 504,
  );

  // Abort
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    fetchGoogleSubscription('sub-test-token', { connect: server.connect, signal: controller.signal }),
    (err: SubscriptionFailure) => err.code === 'SUBSCRIPTION_CANCELLED' && err.status === 499,
  );

  // Empty credential
  await assert.rejects(
    fetchGoogleSubscription('', { connect: server.connect }),
    (err: SubscriptionFailure) => err.code === 'SUBSCRIPTION_CREDENTIAL_REQUIRED' && err.status === 401,
  );
});

void test('oauth-identity.ts: validates identity and rejects unverified email, oversized body, redirects, and non-200 responses', async () => {
  // 1. Valid identity
  let seenUrl = '';
  let seenAuth = '';
  let seenRedirect = '';
  const validFetch: IdentityFetch = (url, init) =>
    runAsync(() => {
      seenUrl = url;
      seenAuth = init.headers.Authorization ?? '';
      seenRedirect = init.redirect;
      return new Response(
        JSON.stringify({
          email_verified: true,
          email: 'alice@example.com',
          sub: '10987654321_abc-XYZ',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

  const identity = await identifyGoogleAccount({ accessToken: 'valid-token' }, { fetchImpl: validFetch });
  assert.equal(seenUrl, 'https://www.googleapis.com/oauth2/v3/userinfo');
  assert.equal(seenAuth, 'Bearer valid-token');
  assert.equal(seenRedirect, 'error');
  assert.deepEqual(identity, { email: 'alice@example.com', subject: '10987654321_abc-XYZ' });

  // 2. Unverified email rejection
  const unverifiedFetch: IdentityFetch = () =>
    runAsync(() =>
      new Response(
        JSON.stringify({
          email_verified: false,
          email: 'unverified@example.com',
          sub: '12345',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  await assert.rejects(
    identifyGoogleAccount({ accessToken: 'valid-token' }, { fetchImpl: unverifiedFetch }),
    (err: unknown) => (err as { code?: unknown; status?: unknown }).code === 'GOOGLE_VERIFIED_EMAIL_REQUIRED' && (err as { status?: unknown }).status === 502,
  );

  // 3. Oversized body rejection (> 32768 bytes)
  const oversizedFetch: IdentityFetch = () =>
    runAsync(() => {
      const payload = JSON.stringify({
        email_verified: true,
        email: 'alice@example.com',
        sub: '12345',
        padding: 'x'.repeat(40_000),
      });
      return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } });
    });
  await assert.rejects(
    identifyGoogleAccount({ accessToken: 'valid-token' }, { fetchImpl: oversizedFetch }),
    (err: unknown) => (err as { code?: unknown; status?: unknown }).code === 'GOOGLE_IDENTITY_UNAVAILABLE' && (err as { status?: unknown }).status === 502,
  );

  // 4. Redirect rejection (redirect: 'error' causes fetch to reject with TypeError)
  const redirectFetch: IdentityFetch = (_url, init) => {
    assert.equal(init.redirect, 'error');
    return Promise.reject(new TypeError('unexpected redirect'));
  };
  await assert.rejects(
    identifyGoogleAccount({ accessToken: 'valid-token' }, { fetchImpl: redirectFetch }),
    (err: unknown) => (err as { code?: unknown; status?: unknown }).code === 'GOOGLE_IDENTITY_UNAVAILABLE' && (err as { status?: unknown }).status === 502,
  );

  // 5. Non-200 error handling
  for (const status of [401, 403, 500]) {
    const errorFetch: IdentityFetch = () =>
      runAsync(() => new Response('error body', { status }));
    await assert.rejects(
      identifyGoogleAccount({ accessToken: 'valid-token' }, { fetchImpl: errorFetch }),
      (err: unknown) => (err as { code?: unknown; status?: unknown }).code === 'GOOGLE_IDENTITY_UNAVAILABLE' && (err as { status?: unknown }).status === 502,
    );
  }

  // 6. Malformed / empty access token fails closed without invoking fetch
  let fetchCalled = false;
  const neverFetch: IdentityFetch = () => {
    fetchCalled = true;
    return runAsync(() => asParam<Response>(null));
  };
  await assert.rejects(
    identifyGoogleAccount({ accessToken: 'bad\r\ntoken' }, { fetchImpl: neverFetch }),
    (err: unknown) => (err as { code?: unknown }).code === 'GOOGLE_IDENTITY_UNAVAILABLE',
  );
  assert.equal(fetchCalled, false);
});

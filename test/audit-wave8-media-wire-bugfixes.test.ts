import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import type http2 from 'node:http2';
import { lengthDelimited as m, varintField as v, varintField } from '../native-wire/protobuf.ts';
import { startLoopbackLogin, type LoopbackLoginConfig } from '../native-wire/oauth-loopback.ts';
import {
  createSameAccountTokenRefresher,
  downloadCommittedMediaWithAuthRetry,
  downloadSupplementalImageBestEffort,
  resolveMediaDeadlineAt,
} from '../src/gateway/native-media-common.ts';
import {
  normalizeVideoGenerationRequest,
  runNativeVideoGeneration,
  type RunNativeVideoGenerationOptions,
} from '../src/gateway/native-video-generation.ts';
import { fetchBoundedMediaBytes } from '../src/gateway/contribution-media-download.ts';
import {
  MAX_UPLOAD_TIMEOUT_MS,
  resolveNativeImageAttachments,
  uploadNativeImages,
  type UploadNativeImagesDeps,
} from '../src/gateway/image-upload.ts';
import type { NativeTransportEvent } from '../src/gateway/native-transport.ts';
import type { MediaGenerationError } from '../src/gateway/native-media-errors.ts';

const VALID_OAUTH_CONFIG: LoopbackLoginConfig = {
  clientId: '1234567890-abc123def456.apps.googleusercontent.com',
  scopes: ['openid', 'email'],
};

function makeTurn(
  events: NativeTransportEvent[],
): { events: AsyncGenerator<NativeTransportEvent, void, void>; cancel: () => void } {
  async function* gen(): AsyncGenerator<NativeTransportEvent, void, void> {
    await Promise.resolve();
    for (const ev of events) {
      yield ev;
    }
  }
  return { events: gen(), cancel() {} };
}

function buildVideoPendingFrame(convId: string, reqId: string, respId = 'rc_vid_wave8'): Buffer {
  const pendingBlock = m(1, m(2, m(1, Buffer.from('Generating video...'))));
  const msgTree = m(1, m(38, pendingBlock));
  const modelResp = Buffer.concat([m(1, Buffer.from(respId)), m(5, msgTree)]);
  const ids = Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from(reqId))]);
  const inner = Buffer.concat([m(1, modelResp), m(2, ids), v(9, 1)]);
  return m(1003, m(1, inner));
}

function makeEnsureCommittedError(): (err: unknown) => MediaGenerationError {
  return (err: unknown): MediaGenerationError => {
    const out = (err instanceof Error ? err : new Error(String(err))) as MediaGenerationError;
    out.generationCommitted = true;
    return out;
  };
}

void describe('Bug 1: non-finite / NaN timeouts in native-media-common and native-video-generation', () => {
  void it('resolveMediaDeadlineAt rejects or falls back safely for NaN/Infinity timeoutMs and non-finite deadlineAt', () => {
    const fixedNow = () => 1_000_000;
    const fromNaN = resolveMediaDeadlineAt(undefined, Number.NaN, fixedNow);
    assert.ok(Number.isFinite(fromNaN) && fromNaN > fixedNow(), `expected finite deadline > now, got ${String(fromNaN)}`);

    const fromInf = resolveMediaDeadlineAt(undefined, Number.POSITIVE_INFINITY, fixedNow);
    assert.ok(Number.isFinite(fromInf) && fromInf > fixedNow(), `expected finite deadline > now, got ${String(fromInf)}`);

    const fromNonFiniteDeadline = resolveMediaDeadlineAt(Number.NaN, Number.NaN, fixedNow);
    assert.ok(Number.isFinite(fromNonFiniteDeadline) && fromNonFiniteDeadline > fixedNow());

    const withCustomDefault = resolveMediaDeadlineAt(undefined, Number.NaN, fixedNow, 45_000);
    assert.equal(withCustomDefault, 1_045_000);

    assert.throws(
      () => resolveMediaDeadlineAt(undefined, Number.NaN, fixedNow, Number.NaN),
      RangeError,
    );
  });

  void it('downloadCommittedMediaWithAuthRetry guards NaN downloadTimeoutMs to a finite positive budget', async () => {
    const seenBudgets: number[] = [];
    const fixedNow = () => 10_000;
    const tokenRefresher = createSameAccountTokenRefresher({
      initialToken: 'ya29.test',
      ensureCommittedError: makeEnsureCommittedError(),
    });

    const result = await downloadCommittedMediaWithAuthRetry({
      mediaLabel: 'video',
      effectiveDeadlineAt: 25_000,
      downloadTimeoutMs: Number.NaN,
      now: fixedNow,
      tokenRefresher,
      download: (_token, budgetMs) => {
        seenBudgets.push(budgetMs);
        return Promise.resolve('ok');
      },
      authErrorCode: 'GENERATED_VIDEO_DOWNLOAD_AUTH',
      timeoutErrorCode: 'GENERATED_VIDEO_DOWNLOAD_TIMEOUT',
      failedErrorCode: 'GENERATED_VIDEO_DOWNLOAD_FAILED',
      authUnavailableMessage: 'auth failed',
      ensureCommittedError: makeEnsureCommittedError(),
    });

    assert.equal(result, 'ok');
    assert.equal(seenBudgets.length, 1);
    assert.ok(Number.isFinite(seenBudgets[0]) && (seenBudgets[0] as number) > 0 && (seenBudgets[0] as number) <= 15_000);
  });

  void it('downloadSupplementalImageBestEffort guards NaN maxTimeoutMs and NaN remainingMs', async () => {
    const seenBudgets: number[] = [];
    const tokenRefresher = createSameAccountTokenRefresher({
      initialToken: 'ya29.test',
      ensureCommittedError: makeEnsureCommittedError(),
    });

    const res = await downloadSupplementalImageBestEffort({
      url: 'https://lh3.googleusercontent.com/gg-dl/sample',
      enabled: true,
      maxTimeoutMs: Number.NaN,
      remainingMs: () => 20_000,
      tokenRefresher,
      downloadImage: (_url, _token, opts) => {
        seenBudgets.push(opts?.timeoutMs ?? Number.NaN);
        return Promise.resolve({
          data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          mimeType: 'image/png',
          width: 1,
          height: 1,
          targetUrl: 'https://lh3.googleusercontent.com/gg-dl/sample',
        });
      },
    });

    assert.ok(res !== null);
    assert.equal(seenBudgets.length, 1);
    assert.ok(Number.isFinite(seenBudgets[0]) && (seenBudgets[0] as number) >= 500 && (seenBudgets[0] as number) <= 10_000);

    let calledOnNaNRemaining = false;
    const skipped = await downloadSupplementalImageBestEffort({
      url: 'https://lh3.googleusercontent.com/gg-dl/sample',
      enabled: true,
      maxTimeoutMs: 5_000,
      remainingMs: () => Number.NaN,
      tokenRefresher,
      downloadImage: () => {
        calledOnNaNRemaining = true;
        return Promise.reject(new Error('should not be called'));
      },
    });
    assert.equal(skipped, null);
    assert.equal(calledOnNaNRemaining, false);
  });

  void it('runNativeVideoGeneration does not produce NaN budgets or 1ms busy-loops for NaN timeoutMs / pollIntervalMs', async () => {
    const req = normalizeVideoGenerationRequest({ prompt: 'clouds drifting over alpine peaks' });
    const controller = new AbortController();
    const abortTimer = setTimeout(() => { controller.abort(); }, 60);

    let pollCalls = 0;
    const seenPollTimeouts: Array<number | undefined> = [];

    const openTurn = () =>
      makeTurn([
        { type: 'frame', bytes: buildVideoPendingFrame('c_wave8_nan_1', 'r_wave8_nan_1') },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);
    const pollTurn = (_token: unknown, _ids: unknown, opts?: { timeoutMs?: number }) => {
      pollCalls++;
      seenPollTimeouts.push(opts?.timeoutMs);
      if (pollCalls >= 3) {
        controller.abort();
      }
      return Promise.resolve({
        videos: [],
        gifs: [],
        pending: [{ statusText: 'still generating' }],
        errors: [],
        malformed: false,
        attribution: null,
        modelDisplayName: null,
      });
    };

    try {
      await assert.rejects(
        () =>
          runNativeVideoGeneration('ya29.test-token', req, {
            signal: controller.signal,
            timeoutMs: Number.NaN,
            pollIntervalMs: Number.NaN,
            openTurn: openTurn as unknown as RunNativeVideoGenerationOptions['openTurn'],
            pollTurn: pollTurn as unknown as RunNativeVideoGenerationOptions['pollTurn'],
            deleteConversation: () => Promise.resolve({ ok: true }),
          }),
        (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'REQUEST_CANCELLED');
          return true;
        },
      );
    } finally {
      clearTimeout(abortTimer);
    }

    assert.equal(pollCalls, 0, `expected default 5s poll sleep (0 polls in 60ms), got ${String(pollCalls)} polls with timeouts=${JSON.stringify(seenPollTimeouts)}`);
  });

  void it('runNativeVideoGeneration falls back to default poll interval when pollIntervalMs <= 0', async () => {
    const req = normalizeVideoGenerationRequest({ prompt: 'ocean waves at dawn' });
    let pollCalls = 0;

    const openTurn = () =>
      makeTurn([
        { type: 'frame', bytes: buildVideoPendingFrame('c_wave8_neg_poll', 'r_wave8_neg_poll') },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);
    const pollTurn = () => {
      pollCalls++;
      return Promise.resolve({
        videos: [],
        gifs: [],
        pending: [{ statusText: 'still generating' }],
        errors: [],
        malformed: false,
        attribution: null,
        modelDisplayName: null,
      });
    };

    const keepAlive = setTimeout(() => {}, 200);
    try {
      await assert.rejects(
        () =>
          runNativeVideoGeneration('ya29.test-token', req, {
            timeoutMs: 50,
            pollIntervalMs: -10,
            openTurn: openTurn as unknown as RunNativeVideoGenerationOptions['openTurn'],
            pollTurn: pollTurn as unknown as RunNativeVideoGenerationOptions['pollTurn'],
            deleteConversation: () => Promise.resolve({ ok: true }),
          }),
        (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'NATIVE_TURN_TIMEOUT');
          return true;
        },
      );
    } finally {
      clearTimeout(keepAlive);
    }

    assert.equal(pollCalls, 0, `expected default poll interval sleep instead of tight loop, got ${String(pollCalls)} poll calls`);
  });
});

void describe('Bug 2: oauth-loopback closes idle preconnect sockets when callback client disconnects mid-token-exchange', () => {
  void it('closes idle preconnect TCP socket promptly after callback client disconnects during pending token exchange', async () => {
    let resolveTokenFetch!: (res: Response) => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markFetchStarted = resolve; });

    const session = await startLoopbackLogin(VALID_OAUTH_CONFIG, {
      fetchImpl: () => {
        markFetchStarted();
        return new Promise<Response>(resolve => { resolveTokenFetch = resolve; });
      },
    });

    const authUrl = new URL(session.authorizationUrl);
    const state = authUrl.searchParams.get('state') as string;
    const redirectUrl = new URL(session.redirectUri);
    const port = Number(redirectUrl.port);

    // 1. Open an idle TCP preconnect socket (never sends an HTTP request).
    const preconnectSocket = net.createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve, reject) => {
      preconnectSocket.once('connect', resolve);
      preconnectSocket.once('error', reject);
    });
    let preconnectClosed = false;
    const preconnectClosePromise = new Promise<void>(resolve => {
      preconnectSocket.once('close', () => {
        preconnectClosed = true;
        resolve();
      });
    });

    // 2. Send the valid callback request on a second socket, then destroy it mid-token-exchange.
    const callbackSocket = net.createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve, reject) => {
      callbackSocket.once('connect', resolve);
      callbackSocket.once('error', reject);
    });
    callbackSocket.write(
      `GET /oauth/callback?state=${encodeURIComponent(state)}&code=test-auth-code HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\nConnection: keep-alive\r\n\r\n`,
    );

    await fetchStarted;
    callbackSocket.destroy();
    await new Promise<void>(resolve => { setTimeout(resolve, 20); });

    // 3. Resolve token exchange and verify session.done resolves AND preconnect socket closes promptly.
    resolveTokenFetch(
      new Response(JSON.stringify({ access_token: 'ya29.fresh-token', refresh_token: '1//ref', expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const tokens = await session.done;
    assert.equal(tokens.accessToken, 'ya29.fresh-token');

    let waitTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        preconnectClosePromise,
        new Promise<void>(resolve => {
          waitTimer = setTimeout(resolve, 400);
        }),
      ]);
      assert.equal(preconnectClosed, true, 'expected idle preconnect socket to be closed after session.done resolved');
    } finally {
      clearTimeout(waitTimer);
      if (!preconnectSocket.destroyed) preconnectSocket.destroy();
      if (!callbackSocket.destroyed) callbackSocket.destroy();
    }
  });
});

void describe('Bug 3: oauth-loopback validates config.loginTimeoutMs', () => {
  void it('rejects immediately with Invalid login timeout for NaN, Infinity, 0, -1, and 2_147_483_648', async () => {
    for (const badTimeout of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 2_147_483_648]) {
      await assert.rejects(
        () => startLoopbackLogin({ ...VALID_OAUTH_CONFIG, loginTimeoutMs: badTimeout }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message, 'Invalid login timeout');
          return true;
        },
        `expected startLoopbackLogin to reject loginTimeoutMs=${String(badTimeout)}`,
      );
    }
  });
});

void describe('Bug 4: fetchBoundedMediaBytes validates timeoutMs and respects already-aborted signal', () => {
  void it('never calls fetchImpl when signal is already aborted', async () => {
    let fetchCalls = 0;
    let onErrorState: { timedOut: boolean } | null = null;
    const cancelErr = Object.assign(new Error('cancelled'), { code: 'REQUEST_CANCELLED' });

    await assert.rejects(
      () =>
        fetchBoundedMediaBytes({
          targetUrl: 'https://contribution.usercontent.google.com/download?c=test',
          accessToken: 'ya29.test',
          accept: 'video/mp4',
          maxBytes: 1024,
          timeoutMs: 5_000,
          timeoutMessage: 'timed out',
          signal: AbortSignal.abort(new Error('caller aborted')),
          fetchImpl: () => {
            fetchCalls++;
            return Promise.resolve(new Response('ok'));
          },
          validateResponse: () => {},
          onNoStream: () => { throw new Error('no stream'); },
          onTooLarge: () => { throw new Error('too large'); },
          onError: (_err, state) => {
            onErrorState = state;
            throw cancelErr;
          },
        }),
      (err: unknown) => err === cancelErr,
    );

    assert.equal(fetchCalls, 0, 'fetchImpl must not be called when signal is already aborted');
    assert.deepEqual(onErrorState, { timedOut: false });
  });

  void it('rejects with RangeError for NaN, 0, -1, and Infinity timeoutMs', async () => {
    let fetchCalls = 0;
    for (const badTimeout of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () =>
          fetchBoundedMediaBytes({
            targetUrl: 'https://contribution.usercontent.google.com/download?c=test',
            accessToken: 'ya29.test',
            accept: 'video/mp4',
            maxBytes: 1024,
            timeoutMs: badTimeout,
            timeoutMessage: 'timed out',
            fetchImpl: () => {
              fetchCalls++;
              return Promise.resolve(new Response('ok'));
            },
            validateResponse: () => {},
            onNoStream: () => { throw new Error('no stream'); },
            onTooLarge: () => { throw new Error('too large'); },
            onError: (err) => { throw err; },
          }),
        RangeError,
        `expected RangeError for timeoutMs=${String(badTimeout)}`,
      );
    }
    assert.equal(fetchCalls, 0);
  });
});

void describe('Bug 5: uploadNativeImages accepts signal: null and resolveNativeImageAttachments sanitizes timeouts', () => {
  void it('uploadNativeImages accepts signal: null without throwing NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', async () => {
    const fakeConnect: NonNullable<UploadNativeImagesDeps['connect']> = () => {
      const session = new EventEmitter() as EventEmitter & {
        destroyed: boolean;
        closed: boolean;
        socket: { setKeepAlive: () => void };
        destroy: () => void;
        request: (headers: Record<string, string>) => EventEmitter & { end: (body?: Buffer) => void; close: () => void; rstCode: number };
      };
      session.destroyed = false;
      session.closed = false;
      session.socket = { setKeepAlive() {} };
      session.destroy = () => { session.destroyed = true; };
      session.request = (headers) => {
        const stream = new EventEmitter() as EventEmitter & { end: (body?: Buffer) => void; close: () => void; rstCode: number };
        stream.rstCode = 0;
        stream.close = () => {};
        stream.end = () => {
          queueMicrotask(() => {
            if (headers[':method'] === 'POST') {
              stream.emit('response', {
                ':status': 200,
                'x-goog-upload-status': 'active',
                'x-goog-upload-url': 'https://push.clients6.google.com/upload/?upload_id=test_null_signal',
              });
              stream.emit('end');
              stream.emit('close');
            } else {
              stream.emit('response', {
                ':status': 200,
                'x-goog-upload-status': 'final',
              });
              stream.emit('data', Buffer.from('/contrib_service/ttl_1d/blob_null_sig'));
              stream.emit('end');
              stream.emit('close');
            }
          });
        };
        return stream;
      };
      return session as unknown as http2.ClientHttp2Session;
    };

    const uploaded = await uploadNativeImages(
      'ya29.valid-token',
      [{ data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png' }],
      { signal: null, timeoutMs: 10_000 },
      { connect: fakeConnect },
    );

    assert.deepEqual(uploaded, [{ blobId: '/contrib_service/ttl_1d/blob_null_sig', mimeType: 'image/png' }]);
  });

  void it('resolveNativeImageAttachments sanitizes NaN and > MAX_UPLOAD_TIMEOUT_MS timeouts', async () => {
    const seenTimeouts: Array<number | undefined> = [];
    const mockUpload: typeof uploadNativeImages = (_token, batch, opts) => {
      seenTimeouts.push(opts?.timeoutMs);
      return Promise.resolve(batch.map((img, i) => ({ blobId: `blob_${String(i)}`, mimeType: img.mimeType })));
    };
    const sampleImage = [{ data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png' }];

    await resolveNativeImageAttachments('ya29.valid-token', sampleImage, {
      timeoutMs: Number.NaN,
      uploadImages: mockUpload,
    });
    await resolveNativeImageAttachments('ya29.valid-token', sampleImage, {
      timeoutMs: 999_999,
      maxUploadTimeoutMs: 999_999,
      uploadImages: mockUpload,
    });

    assert.equal(seenTimeouts.length, 2);
    assert.ok(
      Number.isSafeInteger(seenTimeouts[0]) && (seenTimeouts[0] as number) >= 1 && (seenTimeouts[0] as number) <= MAX_UPLOAD_TIMEOUT_MS,
      `expected safe positive timeout <= ${String(MAX_UPLOAD_TIMEOUT_MS)} for NaN input, got ${String(seenTimeouts[0])}`,
    );
    assert.ok(
      Number.isSafeInteger(seenTimeouts[1]) && (seenTimeouts[1] as number) >= 1 && (seenTimeouts[1] as number) <= MAX_UPLOAD_TIMEOUT_MS,
      `expected clamped timeout <= ${String(MAX_UPLOAD_TIMEOUT_MS)} for 999_999 input, got ${String(seenTimeouts[1])}`,
    );
  });
});

void describe('Bug 6: protobuf varintField preserves Number.isSafeInteger validation', () => {
  void it('throws RangeError(Invalid integer) for unsafe number 2 ** 53 while allowing bigint 2n ** 53n', () => {
    assert.throws(
      () => varintField(1, 2 ** 53),
      (err: unknown) => err instanceof RangeError && err.message === 'Invalid integer',
    );
    const encoded = varintField(1, 2n ** 53n);
    assert.ok(Buffer.isBuffer(encoded) && encoded.length > 1);
  });
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { lengthDelimited, parse, varintField } from '../native-wire/protobuf.ts';
import { decodeGeneratedMusicDetailed, firstMessageFieldsStrict, frameGrpcMessage } from '../native-wire/robin-current.ts';
import { decodeGeneratedVideosDetailed } from '../native-wire/robin-video.ts';
import { downloadGeneratedGif } from '../src/gateway/native-video-download.ts';
import { sendUnaryGrpcRaw } from '../src/gateway/unary-grpc-transport.ts';
import { asParam } from './gateway-fixture-types.ts';

function wrapMessageNodeFields(blockFieldNumber: number, blockPayload: Buffer) {
  const messageNode = lengthDelimited(blockFieldNumber, blockPayload);
  const messageTree = lengthDelimited(1, messageNode);
  const modelResponse = lengthDelimited(5, messageTree);
  return parse(lengthDelimited(1, modelResponse));
}

void describe('Wave 10 refactor review regression fixes', () => {
  void it('1. firstMessageFieldsStrict marks non-wire-2 meta3/opts8 as malformed in music and video decoders', () => {
    const direct = firstMessageFieldsStrict(parse(varintField(3, 1)), 3);
    assert.equal(direct.malformed, true);

    const musicTrackBadMeta3 = lengthDelimited(1, lengthDelimited(1, varintField(3, 1)));
    const musicRes = decodeGeneratedMusicDetailed(wrapMessageNodeFields(38, musicTrackBadMeta3));
    assert.equal(musicRes.malformed, true);

    const musicTrackBadOpts8 = lengthDelimited(1, lengthDelimited(1, varintField(8, 1)));
    const musicOptsRes = decodeGeneratedMusicDetailed(wrapMessageNodeFields(38, musicTrackBadOpts8));
    assert.equal(musicOptsRes.malformed, true);

    const videoBadMeta3 = lengthDelimited(1, lengthDelimited(1, varintField(3, 1)));
    const videoRes = decodeGeneratedVideosDetailed(wrapMessageNodeFields(38, videoBadMeta3));
    assert.equal(videoRes.malformed, true);
  });

  void it('2. downloadGeneratedGif guards Object.prototype keys in error code map and preserves generationCommitted', async () => {
    const protoErr = Object.assign(new Error('upstream weird error'), { code: 'constructor' });
    await assert.rejects(
      () => downloadGeneratedGif(
        'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqncSx0qgU0EyrCoCl_PjMmaWHt',
        'tok-1',
        { downloadImage: () => Promise.reject(protoErr) },
      ),
      (err: unknown) => {
        const e = err as { code?: unknown; status?: unknown; generationCommitted?: unknown };
        assert.equal(e.code, 'GENERATED_VIDEO_DOWNLOAD_FAILED');
        assert.equal(e.status, 502);
        assert.equal(e.generationCommitted, true);
        return true;
      },
    );
  });

  void it('3. sendUnaryGrpcRaw checks rstCode on request aborted before falling back to STREAM_ABORTED', async () => {
    const fakeClient = new EventEmitter() as EventEmitter & {
      destroyed: boolean;
      closed: boolean;
      socket: null;
      request: () => EventEmitter & { rstCode: number; end: () => void; close: () => void };
      close: () => void;
      destroy: () => void;
    };
    fakeClient.destroyed = false;
    fakeClient.closed = false;
    fakeClient.socket = null;
    fakeClient.close = () => { fakeClient.closed = true; };
    fakeClient.destroy = () => { fakeClient.destroyed = true; };

    const fakeReq = new EventEmitter() as EventEmitter & {
      rstCode: number;
      end: () => void;
      close: () => void;
    };
    fakeReq.rstCode = 0;
    fakeReq.close = () => {};
    fakeReq.end = () => {
      queueMicrotask(() => {
        fakeReq.rstCode = 8; // NGHTTP2_CANCEL
        fakeReq.emit('aborted');
      });
    };
    fakeClient.request = () => fakeReq;

    const outcome = await sendUnaryGrpcRaw({
      origin: 'https://example.test',
      rpcPath: '/test.Svc/Unary',
      accessToken: 'tok-1',
      payload: Buffer.alloc(0),
      timeoutMs: 1000,
      maxRawBytes: 1024,
      maxMessageBytes: 1024,
      userAgent: 'test-ua',
      connect: asParam(() => fakeClient),
    });

    assert.equal(outcome.failure, 'STREAM_RESET');
    assert.equal(outcome.rstCode, 8);
  });

  void it('4. sendUnaryGrpcRaw with settleOnClose=false ignores early client close before request drains valid response', async () => {
    const fakeClient = new EventEmitter() as EventEmitter & {
      destroyed: boolean;
      closed: boolean;
      socket: null;
      request: () => EventEmitter & { rstCode: number; end: () => void; close: () => void };
      close: () => void;
      destroy: () => void;
    };
    fakeClient.destroyed = false;
    fakeClient.closed = false;
    fakeClient.socket = null;
    fakeClient.close = () => { fakeClient.closed = true; };
    fakeClient.destroy = () => { fakeClient.destroyed = true; };

    const fakeReq = new EventEmitter() as EventEmitter & {
      rstCode: number;
      end: () => void;
      close: () => void;
    };
    fakeReq.rstCode = 0;
    fakeReq.close = () => {};
    fakeReq.end = () => {
      queueMicrotask(() => {
        fakeReq.emit('response', { ':status': 200, 'grpc-status': '0' });
        // Server closes HTTP/2 session before request drains buffered data/end
        fakeClient.emit('close');
        fakeReq.emit('data', frameGrpcMessage(Buffer.from([1, 2, 3])));
        fakeReq.emit('end');
      });
    };
    fakeClient.request = () => fakeReq;

    const outcome = await sendUnaryGrpcRaw({
      origin: 'https://example.test',
      rpcPath: '/test.Svc/Unary',
      accessToken: 'tok-1',
      payload: Buffer.alloc(0),
      timeoutMs: 1000,
      maxRawBytes: 1024,
      maxMessageBytes: 1024,
      userAgent: 'test-ua',
      settleOnClose: false,
      connect: asParam(() => fakeClient),
    });

    assert.equal(outcome.failure, null);
    assert.deepEqual(outcome.frame, Buffer.from([1, 2, 3]));
  });
});

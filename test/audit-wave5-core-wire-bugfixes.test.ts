import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { lengthDelimited as m, parse, varintField as v } from '../native-wire/protobuf.ts';
import {
  compileConsumerTools,
  ConsumerToolError,
  decodeClientFunctionCallArgs,
} from '../native-wire/consumer-tool-codec.ts';
import { decodeGeneratedVideosDetailed } from '../native-wire/robin-video.ts';
import { decodeGeneratedMusicDetailed } from '../native-wire/robin-current.ts';
import { decodeImageBytes, MAX_IMAGE_BYTES } from '../src/image-input.ts';
import { fetchBoundedMediaBytes } from '../src/gateway/contribution-media-download.ts';
import {
  downloadGeneratedImage,
  MAX_GENERATED_IMAGE_BYTES,
} from '../src/gateway/native-image-download.ts';
import {
  downloadGeneratedGif,
  downloadGeneratedVideo,
  MAX_GENERATED_VIDEO_BYTES,
} from '../src/gateway/native-video-download.ts';
import { uploadNativeImages } from '../src/gateway/image-upload.ts';
import { asParam } from './gateway-fixture-types.ts';
import type { UntypedRecord } from './gateway-fixture-types.ts';

const SAMPLE_GIF_URL = 'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqncSx0qgU0EyrCoCl_PjMmaWHt';
const SAMPLE_VIDEO_URL = 'https://contribution.usercontent.google.com/download?c=veo_wave5_test';
const SAMPLE_MUSIC_URL = 'https://contribution.usercontent.google.com/download?c=lyria_wave5_test';

function buildValidGifOfSize(minBytes: number): Buffer {
  const header = Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    0x01, 0x00, 0x01, 0x00,             // 1x1
    0x80, 0x00, 0x00,                   // GCT flag (2 colors)
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff, // GCT (6 bytes)
    0x2c, 0x00, 0x00, 0x00, 0x00,       // Image descriptor at (0,0)
    0x01, 0x00, 0x01, 0x00, 0x00,       // 1x1, no LCT
    0x02,                               // LZW min code size = 2
  ]);
  const subBlockPayloadSize = 255;
  const subBlockTotalSize = subBlockPayloadSize + 1;
  const subBlockCount = Math.max(1, Math.ceil((minBytes - header.length - 2) / subBlockTotalSize));
  const out = Buffer.allocUnsafe(header.length + subBlockCount * subBlockTotalSize + 2);
  header.copy(out, 0);
  let offset = header.length;
  for (let i = 0; i < subBlockCount; i++) {
    out[offset++] = subBlockPayloadSize;
    out.fill(0, offset, offset + subBlockPayloadSize);
    offset += subBlockPayloadSize;
  }
  out[offset++] = 0x00; // sub-block terminator
  out[offset] = 0x3b; // GIF trailer
  return out;
}

function streamResponse(bytes: Buffer, headers: Record<string, string>): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers });
}

interface MockStream extends EventEmitter {
  headers: Record<string, string>;
  rstCode: number;
  readableEnded: boolean;
  end(chunk?: Buffer): void;
  close(): void;
}
interface MockSession extends EventEmitter {
  destroyed: boolean;
  closed: boolean;
  destroy(): void;
  request(headers: Record<string, string>): MockStream;
}
type ConnectFn = NonNullable<NonNullable<Parameters<typeof uploadNativeImages>[3]>['connect']>;

void describe('audit wave 5 core and wire bugfixes', () => {
  void it('1. downloadGeneratedGif accepts valid GIFs between 20 MiB and 100 MiB', async () => {
    const gif21MiB = buildValidGifOfSize(MAX_IMAGE_BYTES + 1024 * 1024);
    assert.ok(gif21MiB.length > MAX_IMAGE_BYTES && gif21MiB.length < MAX_GENERATED_VIDEO_BYTES);

    // Direct decodeImageBytes with explicit maxBytes > 20 MiB succeeds.
    const decoded = decodeImageBytes(gif21MiB, 'image/gif', MAX_GENERATED_VIDEO_BYTES);
    assert.equal(decoded.mimeType, 'image/gif');
    assert.equal(decoded.width, 1);
    assert.equal(decoded.height, 1);

    // End-to-end downloadGeneratedGif delegates to downloadGeneratedImage and succeeds.
    const downloaded = await downloadGeneratedGif(SAMPLE_GIF_URL, 'tok-wave5', {
      fetchImpl: () => Promise.resolve(
        streamResponse(gif21MiB, {
          'content-type': 'image/gif',
          'content-length': String(gif21MiB.length),
        }),
      ),
    });
    assert.equal(downloaded.mimeType, 'image/gif');
    assert.equal(downloaded.data.length, gif21MiB.length);
    assert.equal(downloaded.width, 1);
    assert.equal(downloaded.height, 1);
  });

  void it('2. uploadNativeImages succeeds when HTTP/2 session closes cleanly after final PUT end', async () => {
    for (const closeBeforeStreamClose of [true, false]) {
      const session = new EventEmitter() as MockSession;
      session.destroyed = false;
      session.closed = false;
      session.destroy = () => { session.destroyed = true; };
      session.request = (headers: Record<string, string>) => {
        const stream = new EventEmitter() as MockStream;
        stream.headers = headers;
        stream.rstCode = 0;
        stream.readableEnded = false;
        stream.close = () => {};
        stream.end = () => {
          queueMicrotask(() => {
            if (headers[':method'] === 'POST') {
              stream.emit('response', {
                ':status': 200,
                'x-goog-upload-status': 'active',
                'x-goog-upload-url': 'https://push.clients6.google.com/upload/session?id=wave5',
              });
              stream.readableEnded = true;
              stream.emit('end');
              stream.emit('close');
            } else {
              stream.emit('response', { ':status': 200, 'x-goog-upload-status': 'final' });
              stream.emit('data', Buffer.from('blob-wave5-clean-close'));
              stream.readableEnded = true;
              stream.emit('end');
              if (closeBeforeStreamClose) {
                session.closed = true;
                session.emit('close');
                stream.emit('close');
              } else {
                stream.emit('close');
                session.closed = true;
                session.emit('close');
              }
            }
          });
        };
        return stream;
      };

      const res = await uploadNativeImages(
        'tok-wave5',
        [{ mimeType: 'image/png', data: Buffer.from('png-bytes') }],
        {},
        { connect: asParam<ConnectFn>(() => session) },
      );
      assert.deepEqual(res, [{ blobId: 'blob-wave5-clean-close', mimeType: 'image/png' }]);
    }
  });

  void it('3. maxBytes: NaN / non-finite / non-positive cannot bypass download size limits', async () => {
    const tinyBody = Buffer.from('0123456789');

    // fetchBoundedMediaBytes must reject non-finite or non-positive maxBytes.
    for (const badMax of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        fetchBoundedMediaBytes({
          targetUrl: SAMPLE_VIDEO_URL,
          accessToken: 'tok-wave5',
          accept: 'video/mp4',
          maxBytes: badMax,
          timeoutMs: 5000,
          timeoutMessage: 'timeout',
          fetchImpl: () => Promise.resolve(streamResponse(tinyBody, { 'content-type': 'video/mp4' })),
          validateResponse: () => {},
          onNoStream: () => { throw new Error('no stream'); },
          onTooLarge: () => { throw new Error('too large'); },
          onError: err => { throw err; },
        }),
        RangeError,
      );
    }

    // downloadGeneratedVideo with maxBytes: NaN must still enforce MAX_GENERATED_VIDEO_BYTES.
    await assert.rejects(
      downloadGeneratedVideo(SAMPLE_VIDEO_URL, 'tok-wave5', {
        maxBytes: Number.NaN,
        fetchImpl: () => Promise.resolve(
          streamResponse(tinyBody, {
            'content-type': 'video/mp4',
            'content-length': String(MAX_GENERATED_VIDEO_BYTES + 1),
          }),
        ),
      }),
      err => {
        assert.equal((err as UntypedRecord).code, 'GENERATED_VIDEO_TOO_LARGE');
        return true;
      },
    );

    // downloadGeneratedGif with maxBytes: NaN must still enforce MAX_GENERATED_VIDEO_BYTES.
    await assert.rejects(
      downloadGeneratedGif(SAMPLE_GIF_URL, 'tok-wave5', {
        maxBytes: Number.NaN,
        fetchImpl: () => Promise.resolve(
          streamResponse(tinyBody, {
            'content-type': 'image/gif',
            'content-length': String(MAX_GENERATED_VIDEO_BYTES + 1),
          }),
        ),
      }),
      err => {
        assert.equal((err as UntypedRecord).code, 'GENERATED_VIDEO_TOO_LARGE');
        return true;
      },
    );

    // downloadGeneratedImage with maxBytes: NaN must still enforce MAX_GENERATED_IMAGE_BYTES.
    await assert.rejects(
      downloadGeneratedImage(SAMPLE_GIF_URL, 'tok-wave5', {
        maxBytes: Number.NaN,
        fetchImpl: () => Promise.resolve(
          streamResponse(tinyBody, {
            'content-type': 'image/gif',
            'content-length': String(MAX_GENERATED_IMAGE_BYTES + 1),
          }),
        ),
      }),
      err => {
        assert.equal((err as UntypedRecord).code, 'GENERATED_IMAGE_TOO_LARGE');
        return true;
      },
    );
  });

  void it('4. invalid UTF-8 in tool-call string argument throws ConsumerToolError(INVALID_NATIVE_ARGUMENTS, 502)', () => {
    const registry = compileConsumerTools([
      {
        type: 'function',
        function: {
          name: 'echo',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
        },
      },
    ]);
    const badUtf8 = Buffer.from([0xff, 0xfe]);
    const valueMsg = m(3, badUtf8); // Beyond_Value.string_value (field 3)
    const structEntry = Buffer.concat([m(1, Buffer.from('text')), m(2, valueMsg)]);
    const argsStruct = m(1, structEntry);
    const callPayload = Buffer.concat([
      m(1, Buffer.from('echo')),
      m(2, Buffer.from('fn-call-1')),
      m(3, argsStruct),
    ]);
    const callArgsBytes = m(1, callPayload);

    assert.throws(
      () => decodeClientFunctionCallArgs(callArgsBytes, registry),
      err => {
        assert.ok(err instanceof ConsumerToolError, `expected ConsumerToolError, got ${String(err)}`);
        assert.equal(err.code, 'INVALID_NATIVE_ARGUMENTS');
        assert.equal(err.status, 502);
        return true;
      },
    );
  });

  void it('5. sub-second proto3 Duration (seconds omitted) decodes durationMs in robin-video and robin-current', () => {
    // Video: google.protobuf.Duration with only nanos (field 2 = 750_000_000 => 750 ms)
    const videoDuration = v(2, 750_000_000);
    const videoMeta = m(1, videoDuration);
    const videoAvail = Buffer.concat([
      m(1, Buffer.from(SAMPLE_VIDEO_URL)),
      m(3, videoMeta),
    ]);
    const videoTree = m(1, m(38, m(1, m(1, videoAvail))));
    const videoResp = m(1, m(5, videoTree));
    const decodedVideos = decodeGeneratedVideosDetailed(parse(videoResp));
    assert.equal(decodedVideos.videos.length, 1);
    assert.equal(decodedVideos.videos[0]?.durationMs, 750);

    // Music: google.protobuf.Duration with only nanos (field 2 = 500_000_000 => 500 ms)
    const musicDuration = v(2, 500_000_000);
    const musicMeta = m(1, musicDuration);
    const audioOpt = Buffer.concat([
      m(1, Buffer.from(SAMPLE_MUSIC_URL)),
      m(6, Buffer.from('audio/mpeg')),
      v(7, 2),
    ]);
    const track = Buffer.concat([
      m(1, Buffer.from(SAMPLE_MUSIC_URL)),
      m(3, musicMeta),
      m(8, m(1, audioOpt)),
    ]);
    const musicTree = m(1, m(38, m(1, m(1, track))));
    const musicResp = m(1, m(5, musicTree));
    const decodedMusic = decodeGeneratedMusicDetailed(parse(musicResp));
    assert.equal(decodedMusic.tracks.length, 1);
    assert.equal(decodedMusic.tracks[0]?.durationMs, 500);
  });
});

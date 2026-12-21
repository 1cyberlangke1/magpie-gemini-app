import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http2 from 'node:http2';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { frameGrpcMessage } from '../native-wire/robin-current.ts';
import {
  normalizeVideoGenerationRequest,
  runNativeVideoGeneration,
  startNativeVideoGeneration,
  type RunNativeVideoGenerationOptions,
  type StartNativeVideoGenerationOptions,
} from '../src/gateway/native-video-generation.ts';
import {
  pollNativeVideoTurn,
  type PollNativeVideoTurnOptions,
} from '../src/gateway/native-video-poll.ts';
import {
  normalizeMusicGenerationRequest,
  runNativeMusicGeneration,
  type RunNativeMusicGenerationOptions,
} from '../src/gateway/native-music-generation.ts';
import { saveGeneratedMediaFile } from '../extensions/mcp/media-attachments.ts';
import type { NativeTransportEvent } from '../src/gateway/native-transport.ts';

const SAMPLE_VIDEO_URL = 'https://contribution.usercontent.google.com/download?c=veo_test_video';
const SAMPLE_MUSIC_URL = 'https://contribution.usercontent.google.com/download?c=lyria_test_audio';
const SAMPLE_COVER_URL = 'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqncSx0qgU0EyrCoCl_PjMmaWHt';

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

function buildVideoPendingFrame(convId: string, reqId: string, respId = 'rc_vid_1'): Buffer {
  const pendingBlock = m(1, m(2, m(1, Buffer.from('Generating video...'))));
  const msgTree = m(1, m(38, pendingBlock));
  const modelResp = Buffer.concat([m(1, Buffer.from(respId)), m(5, msgTree)]);
  const ids = Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from(reqId))]);
  const inner = Buffer.concat([m(1, modelResp), m(2, ids), v(9, 1)]);
  return m(1003, m(1, inner));
}

function buildVideoAvailableInner(convId: string, reqId: string, extraFields: Buffer[] = []): Buffer {
  const availBlock = m(1, m(1, m(1, Buffer.from(SAMPLE_VIDEO_URL))));
  const msgTree = m(1, m(38, availBlock));
  const modelResp = Buffer.concat([m(1, Buffer.from('rc_vid_avail')), m(5, msgTree)]);
  const ids = Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from(reqId))]);
  return Buffer.concat([m(1, modelResp), m(2, ids), ...extraFields, v(9, 1)]);
}

function buildVideoAvailableFrame(convId: string, reqId: string, extraFields: Buffer[] = []): Buffer {
  return m(1003, m(1, buildVideoAvailableInner(convId, reqId, extraFields)));
}

function buildMusicTrackFrame(): Buffer {
  const audioOpt = Buffer.concat([
    m(1, Buffer.from(SAMPLE_MUSIC_URL)),
    m(6, Buffer.from('audio/mpeg')),
    v(7, 2),
    m(8, Buffer.from('chill-beats.mp3')),
  ]);
  const track = Buffer.concat([
    m(1, Buffer.from(SAMPLE_MUSIC_URL)),
    m(2, Buffer.from(SAMPLE_COVER_URL)),
    m(8, m(1, audioOpt)),
  ]);
  const msgTree = m(1, m(38, m(1, m(1, track))));
  const modelResp = Buffer.concat([m(1, Buffer.from('rc_music_1')), m(5, msgTree)]);
  const inner = Buffer.concat([m(1, modelResp), v(9, 1)]);
  return m(1003, m(1, inner));
}

function makeCodeError(code: string, message: string, status?: number): Error & { code: string; status?: number } {
  return Object.assign(new Error(message), {
    code,
    ...(status !== undefined ? { status } : {}),
  });
}

void describe('audit media generation and attachment bugfixes', () => {
  void it('1. runNativeVideoGeneration does not retry non-transient poll errors (502 NATIVE_VIDEO_RESPONSE_INVALID / 503 NATIVE_CREDENTIAL_REQUIRED)', async () => {
    const req = normalizeVideoGenerationRequest({ prompt: 'a sunset over mountains' });

    for (const [code, status] of [
      ['NATIVE_VIDEO_RESPONSE_INVALID', 502],
      ['NATIVE_CREDENTIAL_REQUIRED', 503],
    ] as const) {
      let pollCalls = 0;
      const openTurn = () =>
        makeTurn([
          { type: 'frame', bytes: buildVideoPendingFrame('c_poll_non_transient_1', 'r_poll_non_transient_1') },
          { type: 'end', httpStatus: 200, grpcStatus: 0 },
        ]);
      const pollTurn = () => {
        pollCalls++;
        return Promise.reject(makeCodeError(code, `non-transient ${code}`, status));
      };

      await assert.rejects(
        () =>
          runNativeVideoGeneration('ya29.test-token', req, {
            pollIntervalMs: 0,
            openTurn: openTurn as unknown as RunNativeVideoGenerationOptions['openTurn'],
            pollTurn: pollTurn as unknown as RunNativeVideoGenerationOptions['pollTurn'],
          }),
        (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, code);
          return true;
        },
      );
      assert.equal(pollCalls, 1, `expected 1 poll call for ${code} (${String(status)}), got ${String(pollCalls)}`);
    }
  });

  void it('2. startNativeVideoGeneration allows benign thought-summary status on field 8 and fails closed on malformed/mismatched field 8', async () => {
    const req = normalizeVideoGenerationRequest({ prompt: 'waves crashing on rocks' });
    const thoughtText = 'Thinking about video...';

    // Benign thought-summary status: { 1: <utf8>, 6: { 1: <identical utf8> } }
    const benignField8 = m(8, Buffer.concat([m(1, Buffer.from(thoughtText)), m(6, m(1, Buffer.from(thoughtText)))]));
    const benignResult = await startNativeVideoGeneration('ya29.test-token', req, {
      openTurn: (() =>
        makeTurn([
          { type: 'frame', bytes: buildVideoAvailableFrame('c_thought_ok_1', 'r_thought_ok_1', [benignField8]) },
          { type: 'end', httpStatus: 200, grpcStatus: 0 },
        ])) as unknown as StartNativeVideoGenerationOptions['openTurn'],
    });
    assert.equal(benignResult.videos.length, 1);

    // Mismatched wrapper text on field 8 must fail closed
    const mismatchedField8 = m(
      8,
      Buffer.concat([m(1, Buffer.from(thoughtText)), m(6, m(1, Buffer.from('Different text')))]),
    );
    await assert.rejects(
      () =>
        startNativeVideoGeneration('ya29.test-token', req, {
          openTurn: (() =>
            makeTurn([
              { type: 'frame', bytes: buildVideoAvailableFrame('c_thought_bad_1', 'r_thought_bad_1', [mismatchedField8]) },
              { type: 'end', httpStatus: 200, grpcStatus: 0 },
            ])) as unknown as StartNativeVideoGenerationOptions['openTurn'],
        }),
      (err: unknown) => {
        assert.equal((err as { code?: unknown }).code, 'NATIVE_VIDEO_UNEXPECTED_TOOL');
        return true;
      },
    );

    // Malformed / extra field on field 8 must fail closed
    const extraField8 = m(
      8,
      Buffer.concat([
        m(1, Buffer.from(thoughtText)),
        m(6, m(1, Buffer.from(thoughtText))),
        m(7, Buffer.from('extra')),
      ]),
    );
    await assert.rejects(
      () =>
        startNativeVideoGeneration('ya29.test-token', req, {
          openTurn: (() =>
            makeTurn([
              { type: 'frame', bytes: buildVideoAvailableFrame('c_thought_bad_2', 'r_thought_bad_2', [extraField8]) },
              { type: 'end', httpStatus: 200, grpcStatus: 0 },
            ])) as unknown as StartNativeVideoGenerationOptions['openTurn'],
        }),
      (err: unknown) => {
        assert.equal((err as { code?: unknown }).code, 'NATIVE_VIDEO_UNEXPECTED_TOOL');
        return true;
      },
    );
  });

  void it('3. runNativeVideoGeneration disables temporaryChat for polling, cleans up, and preserves commit metadata when openTurn throws a primitive after commit', async () => {
    const req = normalizeVideoGenerationRequest({ prompt: 'a cat riding a skateboard' });
    let seenTemporaryChat: boolean | undefined;
    const deletedIds: string[] = [];

    const openTurn = (_token: string, options: { temporaryChat?: boolean }) => {
      seenTemporaryChat = options.temporaryChat;
      async function* gen(): AsyncGenerator<NativeTransportEvent, void, void> {
        await Promise.resolve();
        yield { type: 'frame', bytes: buildVideoPendingFrame('c_prim_throw_1', 'r_prim_throw_1') };
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 'boom';
      }
      return { events: gen(), cancel() {} };
    };

    await assert.rejects(
      () =>
        runNativeVideoGeneration('ya29.test-token', req, {
          openTurn: openTurn as unknown as RunNativeVideoGenerationOptions['openTurn'],
          deleteConversation: (_tok, convId) => {
            deletedIds.push(String(convId));
            return Promise.resolve({ ok: true, httpStatus: 200, grpcStatus: 0 });
          },
        }),
      (err: unknown) => {
        assert.equal((err as { generationCommitted?: unknown }).generationCommitted, true);
        return true;
      },
    );
    assert.equal(seenTemporaryChat, false);
    assert.deepEqual(deletedIds, ['c_prim_throw_1']);
  });

  void it('3b. runNativeVideoGeneration retries DeleteConversation once after auth refresh on CLEANUP_AUTH_REJECTED', async () => {
    const req = normalizeVideoGenerationRequest({ prompt: 'a cat riding a skateboard' });
    const seenTokens: string[] = [];

    const openTurn = () =>
      makeTurn([
        { type: 'frame', bytes: buildVideoPendingFrame('c_cleanup_auth_1', 'r_cleanup_auth_1') },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);

    await assert.rejects(
      () =>
        runNativeVideoGeneration('ya29.stale-token', req, {
          openTurn: openTurn as unknown as RunNativeVideoGenerationOptions['openTurn'],
          pollIntervalMs: 0,
          pollTurn: () => Promise.reject(makeCodeError('NATIVE_VIDEO_RESPONSE_INVALID', 'bad poll', 502)),
          refreshAccessToken: () => Promise.resolve('ya29.fresh-token'),
          deleteConversation: (tok) => {
            seenTokens.push(String(tok));
            if (seenTokens.length === 1) {
              return Promise.resolve({ ok: false, code: 'CLEANUP_AUTH_REJECTED' });
            }
            return Promise.resolve({ ok: true });
          },
        }),
    );
    assert.deepEqual(seenTokens, ['ya29.stale-token', 'ya29.fresh-token']);
  });

  void it('4. runNativeMusicGeneration preserves committed music track when cover auth refresh throws NATIVE_TURN_TIMEOUT', async () => {
    const req = normalizeMusicGenerationRequest({ prompt: 'lo-fi chill beats', include_cover: true });
    const fakeTrackBytes = Buffer.from('ID3fake-mp3-data');

    const result = await runNativeMusicGeneration('ya29.test-token', req, {
      openTurn: (() =>
        makeTurn([
          { type: 'frame', bytes: buildMusicTrackFrame() },
          { type: 'end', httpStatus: 200, grpcStatus: 0 },
        ])) as unknown as RunNativeMusicGenerationOptions['openTurn'],
      downloadMusic: () =>
        Promise.resolve({
          data: fakeTrackBytes,
          format: 'mp3',
          mimeType: 'audio/mpeg',
        }),
      downloadCover: () => Promise.reject(makeCodeError('GENERATED_IMAGE_DOWNLOAD_AUTH', 'cover 401', 401)),
      refreshAccessToken: () => Promise.reject(makeCodeError('NATIVE_TURN_TIMEOUT', 'refresh timed out', 504)),
    });

    assert.equal(result.tracks.length, 1);
    const track = result.tracks[0];
    assert.ok(track);
    assert.deepEqual(track.data, fakeTrackBytes);
    assert.equal(track.cover, undefined);
  });

  void it('5. saveGeneratedMediaFile unlinks orphan empty file when writeFile fails so subsequent retry succeeds', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-media-bugfixes-'));
    const targetPath = path.join(tmpDir, 'output.png');
    try {
      await assert.rejects(
        () => saveGeneratedMediaFile(null as unknown as Buffer, 'image/png', targetPath, tmpDir),
        (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'MEDIA_SAVE_FAILED');
          return true;
        },
      );

      assert.equal(fs.existsSync(targetPath), false, 'orphan empty file should have been unlinked');

      const validBytes = Buffer.from('valid-media-bytes');
      const savedPath = await saveGeneratedMediaFile(validBytes, 'image/png', targetPath, tmpDir);
      assert.equal(savedPath, targetPath);
      assert.deepEqual(fs.readFileSync(targetPath), validBytes);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  void it('6. pollNativeVideoTurn does not overwrite completed response if client emits close after req end', async () => {
    // ConversationTurn response wraps ClientGenerateResponse in field 2
    const turnPayload = m(1, m(4, buildVideoAvailableInner('c_poll_close_1', 'r_poll_close_1')));
    const grpcFrame = frameGrpcMessage(turnPayload);

    const fakeConnect = () => {
      const client = new EventEmitter() as EventEmitter & {
        request: () => http2.ClientHttp2Stream;
        destroy: () => void;
      };
      client.destroy = () => {};
      client.request = () => {
        const reqStream = new EventEmitter() as EventEmitter & {
          end: (buf?: Buffer) => void;
          close: () => void;
          rstCode: number;
        };
        reqStream.rstCode = 0;
        reqStream.close = () => {};
        reqStream.end = () => {
          queueMicrotask(() => {
            reqStream.emit('response', { ':status': '200', 'grpc-status': '0' });
            reqStream.emit('data', grpcFrame);
            reqStream.emit('end');
            client.emit('close');
            reqStream.emit('close');
          });
        };
        return reqStream as unknown as http2.ClientHttp2Stream;
      };
      return client as unknown as http2.ClientHttp2Session;
    };

    const polled = await pollNativeVideoTurn(
      'ya29.test-token',
      { conversationId: 'c_poll_close_1', requestId: 'r_poll_close_1' },
      { connect: fakeConnect as unknown as PollNativeVideoTurnOptions['connect'] },
    );
    assert.equal(polled.videos.length, 1);
    assert.equal(polled.videos[0]?.url, SAMPLE_VIDEO_URL);
  });
});

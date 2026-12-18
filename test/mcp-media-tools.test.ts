import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { decodeConversationTurnVideosDetailed } from '../native-wire/robin-video.ts';
import { createMcpToolHandlers, type McpToolAuthManager, type McpToolResult } from '../extensions/mcp/tools.ts';
import { buildImageGenResponseFrame, makeFakeTurn, SAMPLE_GG_DL_URL, TINY_PNG } from './native-image-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, must, runAsync, throwingAsyncIterable } from './strict-helpers.ts';

const SAMPLE_MUSIC_URL = 'https://contribution.usercontent.google.com/download?c=mcp_lyria_audio';
const SAMPLE_VIDEO_URL = 'https://contribution.usercontent.google.com/download?c=mcp_veo_video';
const SAMPLE_THUMB_URL = SAMPLE_GG_DL_URL;
const FAKE_MP3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00fake-mp3-audio-bytes');
const FAKE_MP4 = Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isomfake-mp4-video');

interface SeenTurn {
  accessToken: string;
  opts: Record<string, unknown>;
}

function buildMusicTrackFrame(): Buffer {
  const audioOpt = Buffer.concat([
    m(1, Buffer.from(SAMPLE_MUSIC_URL)),
    m(6, Buffer.from('audio/mpeg')),
    v(7, 2),
    m(8, Buffer.from('synth-wave.mp3')),
  ]);
  const track = Buffer.concat([
    m(1, Buffer.from(SAMPLE_MUSIC_URL)),
    m(2, Buffer.from(SAMPLE_THUMB_URL)),
    m(8, m(1, audioOpt)),
  ]);
  const msgTree = m(1, m(38, m(1, m(1, track))));
  const modelResp = Buffer.concat([m(1, Buffer.from('rc_music_1')), m(5, msgTree)]);
  const inner = Buffer.concat([
    m(1, modelResp),
    v(9, 1),
    m(30, Buffer.from('Used Lyria 3.5 model')),
  ]);
  return m(1003, m(1, inner));
}

function buildVideoPendingFrame(convId: string, reqId: string, respId = 'rc_vid_1'): Buffer {
  const pendingBlock = m(1, m(2, m(1, Buffer.from('Generating video...'))));
  const msgTree = m(1, m(38, pendingBlock));
  const modelResp = Buffer.concat([m(1, Buffer.from(respId)), m(5, msgTree)]);
  const ids = Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from(reqId))]);
  const inner = Buffer.concat([m(1, modelResp), m(2, ids), v(9, 1)]);
  return m(1003, m(1, inner));
}

function buildVideoAvailableTurnPayload(convId: string, reqId: string): Buffer {
  const videoEntry = Buffer.concat([
    m(1, Buffer.from(SAMPLE_VIDEO_URL)),
    m(2, Buffer.from(SAMPLE_THUMB_URL)),
  ]);
  const availBlock = m(1, m(1, videoEntry));
  const msgTree = m(1, m(38, availBlock));
  const modelResp = Buffer.concat([m(1, Buffer.from('rc_vid_avail')), m(5, msgTree)]);
  const ids = Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from(reqId))]);
  const inner = Buffer.concat([
    m(1, modelResp),
    m(2, ids),
    m(30, Buffer.from('Used Veo 3 model')),
    v(9, 1),
  ]);
  return m(1, m(4, inner));
}

function buildYoutubeResponseFrame(text: string, convId = 'c_yt_1'): Buffer {
  const modelResp = Buffer.concat([
    m(1, Buffer.from('rc_yt_1')),
    m(2, m(1, Buffer.from(text))),
  ]);
  const ids = Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from('r_yt_1'))]);
  const inner = Buffer.concat([
    m(1, modelResp),
    m(2, ids),
    v(9, 1),
    m(30, Buffer.from('Used 4 Hydrogen model')),
    v(41, 1),
    v(42, 1),
    m(8, m(2, Buffer.concat([m(1, Buffer.from('youtube_tool')), v(3, 4)]))),
  ]);
  return m(1003, m(1, inner));
}

function makeAuthManager(options: {
  tier?: string;
  subscriptionRpc?: string;
  onRefresh?: (expectedAccountEpoch?: number) => void;
} = {}): McpToolAuthManager {
  const tier = options.tier ?? 'pro';
  let refreshCount = 0;
  return {
    getValidCredential: ({ forceRefresh = false, expectedAccountEpoch } = {}) =>
      runAsync(() => {
        if (forceRefresh) {
          refreshCount++;
          options.onRefresh?.(expectedAccountEpoch);
        }
        return {
          type: 'oauth',
          refresh: 'r-media-1',
          access: forceRefresh ? `tok-fresh-${String(refreshCount)}` : 'tok-initial',
          expires: Date.now() + 600_000,
          subscriptionTier: tier,
          subscriptionRpc: options.subscriptionRpc ?? 'GetUserStatus',
          accountKey: 'acct-media-1',
          accountEpoch: 7,
          readOnlyExternal: false,
          diskRefresh: 'r-media-1',
        };
      }),
  };
}

function metaRecord(result: McpToolResult): Record<string, unknown> {
  assert.ok(result._meta && typeof result._meta === 'object', 'expected _meta object');
  return result._meta;
}

function firstText(result: McpToolResult): string {
  const first = result.content[0];
  return first && first.type === 'text' && typeof first.text === 'string' ? first.text : '';
}

void test('gemini_generate_image happy path saves image and returns inline preview', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-media-img-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const outPath = path.join(tmpDir, 'cat.png');
  const seenTurns: SeenTurn[] = [];
  const handlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'pro' }),
    defaultOutputDir: tmpDir,
    openTurn: (accessToken: string, opts: Record<string, unknown>) => {
      seenTurns.push({ accessToken, opts });
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: () =>
      runAsync(() => ({
        data: TINY_PNG,
        mimeType: 'image/png',
        width: 1,
        height: 1,
      })),
  }));

  const res = await handlers.callTool('gemini_generate_image', {
    prompt: 'a cute pixel cat',
    output_path: outPath,
  });

  assert.equal(res.isError, undefined, firstText(res));
  assert.equal(fs.existsSync(outPath), true);
  assert.deepEqual(fs.readFileSync(outPath), TINY_PNG);
  assert.equal(seenTurns.length, 1);
  assert.equal(must(seenTurns[0]).accessToken, 'tok-initial');
  assert.equal(res.content.length, 2);
  assert.equal(must(res.content[0]).type, 'text');
  assert.match(firstText(res), /Generated image saved to:/);
  const imgItem = must(res.content[1]);
  assert.equal(imgItem.type, 'image');
  assert.equal('mimeType' in imgItem ? imgItem.mimeType : undefined, 'image/png');
  const meta = metaRecord(res);
  assert.equal(meta.path, outPath);
  assert.equal(meta.width, 1);
  assert.equal(meta.height, 1);
  assert.equal(meta.bytes, TINY_PNG.length);
  assert.equal(meta.model, 'nano-banana');
});

void test('gemini_generate_music happy path saves track and optional cover art', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-media-music-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const trackPath = path.join(tmpDir, 'track.mp3');
  const coverPath = path.join(tmpDir, 'cover.png');
  const handlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'pro' }),
    defaultMusicOutputDir: tmpDir,
    openTurn: () => makeFakeTurn([buildMusicTrackFrame()]),
    downloadGeneratedMusic: () =>
      runAsync(() => ({
        data: FAKE_MP3,
        format: 'mp3',
        mimeType: 'audio/mpeg',
        durationMs: 30_000,
      })),
    downloadGeneratedImage: () =>
      runAsync(() => ({
        data: TINY_PNG,
        mimeType: 'image/png',
        width: 1,
        height: 1,
      })),
  }));

  const res = await handlers.callTool('gemini_generate_music', {
    prompt: 'retro synthwave track',
    output_path: trackPath,
    cover_output_path: coverPath,
    include_cover: true,
  });

  assert.equal(res.isError, undefined, firstText(res));
  assert.deepEqual(fs.readFileSync(trackPath), FAKE_MP3);
  assert.deepEqual(fs.readFileSync(coverPath), TINY_PNG);
  assert.equal(res.content.length, 2);
  assert.equal(must(res.content[1]).type, 'image');
  const meta = metaRecord(res);
  assert.equal(meta.path, trackPath);
  assert.equal(meta.coverPath, coverPath);
  assert.equal(meta.format, 'mp3');
  assert.equal(meta.mimeType, 'audio/mpeg');
  assert.equal(meta.model, 'lyria');
});

void test('gemini_generate_video happy path polls turn, saves video + thumbnail, and cleans up conversation', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-media-video-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const videoPath = path.join(tmpDir, 'clip.mp4');
  const thumbPath = path.join(tmpDir, 'thumb.png');
  const deletedConversations: string[] = [];
  let pollCalls = 0;

  const handlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'pro' }),
    defaultVideoOutputDir: tmpDir,
    videoPollIntervalMs: 1,
    openTurn: () =>
      makeFakeTurn([buildVideoPendingFrame('c_vid_happy_1', 'r_vid_happy_1')]),
    pollVideoTurn: () =>
      runAsync(() => {
        pollCalls++;
        return decodeConversationTurnVideosDetailed(
          buildVideoAvailableTurnPayload('c_vid_happy_1', 'r_vid_happy_1'),
        );
      }),
    downloadGeneratedVideo: () =>
      runAsync(() => ({
        data: FAKE_MP4,
        format: 'mp4',
        mimeType: 'video/mp4',
        width: 1280,
        height: 720,
        durationMs: 5_000,
      })),
    downloadGeneratedImage: () =>
      runAsync(() => ({
        data: TINY_PNG,
        mimeType: 'image/png',
        width: 1,
        height: 1,
      })),
    deleteConversation: (_token: string, convId: string) =>
      runAsync(() => {
        deletedConversations.push(convId);
        return { ok: true };
      }),
  }));

  const res = await handlers.callTool('gemini_generate_video', {
    prompt: 'ocean waves at sunrise',
    output_path: videoPath,
    thumbnail_output_path: thumbPath,
    include_thumbnail: true,
  });

  assert.equal(res.isError, undefined, firstText(res));
  assert.equal(pollCalls, 1);
  assert.deepEqual(deletedConversations, ['c_vid_happy_1']);
  assert.deepEqual(fs.readFileSync(videoPath), FAKE_MP4);
  assert.deepEqual(fs.readFileSync(thumbPath), TINY_PNG);
  assert.equal(res.content.length, 2);
  assert.equal(must(res.content[1]).type, 'image');
  const meta = metaRecord(res);
  assert.equal(meta.path, videoPath);
  assert.equal(meta.thumbnailPath, thumbPath);
  assert.equal(meta.format, 'mp4');
  assert.equal(meta.width, 1280);
  assert.equal(meta.height, 720);
  assert.equal(meta.conversationCleanedUp, true);
});

void test('gemini_youtube returns FEATURE_DISABLED when disabled and succeeds when enabled', async () => {
  let openTurnCalls = 0;
  const openTurn = () => {
    openTurnCalls++;
    return {
      cancel() {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: buildYoutubeResponseFrame('Video summary: Rick Astley sings.') };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  };

  const disabledHandlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'pro' }),
    enableYoutube: false,
    openTurn,
  }));
  const disabledRes = await disabledHandlers.callTool('gemini_youtube', {
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  });
  assert.equal(disabledRes.isError, true);
  assert.match(firstText(disabledRes), /FEATURE_DISABLED/);
  assert.match(firstText(disabledRes), /NATIVE_YOUTUBE_DISABLED/);
  assert.equal(openTurnCalls, 0);

  const enabledHandlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'pro' }),
    enableYoutube: true,
    openTurn,
    deleteConversation: () => runAsync(() => ({ ok: true })),
  }));
  const enabledRes = await enabledHandlers.callTool('gemini_youtube', {
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    prompt: 'Summarize this video',
  });
  assert.equal(enabledRes.isError, undefined, firstText(enabledRes));
  assert.equal(openTurnCalls, 1);
  assert.match(firstText(enabledRes), /Rick Astley sings/);
});

void test('free-tier confirmed accounts route nano-banana and lyria to gemini-auto', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-media-free-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const seenTurns: SeenTurn[] = [];
  const handlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'free', subscriptionRpc: 'GetUserStatus' }),
    defaultOutputDir: tmpDir,
    defaultMusicOutputDir: tmpDir,
    openTurn: (accessToken: string, opts: Record<string, unknown>) => {
      seenTurns.push({ accessToken, opts });
      if (opts.nativeToolMode === 'music_generation') {
        return makeFakeTurn([buildMusicTrackFrame()]);
      }
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: () =>
      runAsync(() => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 })),
    downloadGeneratedMusic: () =>
      runAsync(() => ({ data: FAKE_MP3, format: 'mp3', mimeType: 'audio/mpeg' })),
  }));

  const imgRes = await handlers.callTool('gemini_generate_image', { prompt: 'mountain lake' });
  assert.equal(imgRes.isError, undefined, firstText(imgRes));
  assert.equal(metaRecord(imgRes).model, 'gemini-auto');
  assert.equal(must(seenTurns[0]).opts.smartModelSelection, true);

  const musicRes = await handlers.callTool('gemini_generate_music', { prompt: 'ambient piano' });
  assert.equal(musicRes.isError, undefined, firstText(musicRes));
  assert.equal(metaRecord(musicRes).model, 'gemini-auto');
  assert.equal(must(seenTurns[1]).opts.smartModelSelection, true);
});

void test('preflightDistinctOutputPaths rejects colliding output_path and supplemental output paths before upstream call', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-media-collide-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  let openTurnCalls = 0;
  const handlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'pro' }),
    openTurn: () => {
      openTurnCalls++;
      return makeFakeTurn([]);
    },
  }));

  const samePath = path.join(tmpDir, 'same-file.out');
  const musicRes = await handlers.callTool('gemini_generate_music', {
    prompt: 'jazz loop',
    output_path: samePath,
    cover_output_path: samePath,
  });
  assert.equal(musicRes.isError, true);
  assert.match(firstText(musicRes), /INVALID_OUTPUT_PATH/);
  assert.match(firstText(musicRes), /cover_output_path/);

  const videoRes = await handlers.callTool('gemini_generate_video', {
    prompt: 'city skyline',
    output_path: samePath,
    thumbnail_output_path: samePath,
  });
  assert.equal(videoRes.isError, true);
  assert.match(firstText(videoRes), /INVALID_OUTPUT_PATH/);
  assert.match(firstText(videoRes), /thumbnail_output_path/);
  assert.equal(openTurnCalls, 0);
});

void test('post-commit save failure and late abort return generationCommitted=true with retryable=false', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-media-commit-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  // 1. Late abort triggered right after download finishes, before saving to disk
  let openTurnCalls = 0;
  const abortController = new AbortController();
  const abortHandlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'pro' }),
    defaultOutputDir: tmpDir,
    openTurn: () => {
      openTurnCalls++;
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: () =>
      runAsync(() => {
        abortController.abort();
        return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
      }),
  }));

  const abortRes = await abortHandlers.callTool(
    'gemini_generate_image',
    { prompt: 'forest clearing' },
    { signal: abortController.signal },
  );
  assert.equal(abortRes.isError, true);
  assert.equal(openTurnCalls, 1);
  assert.deepEqual(abortRes._meta, { retryable: false, generationCommitted: true });
  assert.match(firstText(abortRes), /do not blindly retry/i);

  // 2. Post-commit save failure (path becomes a directory after preflight & commit, before save)
  const raceDirPath = path.join(tmpDir, 'race-created-dir.png');
  let saveFailOpenTurnCalls = 0;
  const saveFailHandlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'pro' }),
    defaultOutputDir: tmpDir,
    openTurn: () => {
      saveFailOpenTurnCalls++;
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: () =>
      runAsync(() => {
        fs.mkdirSync(raceDirPath);
        return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
      }),
  }));

  const saveFailRes = await saveFailHandlers.callTool('gemini_generate_image', {
    prompt: 'sunset dunes',
    output_path: raceDirPath,
  });
  assert.equal(saveFailRes.isError, true);
  assert.equal(saveFailOpenTurnCalls, 1);
  assert.deepEqual(saveFailRes._meta, { retryable: false, generationCommitted: true });
  assert.match(firstText(saveFailRes), /do not blindly retry/i);
});

void test('pre-commit auth failure retries once on same account epoch, whereas post-commit auth failure never replays generation', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-media-retry-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  // 1. Pre-commit auth failure -> retries once with forceRefresh & pinned accountEpoch
  let preCommitTurns = 0;
  const seenTokens: string[] = [];
  const seenRefreshEpochs: Array<number | undefined> = [];
  const preCommitHandlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({
      tier: 'pro',
      onRefresh: (epoch) => { seenRefreshEpochs.push(epoch); },
    }),
    defaultOutputDir: tmpDir,
    openTurn: (accessToken: string) => {
      preCommitTurns++;
      seenTokens.push(accessToken);
      if (preCommitTurns === 1) {
        return {
          cancel() {},
          events: throwingAsyncIterable(() =>
            Object.assign(new Error('expired'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 401 }),
          ),
        };
      }
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: () =>
      runAsync(() => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 })),
  }));

  const retryRes = await preCommitHandlers.callTool('gemini_generate_image', { prompt: 'starry sky' });
  assert.equal(retryRes.isError, undefined, firstText(retryRes));
  assert.equal(preCommitTurns, 2);
  assert.deepEqual(seenTokens, ['tok-initial', 'tok-fresh-1']);
  assert.deepEqual(seenRefreshEpochs, [7]);

  // 2. Post-commit auth failure -> never replays openTurn and marks generationCommitted=true
  let postCommitTurns = 0;
  const postCommitHandlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: makeAuthManager({ tier: 'pro' }),
    defaultOutputDir: tmpDir,
    openTurn: () => {
      postCommitTurns++;
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: () =>
      Promise.reject(
        Object.assign(new Error('post-commit auth rejected'), {
          code: 'NATIVE_PERMISSION_OR_AUTH',
          status: 401,
          generationCommitted: true,
        }),
      ),
  }));

  const postCommitRes = await postCommitHandlers.callTool('gemini_generate_image', { prompt: 'ocean cliff' });
  assert.equal(postCommitRes.isError, true);
  assert.equal(postCommitTurns, 1, 'must never replay openTurn after upstream generation committed');
  assert.deepEqual(postCommitRes._meta, { retryable: false, generationCommitted: true });
});

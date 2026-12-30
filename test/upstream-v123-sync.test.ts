import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { decodeSafeUint, lengthDelimited, parse, varintField } from '../native-wire/protobuf.ts';
import { NATIVE_VERSION } from '../native-wire/robin-current.ts';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.ts';
import { listNativeConversationsPage } from '../src/gateway/native-conversation-cleanup.ts';
import { runNativeToolTurn } from '../src/gateway/native-search-diagnostic.ts';
import { NativeDirectProvider } from '../src/native-provider.ts';
import {
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
  MAX_VIDEO_GEN_REFERENCE_VIDEOS,
  SUPPORTED_VIDEO_GEN_MODELS,
  normalizeVideoGenerationRequest,
} from '../src/gateway/native-video-request.ts';
import {
  DEFAULT_THINKING_LEVEL,
  resolveDefaultThinkingLevel,
  resolveDefaultThinkingLevelEnv,
  normalizeChatRequest,
} from '../src/openai-contract.ts';
import {
  resolveMaxRecoveryRetriesEnv,
  maxAutomaticRecoveryRetries,
} from '../src/gateway/automatic-recovery.ts';
import { jsonErrorResponse } from '../extensions/opencode/fetch-request.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, must, runAsync } from './strict-helpers.ts';

// Minimal valid 1x1 PNG (67 bytes) and minimal valid MP4 ftyp header (20 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
]);
const TINY_MP4_DATA_URL = `data:video/mp4;base64,${TINY_MP4.toString('base64')}`;

void test('v1.22 f3900cb: listNativeConversationsPage includes ROBINRequestMetadata with clientType=21 and clientVersion', async () => {
  const writtenChunks: Buffer[] = [];
  const mockConnect = () => {
    const client = new EventEmitter() as EventEmitter & {
      request: () => EventEmitter & {
        write: (chunk: Buffer) => void;
        end: () => void;
        close: () => void;
        destroyed: boolean;
      };
      close: () => void;
      destroy: () => void;
      destroyed: boolean;
    };
    client.destroyed = false;
    client.close = () => { client.destroyed = true; };
    client.destroy = () => { client.destroyed = true; };
    client.request = () => {
      const req = new EventEmitter() as EventEmitter & {
        write: (chunk: Buffer) => void;
        end: (chunk?: Buffer) => void;
        close: () => void;
        destroyed: boolean;
      };
      req.destroyed = false;
      req.write = (chunk: Buffer) => { writtenChunks.push(Buffer.from(chunk)); };
      req.close = () => { req.destroyed = true; };
      req.end = (chunk?: Buffer) => {
        if (chunk) writtenChunks.push(Buffer.from(chunk));
        queueMicrotask(() => {
          req.emit('response', { ':status': 200, 'grpc-status': '0' });
          req.emit('end');
        });
      };
      return req;
    };
    return client;
  };

  const res = await listNativeConversationsPage('tok-list', {
    pageSize: 10,
    connect: asParam<Parameters<typeof listNativeConversationsPage>[1]>(mockConnect) as never,
  });
  assert.equal(res.ok, true);
  const rawFrame = Buffer.concat(writtenChunks);
  assert.ok(rawFrame.length > 5);
  const payload = rawFrame.subarray(5);
  const fields = parse(payload);
  const metaField = fields.find((f) => f.number === 4 && f.wire === 2);
  assert.ok(metaField, 'ListConversationsRequest must include field 4 (ROBINRequestMetadata)');
  const metaFields = parse(metaField.payload);
  const clientType = metaFields.find((f) => f.number === 4 && f.wire === 0);
  const clientVersionMsg = metaFields.find((f) => f.number === 3 && f.wire === 2);
  const clientVersion = clientVersionMsg ? parse(clientVersionMsg.payload).find((f) => f.number === 1 && f.wire === 2) : undefined;
  assert.equal(clientType ? decodeSafeUint(clientType.payload) : -1, 21);
  assert.equal(clientVersion?.payload.toString('utf8'), NATIVE_VERSION);
});

void test('v1.22 #83: runNativeToolTurn sets grounding_verified matching searchObserved', async () => {
  const provider = new NativeDirectProvider(
    { getValidAccessToken: () => runAsync(() => 'tok-search') },
    {
      openTurn: () => ({
        cancel() {},
        events: asyncFromSync(
          (function* () {
            yield { type: 'frame' as const, bytes: makeFrame('Direct answer without web search.') };
            yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
          })(),
        ),
      }),
    },
  );

  const normalized = normalizeChatRequest({
    model: 'gemini-neon',
    native_search: 'auto',
    messages: [{ role: 'user', content: 'What is 2+2?' }],
  });

  const result = await runNativeToolTurn({
    provider,
    accountId: 'acc-1',
    body: normalized,
    onDelta: () => {},
    context: { timeoutMs: 10_000 },
  });

  assert.ok(result.nativeSearch);
  assert.equal(result.nativeSearch.grounding_verified, false);
  assert.equal(result.nativeSearch.googleToolReported, false);
});

void test('v1.22 #84: Omni 1.2 video generation supports 5 images + 1 video and consumer-tool-codec accepts video attachments', () => {
  assert.equal(MAX_VIDEO_GEN_REFERENCE_IMAGES, 5);
  assert.equal(MAX_VIDEO_GEN_REFERENCE_VIDEOS, 1);
  assert.ok(SUPPORTED_VIDEO_GEN_MODELS.includes('omni'));
  assert.ok(SUPPORTED_VIDEO_GEN_MODELS.includes('omni-1.2'));

  const req = normalizeVideoGenerationRequest({
    prompt: 'A cat astronaut floating in space',
    model: 'omni-1.2',
    images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
    videos: [TINY_MP4_DATA_URL],
  });
  assert.equal(req.model, 'omni-1.2');
  assert.equal(req.images.length, 5);
  assert.equal(req.videos?.length, 1);
  assert.match(req.effectivePrompt, /attached reference image\(s\) and reference video/);

  assert.throws(
    () => normalizeVideoGenerationRequest({
      prompt: 'Too many videos',
      model: 'omni',
      videos: [TINY_MP4_DATA_URL, TINY_MP4_DATA_URL],
    }),
    (err: unknown) => (err as { code?: string }).code === 'VIDEO_COUNT_EXCEEDED',
  );

  assert.throws(
    () => normalizeVideoGenerationRequest(
      {
        prompt: 'Too many combined attachments',
        model: 'omni-1.2',
        images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
        videos: [TINY_MP4_DATA_URL],
      },
      { maxTotalAttachments: 2 },
    ),
    (err: unknown) => (err as { code?: string }).code === 'IMAGE_COUNT_EXCEEDED',
  );

  const wire = buildConsumerToolInitial({
    userText: 'Animate this scene',
    allowNativeTools: true,
    nativeToolMode: 'video_generation',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
    images: [
      { blobId: 'blob-img-1', mimeType: 'image/png', filename: 'frame.png' },
      { blobId: 'blob-vid-1', mimeType: 'video/mp4', filename: 'clip.mp4' },
    ],
  });
  assert.ok(Buffer.isBuffer(wire) && wire.length > 0);
});

void test('v1.23 #85: opt-in defaultReasoningEffort and maxRecoveryRetries helpers and normalization', () => {
  assert.equal(DEFAULT_THINKING_LEVEL, 2);
  assert.equal(resolveDefaultThinkingLevel('off'), 0);
  assert.equal(resolveDefaultThinkingLevel('none'), 0);
  assert.equal(resolveDefaultThinkingLevel('minimal'), 0);
  assert.equal(resolveDefaultThinkingLevel('low'), 1);
  assert.equal(resolveDefaultThinkingLevel('medium'), 4);
  assert.equal(resolveDefaultThinkingLevel('high'), 2);
  assert.equal(resolveDefaultThinkingLevel('xhigh'), 2);
  assert.equal(resolveDefaultThinkingLevel('invalid-effort'), 2);

  assert.equal(resolveDefaultThinkingLevelEnv({ GEMINI_DEFAULT_REASONING_EFFORT: 'low' }), 1);
  assert.equal(resolveDefaultThinkingLevelEnv({ GEMINI_DEFAULT_REASONING_EFFORT: 'low' }, 'medium'), 4);
  assert.equal(resolveDefaultThinkingLevelEnv({ GEMINI_DEFAULT_REASONING_EFFORT: 'low' }, 0), 0);

  const lowered = normalizeChatRequest(
    { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] },
    { defaultThinkingLevel: 1 },
  );
  assert.equal(lowered.thinking_level, 1);

  const explicitOverride = normalizeChatRequest(
    { model: 'gemini-neon', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] },
    { defaultThinkingLevel: 0 },
  );
  assert.equal(explicitOverride.thinking_level, 2);

  const youtubeDefault = normalizeChatRequest(
    { model: 'gemini-neon', native_youtube: true, messages: [{ role: 'user', content: 'summarize https://youtu.be/dQw4w9WgXcQ' }] },
    { defaultThinkingLevel: 1 },
  );
  assert.equal(youtubeDefault.thinking_level, DEFAULT_THINKING_LEVEL);

  assert.equal(resolveMaxRecoveryRetriesEnv({ GEMINI_MAX_RECOVERY_RETRIES: '0' }), 0);
  assert.equal(resolveMaxRecoveryRetriesEnv({ GEMINI_MAX_RECOVERY_RETRIES: '1' }), 1);
  assert.equal(resolveMaxRecoveryRetriesEnv({ GEMINI_MAX_RECOVERY_RETRIES: '2' }), 2);
  assert.equal(resolveMaxRecoveryRetriesEnv({ GEMINI_MAX_RECOVERY_RETRIES: '9' }), null);
  assert.equal(resolveMaxRecoveryRetriesEnv({ GEMINI_MAX_RECOVERY_RETRIES: '2' }, 0), 0);

  assert.equal(maxAutomaticRecoveryRetries('tool_protocol', null), 2);
  assert.equal(maxAutomaticRecoveryRetries('tool_protocol', 1), 1);
  assert.equal(maxAutomaticRecoveryRetries('tool_protocol', 0), 0);
  assert.equal(maxAutomaticRecoveryRetries('structured_output', 0), 0);
  assert.equal(maxAutomaticRecoveryRetries('soft_error', 0), 0);
  assert.equal(maxAutomaticRecoveryRetries('transport', 0), 1);
  assert.equal(maxAutomaticRecoveryRetries('quota', 2), 0);
});

void test('v1.23 #85: OpenCode plugin forwards defaultReasoningEffort and maxRecoveryRetries from provider options', async () => {
  const seenThinkingLevels: number[] = [];
  let turnAttempts = 0;

  const plugin = createGeminiAppOpenCodePlugin(
    asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      refreshNativeCredential: () => runAsync(() => ({ accessToken: 'tok-85', expiresInSeconds: 3600 })),
      fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (_token: string, opts: { thinkingLevel?: number }) => {
        seenThinkingLevels.push(opts.thinkingLevel ?? -1);
        turnAttempts++;
        return {
          cancel() {},
          events: asyncFromSync(
            (function* () {
              // Emit a soft error to verify maxRecoveryRetries=0 suppresses automatic recovery retry
              yield {
                type: 'frame' as const,
                bytes: makeFrame('I seem to be encountering an error. Can I try something else for you?', { thinking: 1 }),
              };
              yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
            })(),
          ),
        };
      },
    }),
  );

  const hooks = await plugin();
  const loaded = await hooks.auth.loader(
    () => runAsync(() => ({ type: 'oauth', refresh: 'ref', access: 'tok-85', expires: Date.now() + 3600_000 })),
    { options: { defaultReasoningEffort: 'low', maxRecoveryRetries: 0 } },
  );

  const fetchFn = must(loaded.fetch);
  const res = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
  assert.equal(res.status, 502);
  assert.deepEqual(seenThinkingLevels, [1]);
  assert.equal(turnAttempts, 1);
});

void test('v1.23 #86: OpenCode JSON and SSE error payloads expose native_tool_report_reason', async () => {
  const errObj = Object.assign(new Error('native tool blocked'), {
    code: 'UNSUPPORTED_NATIVE_TOOL_REPORT',
    status: 422,
    nativeToolReportReason: 'unexpected_tool',
  });
  const jsonRes = jsonErrorResponse(errObj);
  assert.equal(jsonRes.status, 422);
  const parsed = (await jsonRes.json()) as { error: { code: string; native_tool_report_reason?: string } };
  assert.equal(parsed.error.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(parsed.error.native_tool_report_reason, 'unexpected_tool');

  // Verify SSE error payload carries native_tool_report_reason (field 8 -> field 2 -> field 1 = 'workspace')
  const foreignStatus = lengthDelimited(2, lengthDelimited(1, Buffer.from('workspace', 'utf8')));
  const badToolFrame = lengthDelimited(
    1003,
    lengthDelimited(
      1,
      Buffer.concat([
        lengthDelimited(8, foreignStatus),
        lengthDelimited(30, Buffer.from('Used 4 Neon High model')),
        varintField(41, 3),
        varintField(42, 2),
      ]),
    ),
  );

  const plugin = createGeminiAppOpenCodePlugin(
    asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      refreshNativeCredential: () => runAsync(() => ({ accessToken: 'tok-86', expiresInSeconds: 3600 })),
      fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => ({
        cancel() {},
        events: asyncFromSync(
          (function* () {
            yield { type: 'frame' as const, bytes: badToolFrame };
            yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
          })(),
        ),
      }),
    }),
  );

  const hooks = await plugin();
  const loaded = await hooks.auth.loader(
    () => runAsync(() => ({ type: 'oauth', refresh: 'ref', access: 'tok-86', expires: Date.now() + 3600_000 })),
  );

  const fetchFn = must(loaded.fetch);
  const sseRes = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      messages: [{ role: 'user', content: 'draw something' }],
    }),
  });
  const sseBody = await sseRes.text();
  if (sseRes.status === 422) {
    const bodyJson = JSON.parse(sseBody) as { error: { code: string; native_tool_report_reason?: string } };
    assert.equal(bodyJson.error.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
    assert.ok(
      bodyJson.error.native_tool_report_reason === 'unexpected_tool'
      || bodyJson.error.native_tool_report_reason === 'unverified_report',
    );
  } else {
    assert.match(sseBody, /UNSUPPORTED_NATIVE_TOOL_REPORT/);
    assert.match(sseBody, /"native_tool_report_reason":"(?:unexpected_tool|unverified_report)"/);
  }
});

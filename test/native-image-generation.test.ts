import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import {
  buildRequestMetadata,
  buildClientGenerate,
  decodeGeneratedImagesDetailed,
  decodeGeneratedImagesFromClientGenerateResponse,
} from '../native-wire/robin-current.ts';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.ts';
import {
  normalizeImageGenerationRequest,
  validateGeneratedImageUrl,
  downloadGeneratedImage,
  runNativeImageGeneration,
  classifyNativeTurnEnd,
} from '../src/gateway/native-image-generation.ts';
import { createImageBlobCache } from '../src/gateway/image-upload.ts';
import { createMediaDiagnostics } from '../src/gateway/native-media-turn.ts';
import { createMcpDispatcher } from '../src/gateway/mcp-core.ts';
import { createGateway } from '../src/gateway/app.ts';
import { StateStore } from '../src/gateway/state.ts';
import { createMcpToolHandlers } from '../extensions/mcp/tools.ts';
import { TINY_PNG, TINY_PNG_DATA_URL, SAMPLE_GG_DL_URL, decodePackedVarints, buildImageGenResponseFrame, makeFakeTurn, buildImageGenFrameVariant, makeControllableTurn } from './native-image-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";

// Input: unknown thrown value. Output: fault fields asserted by validators.
const faultInfo = (e: unknown) => e as { code?: string; status?: number; generationCommitted?: boolean };
test('wire codec encodes pinned [1, 374, 579] capabilities, generate_message_tree in full initial envelope, and decodes MessageTree GeneratedImage', () => {
  const meta = buildRequestMetadata({
    clientType: 21,
    languageCode: 'en',
    imageGenerationCapabilities: true,
  });
  const capWrap = parse(meta).find((f) => f.number === 6 && f.wire === 2);
  assert.ok(capWrap);
  const capPacked = parse(capWrap.payload).find((f) => f.number === 2 && f.wire === 2);
  assert.ok(capPacked);
  // Pin independently against verified wire capability enum numbers (never compare against exported constant).
  assert.deepEqual(decodePackedVarints(capPacked.payload), [1, 374, 579]);

  const cg = buildClientGenerate({
    userText: 'Generate a red apple',
    disableNativeTools: false,
    temporaryChat: true,
    generateMessageTree: true,
  });
  const rendererPrefs = parse(cg).find((f) => f.number === 8 && f.wire === 2);
  assert.ok(rendererPrefs);
  const genTree = parse(rendererPrefs.payload).find((f) => f.number === 1 && f.wire === 0);
  assert.equal(genTree?.payload?.[0], 1);

  // Parse the FULL buildConsumerToolInitial wire envelope to verify capabilities and renderer_preferences reach the final request.
  const initial = buildConsumerToolInitial({
    userText: 'Edit this apple',
    images: [{ blobId: 'blob_1', mimeType: 'image/png' }],
    modeCategory: 1,
    thinkingLevel: 0,
    temporaryChat: true,
    allowNativeTools: true,
    nativeToolMode: 'image_generation',
  });
  const ext1000 = parse(initial).find((f) => f.number === 1000 && f.wire === 2);
  assert.ok(ext1000);
  const initFields = parse(ext1000.payload);
  const topMeta = initFields.find((f) => f.number === 1 && f.wire === 2);
  const topCaps = parse(parse(topMeta!.payload).find((f) => f.number === 6)!.payload).find((f) => f.number === 2)!;
  assert.deepEqual(decodePackedVarints(topCaps.payload), [1, 374, 579]);
  const ext1001 = initFields.find((f) => f.number === 1001 && f.wire === 2);
  const innerCg = parse(ext1001!.payload).find((f) => f.number === 1 && f.wire === 2);
  const innerCgFields = parse(innerCg!.payload);
  const innerRendererPrefs = innerCgFields.find((f) => f.number === 8 && f.wire === 2);
  assert.equal(parse(innerRendererPrefs!.payload).find((f) => f.number === 1)?.payload?.[0], 1);

  assert.throws(
    () =>
      buildConsumerToolInitial({
        userText: 'Bad media',
        images: [{ blobId: 'blob_2', mimeType: 'audio/mpeg' }],
        modeCategory: 1,
        thinkingLevel: 0,
        temporaryChat: true,
        allowNativeTools: true,
        nativeToolMode: 'image_generation',
      }),
    (err) => faultInfo(err).code === 'NATIVE_IMAGE_GENERATION_MEDIA_UNSUPPORTED',
  );

  // Decode generated image from synthetic response
  const frame = buildImageGenResponseFrame();
  const inner = parse(parse(frame)[0]!.payload)[0]!.payload;
  const decoded = decodeGeneratedImagesFromClientGenerateResponse(inner);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0]!.url, SAMPLE_GG_DL_URL);
  assert.equal(decoded[0]!.mimeType, 'image/png');
  assert.equal(decoded[0]!.imageId, 'im_synthetic_1234');
  assert.equal(decoded[0]!.generator, 'imagen_default.ultra');
  assert.equal(decoded[0]!.width, 2048);
  assert.equal(decoded[0]!.height, 2048);
});

test('normalizeImageGenerationRequest, classifyNativeTurnEnd, and validateGeneratedImageUrl enforce strict contracts', () => {
  const req1 = normalizeImageGenerationRequest({
    prompt: 'A cute dragon icon',
    size: '1792x1024',
  });
  assert.equal(req1.model, 'nano-banana');
  assert.equal(req1.aspectRatio, '16:9');
  assert.equal(req1.responseFormat, 'b64_json');
  assert.match(req1.effectivePrompt, /Aspect ratio: 16:9/);

  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'x'.repeat(200) }, { maxPromptBytes: 100 }),
    (err) => faultInfo(err).code === 'PROMPT_TOO_LARGE' && faultInfo(err).status === 413,
  );
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', response_format: 'url' }),
    (err) => faultInfo(err).code === 'UNSUPPORTED_RESPONSE_FORMAT' && faultInfo(err).status === 400,
  );
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', n: 2 }),
    (err) => faultInfo(err).code === 'UNSUPPORTED_IMAGE_COUNT' && faultInfo(err).status === 400,
  );
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', size: '1024x1024', aspect_ratio: '16:9' }),
    (err) => faultInfo(err).code === 'CONFLICTING_ASPECT_RATIO' && faultInfo(err).status === 400,
  );
  assert.throws(
    () =>
      normalizeImageGenerationRequest({
        prompt: 'hi',
        images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
      }),
    (err) => faultInfo(err).code === 'IMAGE_COUNT_EXCEEDED' && faultInfo(err).status === 413,
  );

  // Terminal status classification (P1-2)
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 0 }), null);
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 16 })?.code, 'NATIVE_PERMISSION_OR_AUTH');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 7 })?.code, 'NATIVE_PERMISSION_OR_AUTH');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 401, grpcStatus: null })?.code, 'NATIVE_PERMISSION_OR_AUTH');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 8 })?.code, 'NATIVE_QUOTA_EXHAUSTED');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 429, grpcStatus: null })?.status, 429);
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 4 })?.code, 'NATIVE_TURN_TIMEOUT');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 1 })?.code, 'REQUEST_CANCELLED');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 14 })?.code, 'NATIVE_UPSTREAM_UNAVAILABLE');

  // URL allowlist
  assert.equal(validateGeneratedImageUrl(SAMPLE_GG_DL_URL), `${SAMPLE_GG_DL_URL}=s0`);
  assert.equal(validateGeneratedImageUrl(`${SAMPLE_GG_DL_URL}=s0`), `${SAMPLE_GG_DL_URL}=s0`);
  for (const bad of [
    'http://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
    'https://evil.example.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
    'https://lh3.googleusercontent.com/other/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
    'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc?foo=1',
    'https://lh3.googleusercontent.com:8443/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
  ]) {
    assert.throws(
      () => validateGeneratedImageUrl(bad),
      (err) => faultInfo(err).code === 'UNSAFE_GENERATED_IMAGE_URL' && faultInfo(err).status === 502,
      `expected rejection for ${bad}`,
    );
  }
});

test('downloadGeneratedImage validates Bearer, redirects, HTTP 200 HTML/spoofed MIME, oversized responses, and cancels unconsumed body', async () => {
  let seenInit: { redirect?: string; headers?: { authorization?: string } } | null = null;
  let seenUrl: string | null = null;
  const ok = await downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
    fetchImpl: async (url, init) => {
      seenUrl = String(url);
      seenInit = asParam<{ redirect?: string; headers?: { authorization?: string } }>(init);
      return new Response(TINY_PNG, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(TINY_PNG.length) },
      });
    },
  });
  assert.equal(seenUrl, `${SAMPLE_GG_DL_URL}=s0`);
  assert.equal(seenInit!.redirect, 'error');
  assert.equal(seenInit!.headers!.authorization, 'Bearer tok-secret-123');
  assert.equal(ok!.mimeType, 'image/png');
  assert.equal(ok!.width, 1);
  assert.equal(ok!.height, 1);

  // Simulated redirect failure (Fetch throws TypeError on redirect:'error')
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () => {
          throw new TypeError('Unexpected redirect');
        },
      }),
    (err) => faultInfo(err).code === 'GENERATED_IMAGE_DOWNLOAD_FAILED' && faultInfo(err).generationCommitted === true,
  );

  // HTTP 200 HTML rejected + unconsumed body cancelled
  let htmlCancelled = false;
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () => (asParam<Response>({
          status: 200,
          headers: new Headers({ 'content-type': 'text/html' }),
          bodyUsed: false,
          body: {
            getReader() {
              throw new Error('should not read unsupported MIME');
            },
            async cancel() {
              htmlCancelled = true;
            },
          },
        })),
      }),
    (err) => faultInfo(err).code === 'UNSUPPORTED_IMAGE_FORMAT' && faultInfo(err).status === 502,
  );
  assert.equal(htmlCancelled, true);

  // HTTP 200 image/png with bogus magic bytes (spoofed MIME) rejected
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () =>
          new Response(Buffer.from('<html>not a png</html>'), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
      }),
    (err) => faultInfo(err).code === 'UNSUPPORTED_IMAGE_FORMAT' && faultInfo(err).status === 502,
  );

  // Declared oversized response rejected + body cancelled
  let oversizedCancelled = false;
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        maxBytes: 16,
        fetchImpl: async () => (asParam<Response>({
          status: 200,
          headers: new Headers({ 'content-type': 'image/png', 'content-length': '999999' }),
          bodyUsed: false,
          body: {
            getReader() {
              throw new Error('should not read oversized body');
            },
            async cancel() {
              oversizedCancelled = true;
            },
          },
        })),
      }),
    (err) => faultInfo(err).code === 'GENERATED_IMAGE_TOO_LARGE',
  );
  assert.equal(oversizedCancelled, true);

  // Download 403 maps to GENERATED_IMAGE_DOWNLOAD_AUTH (generationCommitted) + cancels body
  let authCancelled = false;
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () => (asParam<Response>({
          status: 403,
          headers: new Headers({ 'content-type': 'text/html' }),
          bodyUsed: false,
          body: {
            getReader() {
              throw new Error('should not read 403');
            },
            async cancel() {
              authCancelled = true;
            },
          },
        })),
      }),
    (err) => faultInfo(err).code === 'GENERATED_IMAGE_DOWNLOAD_AUTH' && faultInfo(err).generationCommitted === true,
  );
  assert.equal(authCancelled, true);
});


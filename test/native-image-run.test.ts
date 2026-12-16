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
  runNativeImageGeneration as runNativeImageGenerationSource,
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

// Fixture turn shapes + run result asserted below.
// Wrapper: source options use runtime callbacks whose inferred types omit fixture turn shapes; cast once at this boundary.
type TurnOpts = {
  temporaryChat?: boolean; nativeToolMode?: string; onHeaders?: () => void;
  images?: Array<{ blobId?: string; mimeType?: string; [key: string]: unknown }>;
  [key: string]: unknown;
};
interface RunResult { images: Array<{ width: number; height: number; [key: string]: unknown }>; [key: string]: unknown }
function runNativeImageGeneration(token: string, normalized: unknown, options: Record<string, unknown>): Promise<RunResult> {
  return asParam<Promise<RunResult>>(runNativeImageGenerationSource(asParam<Parameters<typeof runNativeImageGenerationSource>[0]>(token),
    asParam<Parameters<typeof runNativeImageGenerationSource>[1]>(normalized),
    asParam<Parameters<typeof runNativeImageGenerationSource>[2]>(options)));
}
// Input: unknown thrown value. Output: fault fields asserted by validators.
const faultInfo = (e: unknown) => e as { code?: string; status?: number; generationCommitted?: boolean; publicMessage?: string };
test('runNativeImageGeneration separates generation vs download retry, classifies terminal gRPC statuses, and detects malformed image blocks', async () => {
  const seenTurns: Array<{ token: string; opts: TurnOpts }> = [];
  const seenUploads: Array<{ token: string; count: number; mime: string }> = [];
  const normalized = normalizeImageGenerationRequest({
    prompt: 'Make it green',
    aspect_ratio: '16:9',
    images: [TINY_PNG_DATA_URL],
  });

  // 1. Download 401 -> refreshes SAME account and retries download ONLY (1 generation, 2 downloads)
  let downloadCalls = 0;
  let refreshCalls = 0;
  const result = await runNativeImageGeneration('tok-img-1', normalized, {
    uploadImages: async (token: string, imgs: Array<{ mimeType: string }>) => {
      seenUploads.push({ token, count: imgs.length, mime: imgs[0]!.mimeType });
      return [{ blobId: 'blob_ref_1', mimeType: imgs[0]!.mimeType }];
    },
    openTurn: (token: string, opts: TurnOpts) => {
      seenTurns.push({ token, opts });
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    refreshAccessToken: async () => {
      refreshCalls++;
      return 'tok-img-refreshed';
    },
    downloadImage: async (_url: string, token: string) => {
      downloadCalls++;
      if (token === 'tok-img-1') {
        throw Object.assign(new Error('GENERATED_IMAGE_DOWNLOAD_AUTH'), { code: 'GENERATED_IMAGE_DOWNLOAD_AUTH', status: 502, generationCommitted: true });
      }
      return { data: TINY_PNG, mimeType: 'image/png', width: 2720, height: 1530 };
    },
  });
  assert.equal(seenUploads.length, 1);
  assert.equal(seenTurns.length, 1);
  assert.equal(refreshCalls, 1);
  assert.equal(downloadCalls, 2);
  assert.equal(seenTurns[0]!.opts.temporaryChat, true);
  assert.equal(seenTurns[0]!.opts.nativeToolMode, 'image_generation');
  assert.equal(result.images[0]!.width, 2720);

  // 2. Persistent download 403 -> fails with GENERATED_IMAGE_DOWNLOAD_FAILED (502), never replays generation
  let genCountPersistent = 0;
  let dlCountPersistent = 0;
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => {
          genCountPersistent++;
          return makeFakeTurn([buildImageGenResponseFrame()]);
        },
        refreshAccessToken: async () => 'tok-b',
        downloadImage: async () => {
          dlCountPersistent++;
          throw Object.assign(new Error('GENERATED_IMAGE_DOWNLOAD_AUTH'), { code: 'GENERATED_IMAGE_DOWNLOAD_AUTH', status: 502, generationCommitted: true });
        },
      }),
    (err) => faultInfo(err).code === 'GENERATED_IMAGE_DOWNLOAD_FAILED' && faultInfo(err).generationCommitted === true,
  );
  assert.equal(genCountPersistent, 1);
  assert.equal(dlCountPersistent, 2);

  // 3. Non-zero gRPC terminal endEvent preserves auth/quota/timeout semantics (P1-2)
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 16 }),
      }),
    (err) => faultInfo(err).code === 'NATIVE_PERMISSION_OR_AUTH' && faultInfo(err).status === 403,
  );
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 8 }),
      }),
    (err) => faultInfo(err).code === 'NATIVE_QUOTA_EXHAUSTED' && faultInfo(err).status === 429,
  );
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 4 }),
      }),
    (err) => faultInfo(err).code === 'NATIVE_TURN_TIMEOUT' && faultInfo(err).status === 504,
  );

  // 4. Malformed image block -> 502 NATIVE_IMAGE_RESPONSE_INVALID (P2-5, NOT 422 refusal)
  const truncatedBlock = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([
      m(1, Buffer.from('rc_bad')),
      m(2, m(1, Buffer.from('Some text'))),
      m(5, m(1, m(21, Buffer.from([0x0a, 0xff, 0xff])))), // truncated varint length inside ImageGenerationBlock
    ])),
    v(9, 1),
  ])));
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([truncatedBlock]),
      }),
    (err) => faultInfo(err).code === 'NATIVE_IMAGE_RESPONSE_INVALID' && faultInfo(err).status === 502,
  );

  // 5. Text-only refusal (no malformed frame) -> 422 IMAGE_GENERATION_NO_IMAGE
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-img-1', normalizeImageGenerationRequest({ prompt: 'blocked prompt' }), {
        openTurn: () =>
          makeFakeTurn([
            buildImageGenResponseFrame({
              includeImage: false,
              text: 'I cannot generate that image due to safety guidelines.',
            }),
          ]),
      }),
    (err) => faultInfo(err).code === 'IMAGE_GENERATION_NO_IMAGE' && faultInfo(err).status === 422,
  );
});


test('Post-image stream failure marks generationCommitted, blocks Gateway failover replay, and sets X-Should-Retry: false', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-imggen-commit-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-commit-password',
  });
  const createdKey = store.createKey('test');
  const rawKey = createdKey.key ?? createdKey;

  const accounts = {
    list: () => [
      { id: 'acc_a', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
      { id: 'acc_b', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
    ],
    get: (id: string) => ({ id, enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }),
    getValidAccessToken: async (id: string) => `tok-${id}`,
    recordProviderSuccess: () => {},
    close: () => {},
  };

  let openTurnCount = 0;
  const gw = createGateway(asParam<Parameters<typeof createGateway>[0]>({
    store,
    accounts,
    allowFailover: true,
    openTurn: () => {
      openTurnCount += 1;
      return {
        events: (async function* () {
          yield { type: 'frame', bytes: buildImageGenResponseFrame() };
          throw Object.assign(new Error('Late stream reset'), {
            code: 'NATIVE_STREAM_FAILED',
            status: 502,
          });
        })(),
        cancel() {},
      };
    },
    downloadGeneratedImage: async () => ({
      data: TINY_PNG,
      mimeType: 'image/png',
      width: 1024,
      height: 1024,
    }),
  }));
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  const res = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A crystal dragon' }),
  });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-should-retry'), 'false');
  assert.equal(openTurnCount, 1);
});

test('Image media turn completion: post_complete grace, post_asset idle with duplicate frames, placeholder wait, refusal grace, and late error preservation', async () => {
  const req = normalizeImageGenerationRequest({ prompt: 'A chibi dragon' });

  // 1. Image + completed=true, stream never sends END -> completes via complete_grace and downloads
  {
    const ctrl = makeControllableTurn();
    const diag = createMediaDiagnostics();
    let downloads = 0;
    const promise = runNativeImageGeneration('tok-ok', req, {
      postCompleteGraceMs: 30,
      postAssetIdleMs: 500,
      timeoutMs: 5000,
      diagnostics: diag,
      openTurn: (_tok: string, opts: TurnOpts) => {
        opts.onHeaders?.();
        setTimeout(() => ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ completed: true }) }), 5);
        return ctrl.turn;
      },
      downloadImage: async () => {
        downloads++;
        return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
      },
    });
    const out = await promise;
    assert.equal(out.images.length, 1);
    assert.equal(downloads, 1);
    assert.equal(ctrl.cancelled, true);
    const snap = diag.snapshot();
    assert.equal(snap.exitReason, 'complete_grace');
    assert.equal(snap.wireEnded, false);
    assert.equal(snap.modelCompleted, true);
    assert.equal(snap.generationCommitted, true);
  }

  // 2. Asset without completed=true + repeated duplicate frames -> duplicate frames do NOT extend postAssetIdleMs
  {
    const ctrl = makeControllableTurn();
    const diag = createMediaDiagnostics();
    const dupFrame = buildImageGenFrameVariant({ completed: false });
    let timer: ReturnType<typeof setInterval> | null = null;
    const out = await runNativeImageGeneration('tok-ok', req, {
      postCompleteGraceMs: 20,
      postAssetIdleMs: 60,
      timeoutMs: 5000,
      diagnostics: diag,
      openTurn: (_tok: string, opts: TurnOpts) => {
        opts.onHeaders?.();
        ctrl.push({ type: 'frame', bytes: dupFrame });
        timer = setInterval(() => ctrl.push({ type: 'frame', bytes: dupFrame }), 15);
        timer.unref?.();
        return ctrl.turn;
      },
      downloadImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
    });
    if (timer) clearInterval(timer);
    assert.equal(out.images.length, 1);
    assert.equal(diag.snapshot().exitReason, 'asset_idle');
    assert.equal(diag.snapshot().wireEnded, false);
  }

  // 3. Progress text (completed=false) -> completed placeholder -> delayed real image -> does NOT prematurely fail as no-image (P1-01)
  {
    const ctrl = makeControllableTurn();
    const out = await runNativeImageGeneration('tok-ok', req, {
      postCompleteGraceMs: 30,
      postAssetIdleMs: 500,
      timeoutMs: 5000,
      openTurn: () => {
        ctrl.push({
          type: 'frame',
          bytes: buildImageGenFrameVariant({
            includeImage: false,
            completed: false,
            text: 'Generating your chibi dragon now...',
          }),
        });
        setTimeout(() => {
          ctrl.push({
            type: 'frame',
            bytes: buildImageGenFrameVariant({
              includeImage: false,
              completed: true,
              text: '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n',
            }),
          });
        }, 5);
        setTimeout(() => {
          ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ includeImage: true, completed: true }) });
        }, 70);
        return ctrl.turn;
      },
      downloadImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
    });
    assert.equal(out.images.length, 1);
  }

  // 4. Clean refusal text + completed=true, stream never closes -> exits via complete_grace with IMAGE_GENERATION_NO_IMAGE
  {
    const ctrl = makeControllableTurn();
    await assert.rejects(
      () =>
        runNativeImageGeneration('tok-ok', req, {
          postCompleteGraceMs: 30,
          postAssetIdleMs: 500,
          timeoutMs: 5000,
          openTurn: () => {
            ctrl.push({
              type: 'frame',
              bytes: buildImageGenFrameVariant({
                includeImage: false,
                completed: true,
                text: 'I cannot generate that image due to policy.',
              }),
            });
            return ctrl.turn;
          },
        }),
      (err) => faultInfo(err).code === 'IMAGE_GENERATION_NO_IMAGE' && faultInfo(err).status === 422 && /cannot generate/i.test(faultInfo(err).publicMessage!),
    );
  }

  // 5. Asset followed by late gRPC 8 BEFORE grace expires -> preserves NATIVE_QUOTA_EXHAUSTED + generationCommitted=true
  {
    const ctrl = makeControllableTurn();
    await assert.rejects(
      () =>
        runNativeImageGeneration('tok-ok', req, {
          postCompleteGraceMs: 200,
          postAssetIdleMs: 500,
          timeoutMs: 5000,
          openTurn: () => {
            ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ completed: true }) });
            setTimeout(() => {
              ctrl.push({ type: 'end', httpStatus: 200, grpcStatus: 8 });
              ctrl.end();
            }, 20);
            return ctrl.turn;
          },
        }),
      (err) => faultInfo(err).code === 'NATIVE_QUOTA_EXHAUSTED' && faultInfo(err).generationCommitted === true,
    );
  }

  // 6. Field-2-only and imageId-only frames set hasGeneratedImageEvidence=true without inventing downloadable URL
  {
    const f2 = buildImageGenFrameVariant({ includeImage: false, field2OnlyUrl: SAMPLE_GG_DL_URL });
    const inner2 = parse(parse(f2)[0]!.payload)[0]!.payload;
    const dec2 = decodeGeneratedImagesDetailed(parse(inner2));
    assert.equal(dec2.images.length, 0);
    assert.equal(dec2.hasGeneratedImageEvidence, true);

    const fId = buildImageGenFrameVariant({ includeImage: false, imageIdOnly: 'im_only_1' });
    const innerId = parse(parse(fId)[0]!.payload)[0]!.payload;
    const decId = decodeGeneratedImagesDetailed(parse(innerId));
    assert.equal(decId.images.length, 0);
    assert.equal(decId.hasGeneratedImageEvidence, true);
  }
});

test('I2I shared upload recovery: intra-batch dedup, blobCache reuse, and bounded RESET retry with concurrency=1', async () => {
  const TINY_PNG_B = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const PNG_B_DATA_URL = `data:image/png;base64,${TINY_PNG_B.toString('base64')}`;
  const req = normalizeImageGenerationRequest({
    prompt: 'Turnaround sheet',
    images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, PNG_B_DATA_URL],
  });
  const blobCache = createImageBlobCache();
  const uploadCalls: Array<{ count: number; concurrency: number | undefined }> = [];
  let attempt = 0;

  const out1 = await runNativeImageGeneration('tok-shared', req, {
    accountId: 'acc_1',
    blobCache,
    uploadImages: async (_tok: string, batch: unknown[], opts: { concurrency?: number; onUploaded?: (index: number, info: { blobId: string; mimeType: string }) => void }) => {
      attempt++;
      uploadCalls.push({ count: batch.length, concurrency: opts.concurrency });
      if (attempt === 1) {
        // First image succeeds via onUploaded before session RESET; second must be retried alone at concurrency=1
        opts.onUploaded?.(0, { blobId: 'blob_a', mimeType: 'image/png' });
        throw Object.assign(new Error('reset'), { code: 'NATIVE_IMAGE_UPLOAD_RESET', status: 502 });
      }
      return batch.map((_, idx) => ({ blobId: `blob_retry_${idx}`, mimeType: 'image/png' }));
    },
    openTurn: (_tok: string, opts: TurnOpts) => {
      assert.equal(opts.images!.length, 3);
      assert.equal(opts.images![0]!.blobId, 'blob_a');
      assert.equal(opts.images![1]!.blobId, 'blob_a');
      assert.equal(opts.images![2]!.blobId, 'blob_retry_0');
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  assert.equal(out1.images.length, 1);
  // Batch dedup reduced 3 images (2 identical + 1 distinct) to 2 on attempt 1, then 1 remaining on attempt 2 at concurrency=1
  assert.deepEqual(uploadCalls, [
    { count: 2, concurrency: undefined },
    { count: 1, concurrency: 1 },
  ]);

  // Second call on same account + token hits blobCache -> ZERO upload calls
  const out2 = await runNativeImageGeneration('tok-shared', req, {
    accountId: 'acc_1',
    blobCache,
    uploadImages: async () => {
      throw new Error('should have hit blobCache');
    },
    openTurn: (_tok: string, opts: TurnOpts) => {
      assert.equal(opts.images!.length, 3);
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  assert.equal(out2.images.length, 1);

  // Third call hits stale cached blob and upstream rejects pre-frame with NATIVE_PRECONDITION_REQUIRED -> evicts cache without replaying (P2-03)
  assert.ok(blobCache.size > 0);
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-shared', req, {
        accountId: 'acc_1',
        blobCache,
        uploadImages: async () => {
          throw new Error('should not re-upload inside same turn');
        },
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 9 }),
      }),
    (err) => faultInfo(err).code === 'NATIVE_PRECONDITION_REQUIRED',
  );
  assert.equal(blobCache.size, 0);
});


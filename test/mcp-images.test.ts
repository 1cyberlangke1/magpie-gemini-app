import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';




import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';


import { createMcpToolHandlers } from '../extensions/mcp/tools.ts';



import { makeTinyPng } from './mcp-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";
import { asyncFromSync, must, runAsync, textValue } from './strict-helpers.ts';

// MCP handler shapes asserted below.
interface McpToolResult { content: Array<{ type: string; text: string; [key: string]: unknown }>; isError?: boolean; _meta?: Record<string, unknown>; [key: string]: unknown }
interface McpHandlersLike {
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
  createImageCache: () => { size: number; [key: string]: unknown };
  loadLocalOrInlineImagePartsAsync: (images: unknown[], options?: Record<string, unknown>) => Promise<Array<{ image_url: { url: string } }>>;
  runAskGemini: (input: Record<string, unknown>) => Promise<{ content: string; [key: string]: unknown }>;
}

void test('MCP async local image preload preserves symlink/regular-file guards, error precedence, and same-process cache handoff', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-async-img-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const pngPath = path.join(dir, 'pixel.png');
  fs.writeFileSync(pngPath, makeTinyPng());
  const symPath = path.join(dir, 'link.png');
  let hasSymlink = false;
  try {
    fs.symlinkSync(pngPath, symPath);
    hasSymlink = true;
  } catch (err) {
    if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') {
      t.diagnostic('Skipping symlink assertion on Windows without Developer Mode / symlink privilege (EPERM)');
    } else {
      throw err;
    }
  }
  const subDir = path.join(dir, 'subdir');
  fs.mkdirSync(subDir);

  let uploadedCount = 0;
  const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {
      getValidCredential: () => runAsync(() => ({ access: 'tok-async-img', accountEpoch: 1 })),
    },
    env: {},
    uploadImages: (_tok: string, imgs: Array<{ mimeType: string }>) => runAsync(() => {
      uploadedCount += imgs.length;
      return imgs.map((img, idx) => ({ blobId: `blob_async_${textValue(idx)}`, mimeType: img.mimeType }));
    }),
    openTurn: (_tok: string, opts: { images?: Array<{ blobId?: string }> }) => ({
      cancel() {},
      events: (function() { return asyncFromSync((function* () {
        assert.equal(must(opts.images).length, 1);
        assert.equal(must(must(opts.images)[0]).blobId, 'blob_async_0');
        yield {
          type: 'frame',
          bytes: m(1003, m(1, Buffer.concat([
            m(1, Buffer.concat([m(1, Buffer.from('resp_async_img')), m(2, m(1, Buffer.from('Async image ok')))])),
            m(30, Buffer.from('Used 4 Neon High model')),
            v(9, 1), v(41, 3), v(42, 2),
          ]))),
        };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()); })(),
    }),
  })));

  // 1. Valid local file loads asynchronously and populates private validated imageCache.
  const cache = handlers.createImageCache();
  const parts = await handlers.loadLocalOrInlineImagePartsAsync([{ path: pngPath }], { imageCache: cache });
  assert.equal(parts.length, 1);
  assert.equal(cache.size, 1);
  assert.match(must(parts[0]).image_url.url, /^data:image\/png;base64,/);

  // 2. Symlink and directory are rejected asynchronously.
  if (hasSymlink) {
    await assert.rejects(() => handlers.loadLocalOrInlineImagePartsAsync([{ path: symPath }]), { code: 'INVALID_IMAGE_PATH' });
  }
  await assert.rejects(() => handlers.loadLocalOrInlineImagePartsAsync([{ path: subDir }]), { code: 'INVALID_IMAGE_PATH' });

  // 3. Invalid model rejects with UNSUPPORTED_MODEL BEFORE touching a missing image path on disk.
  await assert.rejects(
    () => handlers.runAskGemini({ prompt: 'hi', model: 'nonexistent-model', images: [{ path: path.join(dir, 'does-not-exist.png') }] }),
    { code: 'UNSUPPORTED_MODEL' },
  );

  // 4. Direct runAskGemini succeeds end-to-end with async preloaded image.
  const res = await handlers.runAskGemini({ prompt: 'describe', images: [{ path: pngPath }] });
  assert.equal(res.content, 'Async image ok');
  assert.equal(uploadedCount, 1);
});

void test('MCP/CLI surfaces sanitized nativeEvidence.upstreamMessage on NATIVE_PRECONDITION_REQUIRED with settings-page guidance', async () => {
  const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {
      getValidCredential: () => runAsync(() => ({ access: 'tok-mcp-precond', accountEpoch: 1 })),
    },
    loginCommand: 'npx gemini-app-cli login',
    env: {},
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({
        httpStatus: 200,
        grpcStatus: 9,
        grpcMessage: 'BardStatusException: TOS_NOT_ACCEPTED for bob@example.com\nBearer ya29.secret456',
      }),
      events: (function() { return asyncFromSync((function* () {
        yield { type: 'end', httpStatus: 200, grpcStatus: 9 };
      })()); })(),
    }),
  })));

  const out = await handlers.callTool('ask_gemini', { prompt: 'Reply only with OK.', model: 'gemini-hydrogen' });
  assert.equal(out.isError, true);
  const msg = must(out.content[0]).text;
  assert.match(msg, /NATIVE_PRECONDITION_REQUIRED/);
  assert.match(msg, /upstream: BardStatusException: TOS_NOT_ACCEPTED for \[email redacted\] \[credential redacted\]/);
  assert.match(msg, /enable "Accept terms after sign-in" in the Gemini App settings page/);
  assert.match(msg, /npx gemini-app-cli login/);
  assert.doesNotMatch(msg, /bob@example\.com|ya29\.secret456/);
});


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

// HTTP/MCP payload shapes asserted below.
interface McpContent { type: string; text: string; data?: string }
interface McpToolResult {
  content: McpContent[]; isError?: boolean;
  _meta?: { path?: string; generationCommitted?: boolean; retryable?: boolean; [key: string]: unknown };
  [key: string]: unknown;
}
interface TurnOpts { modeCategory?: number; thinkingLevel?: number; temporaryChat?: boolean; onHeaders?: () => void; [key: string]: unknown }
interface ImageBody { model?: string; data: Array<{ b64_json?: string }>; [key: string]: unknown }
interface ErrorBody { error: { code?: string; message?: string } }
interface McpHttpBody { result: McpToolResult; [key: string]: unknown }
test('MCP dispatcher requires explicit UI capability (Antigravity clientInfo.name alone does NOT unlock app-only tools)', async () => {
  const dispatcher = createMcpDispatcher(asParam<Parameters<typeof createMcpDispatcher>[0]>({
    toolHandlers: {
      tools: [
        { name: 'gemini_account', inputSchema: { type: 'object', properties: {} } },
        {
          name: 'gemini_account_ui_action',
          inputSchema: { type: 'object', properties: {} },
          _meta: { ui: { visibility: ['app'] } },
        },
      ],
      callTool: async (name: string) => ({ content: [{ type: 'text', text: `ran ${name}` }] }),
    },
  }));

  // Antigravity client name WITHOUT UI extension -> app-only tool hidden & blocked
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'antigravity-cli', version: '1.0' }, capabilities: {} },
  });
  const listNoCap = asParam<{ result: { tools: Array<{ name: string }> } }>(await dispatcher.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
  assert.deepEqual(listNoCap.result.tools.map((t) => t.name), ['gemini_account']);
  const callNoCap = asParam<{ result: { isError?: boolean } }>(await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: {} },
  }));
  assert.equal(callNoCap.result.isError, true);

  // Explicit com.google.antigravity/ui capability -> app-only tool visible & callable
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'com.google.antigravity/ui': {} } },
    },
  });
  const listWithCap = asParam<{ result: { tools: Array<{ name: string }> } }>(await dispatcher.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }));
  assert.deepEqual(listWithCap.result.tools.map((t) => t.name), ['gemini_account', 'gemini_account_ui_action']);
});

test('Gateway POST /v1/images/generations and POST /mcp enforce prompt limit, output_path block, and inline size limit', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-imggen-gw-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-imggen-password',
  });
  store.updateSettings({ maxPromptBytes: 256 });
  const createdKey = store.createKey('test');
  const rawKey = createdKey.key ?? createdKey;

  const accounts = {
    list: () => [
      {
        id: 'acc_pro',
        enabled: true,
        status: 'ready',
        subscription: { tier: 'pro', rpc: 'GetUserStatus' },
      },
    ],
    get: () => ({ id: 'acc_pro', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }),
    getValidAccessToken: async () => 'tok-gw-pro',
    recordProviderSuccess: () => {},
    close: () => {},
  };

  let capturedTurnOpts: TurnOpts | null = null;
  let openTurnCount = 0;
  let nextDownloadBytes: Buffer = TINY_PNG;
  const gw = createGateway(asParam<Parameters<typeof createGateway>[0]>({
    store,
    accounts,
    allowFailover: true,
    openTurn: (_token: string, opts: TurnOpts) => {
      openTurnCount++;
      capturedTurnOpts = opts;
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => ({
      data: nextDownloadBytes,
      mimeType: 'image/png',
      width: 2048,
      height: 2048,
    }),
  }));
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  // 1. POST /v1/images/generations happy path
  const res = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A golden dragon sticker', size: '1024x1024' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as ImageBody;
  assert.equal(body.model, 'nano-banana');
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0]!.b64_json, TINY_PNG.toString('base64'));
  assert.equal(capturedTurnOpts!.modeCategory, 1);
  assert.equal(capturedTurnOpts!.thinkingLevel, 0);
  assert.equal(capturedTurnOpts!.temporaryChat, true);

  // 2. Gateway maxPromptBytes (256) is enforced on raw UTF-8 body for /v1/images/generations
  const longPromptRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'a'.repeat(300) }),
  });
  assert.equal(longPromptRes.status, 413);
  assert.equal(((await longPromptRes.json()) as ErrorBody).error.code, 'PROMPT_SIZE_LIMIT');
  assert.equal(longPromptRes.headers.get('x-should-retry'), 'false');

  // 2b. Short text prompt + inline image pushing raw HTTP body > 256 bytes also hits 413 PROMPT_SIZE_LIMIT with 0 upstream calls
  const turnsBeforeInlineLimit = openTurnCount;
  const inlineOverLimitRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      prompt: 'Edit this',
      images: [`data:image/png;base64,${TINY_PNG.toString('base64')}`, `data:image/png;base64,${TINY_PNG.toString('base64')}`],
    }),
  });
  assert.equal(inlineOverLimitRes.status, 413);
  assert.equal(((await inlineOverLimitRes.json()) as ErrorBody).error.code, 'PROMPT_SIZE_LIMIT');
  assert.equal(openTurnCount, turnsBeforeInlineLimit);

  // 2c. Unsupported model on /v1/images/generations reports image models (not text-only models like gemini-carbon)
  const badModelRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A star', model: 'not-a-model' }),
  });
  assert.equal(badModelRes.status, 400);
  const badModelBody = await badModelRes.json() as ErrorBody;
  assert.equal(badModelBody.error.code, 'UNSUPPORTED_MODEL');
  assert.match(badModelBody.error.message!, /nano-banana/);
  assert.doesNotMatch(badModelBody.error.message!, /gemini-carbon/);

  // 2d. Gateway maxRequestImages < 4 caps reference images on /v1/images/generations
  store.updateSettings({ maxPromptBytes: 65536, maxRequestImages: 1 });
  const tooManyRefsRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      prompt: 'Combine',
      images: [
        `data:image/png;base64,${TINY_PNG.toString('base64')}`,
        `data:image/png;base64,${TINY_PNG.toString('base64')}`,
      ],
    }),
  });
  assert.equal(tooManyRefsRes.status, 413);
  assert.equal(((await tooManyRefsRes.json()) as ErrorBody).error.code, 'IMAGE_COUNT_EXCEEDED');
  store.updateSettings({ maxPromptBytes: 256, maxRequestImages: 16 });

  // 3. response_format=url returns 400 UNSUPPORTED_RESPONSE_FORMAT
  const badRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A dragon', response_format: 'url' }),
  });
  assert.equal(badRes.status, 400);
  assert.equal(((await badRes.json()) as ErrorBody).error.code, 'UNSUPPORTED_RESPONSE_FORMAT');

  // 4. POST /mcp rejects custom output_path without calling upstream
  const turnsBefore = openTurnCount;
  const mcpOutPathRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'gemini_generate_image', arguments: { prompt: 'star', output_path: '/tmp/evil.png' } },
    }),
  });
  const mcpOutPathJson = await mcpOutPathRes.json() as McpHttpBody;
  assert.equal(mcpOutPathJson.result.isError, true);
  assert.match(mcpOutPathJson.result.content[0]!.text, /output_path/i);
  assert.equal(openTurnCount, turnsBefore);

  // 5. POST /mcp happy path
  const mcpRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'gemini_generate_image', arguments: { prompt: 'A cute star', aspect_ratio: '16:9' } },
    }),
  });
  assert.equal(mcpRes.status, 200);
  const mcpJson = await mcpRes.json() as McpHttpBody;
  assert.equal(mcpJson.result.isError, undefined);
  assert.equal(mcpJson.result.content[1]!.type, 'image');
  assert.equal(mcpJson.result.content[1]!.data, TINY_PNG.toString('base64'));

  // 6. POST /mcp image > 10 MiB returns explicit error (P2-2, never silent text-only success)
  nextDownloadBytes = Buffer.alloc(10 * 1024 * 1024 + 16, 0x41);
  const mcpBigRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'gemini_generate_image', arguments: { prompt: 'huge png' } },
    }),
  });
  const mcpBigJson = await mcpBigRes.json() as McpHttpBody;
  assert.equal(mcpBigJson.result.isError, true);
  assert.match(mcpBigJson.result.content[0]!.text, /MCP_IMAGE_RESPONSE_TOO_LARGE/);
});

test('standalone mcp-gemini-app enforces create-only output_path, hardlink/symlink refusal, gRPC 16 auth refresh, and pre-write cancellation', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mcp-imggen-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const refPath = path.join(dir, 'ref.png');
  fs.writeFileSync(refPath, TINY_PNG);

  let authCalls = 0;
  let turnCalls = 0;
  let abortControllerForCancelTest: AbortController | null = null;
  const handlers = asParam<{ callTool: (name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<McpToolResult> }>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {
      getValidCredential: async ({ forceRefresh }: { forceRefresh?: boolean } = {}) => {
        authCalls++;
        return {
          access: forceRefresh ? 'tok-fresh' : 'tok-stale',
          subscriptionTier: 'pro',
          subscriptionRpc: 'GetUserStatus',
          accountEpoch: 1,
        };
      },
    },
    defaultOutputDir: path.join(dir, 'out'),
    uploadImages: async (_token: string, imgs: Array<{ mimeType: string }>) => [{ blobId: 'blob_local_ref', mimeType: imgs[0]!.mimeType }],
    openTurn: (token: string) => {
      turnCalls++;
      // Return real terminal gRPC 16 endEvent (P1-2) instead of throwing a synthetic exception!
      if (token === 'tok-stale') {
        return makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 16 });
      }
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => {
      if (abortControllerForCancelTest) {
        abortControllerForCancelTest.abort(new Error('Client cancelled right after download'));
      }
      return {
        data: TINY_PNG,
        mimeType: 'image/png',
        width: 2048,
        height: 2048,
      };
    },
  })));

  // 1. Explicit new output_path + local reference image + gRPC 16 terminal auth refresh
  const customOut = path.join(dir, 'saved', 'dragon.png');
  const res = await handlers.callTool('gemini_generate_image', {
    prompt: 'Make it sparkle',
    aspect_ratio: '1:1',
    images: [{ path: refPath }],
    output_path: customOut,
  });
  assert.equal(res.isError, undefined);
  assert.equal(authCalls, 2);
  assert.equal(turnCalls, 2);
  assert.equal(res._meta!.path, customOut);
  assert.deepEqual(fs.readFileSync(customOut), TINY_PNG);
  assert.equal(res.content[1]!.type, 'image');

  // 2. Existing file output_path refused (OUTPUT_FILE_EXISTS) and original content preserved (P1-1)
  const existingPath = path.join(dir, 'existing.txt');
  fs.writeFileSync(existingPath, 'keep-me-intact');
  const existingRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Do not overwrite',
    output_path: existingPath,
  });
  assert.equal(existingRes.isError, true);
  assert.match(existingRes.content[0]!.text, /OUTPUT_FILE_EXISTS/);
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'keep-me-intact');

  // 3. Hard-link output_path refused (OUTPUT_FILE_EXISTS) and original content preserved (P1-1)
  const hardlinkPath = path.join(dir, 'hardlink.txt');
  fs.linkSync(existingPath, hardlinkPath);
  const hardlinkRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Do not overwrite hardlink',
    output_path: hardlinkPath,
  });
  assert.equal(hardlinkRes.isError, true);
  assert.match(hardlinkRes.content[0]!.text, /OUTPUT_FILE_EXISTS/);
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'keep-me-intact');

  // 4. Symlink output_path refused (O_EXCL | O_NOFOLLOW)
  const symlinkPath = path.join(dir, 'link.png');
  fs.symlinkSync(customOut, symlinkPath);
  const symRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Try symlink',
    output_path: symlinkPath,
  });
  assert.equal(symRes.isError, true);
  assert.match(symRes.content[0]!.text, /OUTPUT_FILE_EXISTS|IMAGE_SAVE_FAILED/);

  // 5. Cancellation right after download prevents writing output_path (P2-6)
  const cancelOut = path.join(dir, 'never-written.png');
  abortControllerForCancelTest = new AbortController();
  const cancelRes = await handlers.callTool(
    'gemini_generate_image',
    { prompt: 'Cancelled before save', output_path: cancelOut },
    { signal: abortControllerForCancelTest.signal },
  );
  abortControllerForCancelTest = null;
  assert.equal(cancelRes.isError, true);
  assert.match(cancelRes.content[0]!.text, /REQUEST_CANCELLED/);
  assert.equal(fs.existsSync(cancelOut), false);

  // 6. Standalone MCP rejects >4 reference images BEFORE reading any local files or calling upstream
  const turnsBeforeTooMany = turnCalls;
  const authBeforeTooMany = authCalls;
  const tooManyLocalRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Too many refs',
    images: [
      { path: path.join(dir, 'nonexistent-1.png') },
      { path: path.join(dir, 'nonexistent-2.png') },
      { path: path.join(dir, 'nonexistent-3.png') },
      { path: path.join(dir, 'nonexistent-4.png') },
      { path: path.join(dir, 'nonexistent-5.png') },
    ],
  });
  assert.equal(tooManyLocalRes.isError, true);
  assert.match(tooManyLocalRes.content[0]!.text, /IMAGE_COUNT_EXCEEDED/);
  assert.equal(turnCalls, turnsBeforeTooMany);
  assert.equal(authCalls, authBeforeTooMany);
});


test('Gateway /mcp media diagnostics: descriptive phase timeout (no duplicate [CODE] CODE), OAuth abort, post-commit replay block, and MCP_IMAGE_RESPONSE_TOO_LARGE committed', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-imggen-diag-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-diag-password',
  });
  store.updateSettings({ timeoutMs: 1000 });
  const createdKey = store.createKey('test');
  const rawKey = createdKey.key ?? createdKey;

  let mode = 'pre_frame_hang';
  let openTurns = 0;
  const accounts = {
    list: () => [
      { id: 'acc_1', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
      { id: 'acc_2', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
    ],
    get: (id: string) => ({ id, enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }),
    getValidAccessToken: async (id: string, opts: { forceRefresh?: boolean }) => {
      if (mode === 'auth_hang') {
        await new Promise(() => {});
      }
      if (mode === 'download_refresh_hang' && opts?.forceRefresh) {
        await new Promise(() => {});
      }
      return `tok-${id}`;
    },
    recordProviderSuccess: () => {},
    close: () => {},
  };

  const gw = createGateway(asParam<Parameters<typeof createGateway>[0]>({
    store,
    accounts,
    allowFailover: true,
    openTurn: (_tok: string, opts: TurnOpts) => {
      openTurns++;
      if (mode === 'pre_frame_hang') {
        opts.onHeaders?.();
        const ctrl = makeControllableTurn();
        return ctrl.turn;
      }
      if (mode === 'untagged_post_commit_download_err') {
        return makeFakeTurn([buildImageGenResponseFrame()]);
      }
      if (mode === 'oversized_mcp_image') {
        return makeFakeTurn([buildImageGenResponseFrame()]);
      }
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => {
      if (mode === 'download_refresh_hang') {
        throw Object.assign(new Error('auth expired'), { code: 'GENERATED_IMAGE_DOWNLOAD_AUTH', status: 502, generationCommitted: true });
      }
      if (mode === 'untagged_post_commit_download_err') {
        // Deliberately throw a transient-coded error WITHOUT generationCommitted to prove
        // executeCommittedNativeMedia stamps generationCommitted BEFORE pool.planRetry() runs.
        throw Object.assign(new Error('transient download failure'), { code: 'NATIVE_STREAM_FAILED', status: 502 });
      }
      if (mode === 'oversized_mcp_image') {
        return { data: Buffer.alloc(10 * 1024 * 1024 + 16), mimeType: 'image/png', width: 4096, height: 4096 };
      }
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  }));
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  const callMcp = async (id: number, args: Record<string, unknown>) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'gemini_generate_image', arguments: args },
      }),
    });
    return { res, body: await res.json() as McpHttpBody };
  };

  // 1. Pre-frame hang produces descriptive phase timeout (NEVER `[NATIVE_TURN_TIMEOUT] NATIVE_TURN_TIMEOUT`)
  mode = 'pre_frame_hang';
  const r1 = await callMcp(1, { prompt: 'Test pre-frame stall' });
  assert.equal(r1.res.status, 200);
  assert.equal(r1.body.result.isError, true);
  const text1 = r1.body.result.content[0]!.text;
  assert.match(text1, /^\[NATIVE_TURN_TIMEOUT\] Image generation timed out waiting for the first upstream response frame/);
  assert.doesNotMatch(text1, /\[NATIVE_TURN_TIMEOUT\] NATIVE_TURN_TIMEOUT/);

  // 2. OAuth hang aborts cleanly at timeoutMs with auth phase
  mode = 'auth_hang';
  const r2 = await callMcp(2, { prompt: 'Test auth hang' });
  assert.equal(r2.body.result.isError, true);
  assert.match(r2.body.result.content[0]!.text, /^\[NATIVE_TURN_TIMEOUT\] Image generation timed out while refreshing OAuth credentials/);

  // 3. Untagged transient error after Phase 1 commit does NOT failover to acc_2 (openTurns increases by only 1)
  mode = 'untagged_post_commit_download_err';
  const beforeUntagged = openTurns;
  const r3 = await callMcp(3, { prompt: 'Test post-commit boundary' });
  assert.equal(r3.body.result.isError, true);
  assert.equal(r3.res.headers.get('x-should-retry'), 'false');
  assert.equal(r3.body.result._meta?.generationCommitted, true);
  assert.equal(openTurns - beforeUntagged, 1);

  // 4. MCP_IMAGE_RESPONSE_TOO_LARGE marks generationCommitted + X-Should-Retry: false
  mode = 'oversized_mcp_image';
  const r4 = await callMcp(4, { prompt: 'Test oversized image' });
  assert.equal(r4.body.result.isError, true);
  assert.equal(r4.res.headers.get('x-should-retry'), 'false');
  assert.equal(r4.body.result._meta?.generationCommitted, true);
  assert.match(r4.body.result.content[0]!.text, /^\[MCP_IMAGE_RESPONSE_TOO_LARGE\]/);

  // 5. Download OAuth forceRefresh hang aborts at timeoutMs with committed timeout semantics (P2-02)
  mode = 'download_refresh_hang';
  const beforeRefreshHang = openTurns;
  const r5 = await callMcp(5, { prompt: 'Test download refresh hang' });
  assert.equal(r5.body.result.isError, true);
  assert.equal(r5.res.headers.get('x-should-retry'), 'false');
  assert.equal(r5.body.result._meta?.generationCommitted, true);
  assert.equal(openTurns - beforeRefreshHang, 1);
  assert.match(r5.body.result.content[0]!.text, /^\[NATIVE_TURN_TIMEOUT\] Image generation timed out while downloading/);

  // 6. Standalone MCP post-commit file-save failure marks generationCommitted & retryable: false (P2-04)
  const racePath = path.join(dir, 'race-save.png');
  const handlers = asParam<{ callTool: (name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<McpToolResult> }>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {
      getValidCredential: async () => ({
        access: 'tok-mcp-save',
        accountKey: 'acc_save',
        accountEpoch: 1,
        subscriptionTier: 'pro',
        subscriptionRpc: 'GetUserStatus',
      }),
    },
    defaultOutputDir: dir,
    openTurn: () => makeFakeTurn([buildImageGenResponseFrame()]),
    downloadGeneratedImage: async () => {
      // Simulate file appearing after preflight check so saveGeneratedImageFile fails post-commit
      fs.writeFileSync(racePath, 'occupied');
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  })));
  const saveFailRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Post-commit save failure',
    output_path: racePath,
  });
  assert.equal(saveFailRes.isError, true);
  assert.equal(saveFailRes._meta?.generationCommitted, true);
  assert.equal(saveFailRes._meta?.retryable, false);
});

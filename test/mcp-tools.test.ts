import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';




import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';

import { createMcpToolHandlers, buildMagpieToolDefinitions } from '../extensions/mcp/tools.ts';
const MCP_TOOL_DEFINITIONS = buildMagpieToolDefinitions({ includeYoutube: false });
import { normalizeMcpThinkingLevel } from '../src/gateway/mcp-normalize.ts';



import { TINY_PNG, TINY_PNG_URL, TINY_GIF, TINY_GIF_URL } from './mcp-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";
import { asyncFromSync, must, runAsync, textValue, throwingAsyncIterable } from './strict-helpers.ts';

// Turn/handler shapes asserted below.
interface TurnOpts {
  allowNativeTools?: boolean; smartModelSelection?: boolean; modeCategory?: number; thinkingLevel?: number;
  images?: Array<{ mimeType?: string; blobId?: string }>;
  [key: string]: unknown;
}
interface McpToolResult { content: Array<{ type: string; text: string; [key: string]: unknown }>; isError?: boolean; [key: string]: unknown }
interface McpHandlersLike {
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
  tools: Array<{ name: string; inputSchema: { properties: { model: { enum: string[] } } } }>;
}

void test('MCP thinking_level accepts CLI numeric strings and enum words', () => {
  assert.equal(normalizeMcpThinkingLevel('0'), 0);
  assert.equal(normalizeMcpThinkingLevel(' 1 '), 1);
  assert.equal(normalizeMcpThinkingLevel('2'), 2);
  assert.equal(normalizeMcpThinkingLevel('4'), 4);
  assert.equal(normalizeMcpThinkingLevel('medium'), 4);
  assert.equal(normalizeMcpThinkingLevel(1), 1);
  assert.equal(normalizeMcpThinkingLevel('low'), 1);
  assert.equal(normalizeMcpThinkingLevel(undefined), 2);
  assert.throws(() => normalizeMcpThinkingLevel('3'), { code: 'INVALID_THINKING_LEVEL' });
  assert.throws(() => normalizeMcpThinkingLevel('1.5'), { code: 'INVALID_THINKING_LEVEL' });
  const askSchema = asParam<{ properties: { thinking_level: { oneOf: Array<{ enum?: string[] }> } } }>(
    must(MCP_TOOL_DEFINITIONS.find((tool) => tool.name === 'ask_gemini')).inputSchema,
  );
  assert.deepEqual(askSchema.properties.thinking_level.oneOf[1]?.enum, [
    '0', '1', '2', '4', 'off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh',
  ]);
});

void test('ask_gemini and gemini_search work in direct mode and free-tier auto mode', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tools-test-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const imgPath = path.join(tmpDir, 'sample.png');
  fs.writeFileSync(imgPath, TINY_PNG);
  const symImgPath = path.join(tmpDir, 'link.png');
  let hasSymlink = false;
  try {
    fs.symlinkSync(imgPath, symImgPath);
    hasSymlink = true;
  } catch (err) {
    if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') {
      t.diagnostic('Skipping symlink assertion on Windows without Developer Mode / symlink privilege (EPERM)');
    } else {
      throw err;
    }
  }

  const makeFrame = (text: string, { mode = 3, thinking = 2, attribution = 'Used 4 Neon High model', search = false }: { mode?: number; thinking?: number; attribution?: string; search?: boolean } = {}) => {
    const str = (n: number, value: string) => m(n, Buffer.from(value));
    const modelExtra = search
      ? [
          m(6, Buffer.concat([v(1, 0), v(2, 8), str(3, 'https://example.com/a'), str(5, 'Example A')])),
          m(6, Buffer.concat([v(1, 8), v(2, 16), str(3, 'https://example.com/b'), str(5, 'Example B')])),
          m(14, Buffer.concat([str(5, 'Example A'), m(8, str(1, 'https://example.com/a'))])),
          m(14, Buffer.concat([str(5, 'Example B'), m(8, str(1, 'https://example.com/b'))])),
        ]
      : [];
    const inner = [
      m(1, Buffer.concat([str(1, 'resp-1'), m(2, str(1, text)), ...modelExtra])),
      v(9, 1),
      str(30, attribution),
      v(41, mode),
      v(42, thinking),
      ...(search ? [m(8, m(2, Buffer.concat([str(1, 'google'), v(3, 4)])))] : []),
    ];
    return m(1003, m(1, Buffer.concat(inner)));
  };

  let tier = 'pro';
  let subscriptionRpc: string | null = 'GetUserStatus';
  let forceAuthFailOnce = true;
  const seenTurns: Array<{ accessToken: string; opts: TurnOpts }> = [];
  const authManager = {
    getValidCredential: ({ forceRefresh = false }: { forceRefresh?: boolean } = {}) => runAsync(() => ({
      type: 'oauth',
      refresh: 'r1',
      access: forceRefresh ? 'tok-refreshed' : 'tok-1',
      expires: Date.now() + 600_000,
      subscriptionTier: tier,
      ...(subscriptionRpc ? { subscriptionRpc } : {}),
    })),
  };

  const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager,
    env: {},
    uploadImages: (_token: string, imgs: Array<{ mimeType: string }>) => runAsync(() => imgs.map((img, i) => ({ blobId: `mcp_blob_${textValue(i)}`, mimeType: img.mimeType }))),
    openTurn: (accessToken: string, opts: TurnOpts) => {
      seenTurns.push({ accessToken, opts });
      if (forceAuthFailOnce) {
        forceAuthFailOnce = false;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
          events: throwingAsyncIterable(() => Object.assign(new Error('auth expired'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 401 })),
        };
      }
      const isSearch = Boolean(opts.allowNativeTools);
      const isAuto = Boolean(opts.smartModelSelection);
      const isHydrogen = opts.modeCategory === 1;
      const text = isSearch ? 'Grounded answer.' : isAuto ? 'reply:gemini-auto' : isHydrogen ? 'reply:gemini-hydrogen' : 'reply:gemini-neon';
      const frame = makeFrame(text, {
        mode: isAuto || isHydrogen ? 1 : 3,
        thinking: opts.thinkingLevel ?? 2,
        attribution: isAuto || isHydrogen ? 'Used 4 Hydrogen model' : 'Used 4 Neon High model',
        search: isSearch,
      });
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (function() { return asyncFromSync((function* () {
          yield { type: 'frame', bytes: frame };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()); })(),
      };
    },
  })));

  // 1. ask_gemini retries once after auth refresh and loads both local file PNG and inline data URL
  const askRes = await handlers.callTool('ask_gemini', {
    prompt: 'Review these images',
    system: 'Be concise',
    model: 'gemini-argon',
    thinking_level: 'low',
    images: [{ path: imgPath }, { url: TINY_PNG_URL }],
  });
  assert.equal(askRes.isError, undefined, askRes.content[0]?.text);
  assert.equal(must(askRes.content[0]).text, 'reply:gemini-neon');
  assert.equal(seenTurns.length, 2);
  assert.equal(must(seenTurns[1]).accessToken, 'tok-refreshed');
  assert.equal(must(seenTurns[1]).opts.thinkingLevel, 1);
  assert.equal(must(must(seenTurns[1]).opts.images).length, 2);

  // 1b. ask_gemini accepts local .gif files (magic-byte detected) and inline data:image/gif URLs
  const gifPath = path.join(tmpDir, 'sample.gif');
  fs.writeFileSync(gifPath, TINY_GIF);
  const gifAskRes = await handlers.callTool('ask_gemini', {
    prompt: 'Inspect these GIFs',
    images: [{ path: gifPath }, { url: TINY_GIF_URL }],
  });
  assert.equal(gifAskRes.isError, undefined, gifAskRes.content[0]?.text);
  assert.deepEqual(
    must(must(seenTurns.at(-1)).opts.images).map((img) => img.mimeType),
    ['image/gif', 'image/gif'],
  );

  // 2. Symlinked image path is rejected safely
  if (hasSymlink) {
    const symRes = await handlers.callTool('ask_gemini', { prompt: 'x', images: [{ path: symImgPath }] });
    assert.equal(symRes.isError, true);
    assert.match(must(symRes.content[0]).text, /INVALID_IMAGE_PATH/);
  }

  // 3. Free tier auto-routes ask_gemini to gemini-auto
  tier = 'free';
  const freeRes = await handlers.callTool('ask_gemini', { prompt: 'hello', model: 'gemini-neon' });
  assert.equal(freeRes.isError, undefined, freeRes.content[0]?.text);
  assert.equal(must(freeRes.content[0]).text, 'reply:gemini-auto');
  assert.equal(must(seenTurns.at(-1)).opts.smartModelSelection, true);

  // 3b. Confirmed Plus defaults omitted ask_gemini model to gemini-hydrogen, keeps explicit gemini-neon untouched,
  //     and unconfirmed Plus (no subscriptionRpc) keeps default gemini-neon.
  tier = 'plus';
  subscriptionRpc = 'GetUserStatus';
  const plusDefaultRes = await handlers.callTool('ask_gemini', { prompt: 'hello plus default' });
  assert.equal(plusDefaultRes.isError, undefined, plusDefaultRes.content[0]?.text);
  assert.equal(must(plusDefaultRes.content[0]).text, 'reply:gemini-hydrogen');
  assert.equal(must(seenTurns.at(-1)).opts.modeCategory, 1);

  const plusExplicitRes = await handlers.callTool('ask_gemini', { prompt: 'hello plus explicit', model: 'gemini-neon' });
  assert.equal(plusExplicitRes.isError, undefined, plusExplicitRes.content[0]?.text);
  assert.equal(must(plusExplicitRes.content[0]).text, 'reply:gemini-neon');
  assert.equal(must(seenTurns.at(-1)).opts.modeCategory, 3);

  subscriptionRpc = null;
  const plusUnconfirmedRes = await handlers.callTool('ask_gemini', { prompt: 'hello plus unconfirmed' });
  assert.equal(plusUnconfirmedRes.isError, undefined, plusUnconfirmedRes.content[0]?.text);
  assert.equal(must(plusUnconfirmedRes.content[0]).text, 'reply:gemini-neon');
  assert.equal(must(seenTurns.at(-1)).opts.modeCategory, 3);
  subscriptionRpc = 'GetUserStatus';

  // 4. gemini_search routes native_search=true through gemini-auto (level 1) with allowNativeTools=true and renders verified Markdown sources
  tier = 'plus';
  const searchRes = await handlers.callTool('gemini_search', { query: 'latest node lts' });
  assert.equal(searchRes.isError, undefined, searchRes.content[0]?.text);
  assert.match(must(searchRes.content[0]).text, /Grounded answer\./);
  assert.match(must(searchRes.content[0]).text, /### Sources/);
  assert.match(must(searchRes.content[0]).text, /- \[Example A\]\(https:\/\/example\.com\/a\)/);
  assert.match(must(searchRes.content[0]).text, /- \[Example B\]\(https:\/\/example\.com\/b\)/);
  assert.equal(must(seenTurns.at(-1)).opts.allowNativeTools, true);
  assert.equal(must(seenTurns.at(-1)).opts.smartModelSelection, true);
  assert.equal(must(seenTurns.at(-1)).opts.modeCategory, null);
  assert.equal(must(seenTurns.at(-1)).opts.thinkingLevel, null);

  // 5. Direct contract: unauthenticated calls surface login guidance; schema stays direct native.
  const unsignedHandlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {
      getValidCredential: () => runAsync(() => {
        throw Object.assign(new Error('Not signed in. Run `magpie plugin login gemini-app`.'), { code: 'MCP_AUTH_REQUIRED' });
      }),
    },
  })));
  const askToolEnum = must(unsignedHandlers.tools.find((x) => x.name === 'ask_gemini')).inputSchema.properties.model.enum;
  assert.equal(askToolEnum.includes('gemini-auto'), true);
  const unsignedRes = await unsignedHandlers.callTool('ask_gemini', { prompt: 'hello' });
  assert.equal(unsignedRes.isError, true);
  assert.match(must(unsignedRes.content[0]).text, /magpie plugin login gemini-app/);
});

void test('MCP tool definitions expose only the retained plugin tools with opt-in YouTube', () => {
  assert.deepEqual(MCP_TOOL_DEFINITIONS.map((tool) => tool.name), [
    'ask_gemini',
    'gemini_search',
    'gemini_generate_image',
    'gemini_generate_music',
    'gemini_generate_video',
  ]);
  const handlers = asParam<{ getTools: () => Array<{ name: string }> }>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {},
  })));
  assert.deepEqual(handlers.getTools().map((tool) => tool.name), [
    'ask_gemini',
    'gemini_search',
    'gemini_generate_image',
    'gemini_generate_music',
    'gemini_generate_video',
  ]);
  const youtubeHandlers = asParam<{ getTools: () => Array<{ name: string }> }>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {},
    enableYoutube: true,
  })));
  assert.deepEqual(youtubeHandlers.getTools().map((tool) => tool.name), [
    'ask_gemini',
    'gemini_search',
    'gemini_youtube',
    'gemini_generate_image',
    'gemini_generate_music',
    'gemini_generate_video',
  ]);
});

void test('MCP ask_gemini offers gemini-carbon in the direct schema, sends native mode 8 on Ultra, and still routes Free to gemini-auto', async () => {
  const direct = (asParam<{ properties: { model: { enum: string[] } } }>(must(MCP_TOOL_DEFINITIONS.find((x) => x.name === 'ask_gemini')).inputSchema)).properties.model.enum;
  assert.deepEqual(direct, ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  // The handlers expose the same direct enum (the standalone extension is direct native HTTP/2 only).
  const handlerEnum = must((asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({ authManager: {} })))).tools.find((x) => x.name === 'ask_gemini')).inputSchema.properties.model.enum;
  assert.deepEqual(handlerEnum, direct);

  const str = (n: number, value: string) => m(n, Buffer.from(value));
  const frame = (text: string, { mode, thinking, attribution }: { mode: number; thinking: number; attribution: string }) =>
    m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([str(1, 'resp-1'), m(2, str(1, text))])),
      v(9, 1),
      str(30, attribution),
      v(41, mode),
      v(42, thinking),
    ])));
  const run = async (tier: string) => {
    const seen: TurnOpts[] = [];
    const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
      authManager: {
        getValidCredential: () => runAsync(() => ({ type: 'oauth', refresh: 'r1', access: 'tok-1', expires: Date.now() + 600_000, subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' })),
      },
      env: {},
      openTurn: (_token: string, opts: TurnOpts) => {
        seen.push(opts);
        const bytes = tier === 'free'
          ? frame('reply:gemini-auto', { mode: 1, thinking: 0, attribution: 'Used 4 Hydrogen model' })
          : frame('reply:gemini-carbon', { mode: 8, thinking: 2, attribution: 'Used 4 Carbon High model' });
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: (function() { return asyncFromSync((function* () {
            yield { type: 'frame', bytes };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })()); })(),
        };
      },
    })));
    const res = await handlers.callTool('ask_gemini', { prompt: 'hello', model: 'gemini-carbon' });
    return { res, seen };
  };

  const ultra = await run('ultra');
  assert.equal(ultra.res.isError, undefined, ultra.res.content[0]?.text);
  assert.equal(must(ultra.res.content[0]).text, 'reply:gemini-carbon');
  assert.equal(ultra.seen.length, 1);
  assert.equal(must(ultra.seen[0]).modeCategory, 8);

  const free = await run('free');
  assert.equal(free.res.isError, undefined, free.res.content[0]?.text);
  assert.equal(must(free.res.content[0]).text, 'reply:gemini-auto');
  assert.equal(must(free.seen.at(-1)).smartModelSelection, true);
});


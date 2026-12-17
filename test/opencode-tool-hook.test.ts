import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { buildMagpieToolHook, type MagpieToolHandlerSource } from '../extensions/opencode/tool-hook.ts';
import type { McpToolDefinition } from '../extensions/mcp/tool-definitions.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, must, runAsync, textValue, throwingAsyncIterable } from './strict-helpers.ts';

void test('root plugin exposes retained Magpie tools and drops host-managed account/quota tools', async () => {
  const plugin = createGeminiAppOpenCodePlugin();
  const hooks = await plugin({});
  const tool = hooks.tool;

  assert.ok(tool, 'root plugin must return a Magpie tool hook');
  assert.deepEqual(Object.keys(tool).sort(), [
    'ask_gemini',
    'gemini_generate_image',
    'gemini_generate_music',
    'gemini_generate_video',
    'gemini_search',
    'gemini_youtube',
  ]);
  for (const [name, definition] of Object.entries(tool)) {
    assert.equal(typeof definition.description, 'string', `${name} description`);
    assert.ok(definition.args && typeof definition.args === 'object', `${name} args schema`);
    assert.equal(typeof definition.execute, 'function', `${name} execute`);
  }
  assert.equal(Object.hasOwn(tool, 'gemini_account'), false);
  assert.equal(Object.hasOwn(tool, 'gemini_account_ui_action'), false);
  assert.equal(Object.hasOwn(tool, 'gemini_quota'), false);
  await assert.rejects(must(tool.gemini_youtube).execute({ url: 'https://www.youtube.com/watch?v=test' }, {}), {
    message: /\[FEATURE_DISABLED\].*native_youtube/,
  });
});

void test('native_youtube provider option exposes gemini_youtube alongside the core tools', async () => {
  const plugin = createGeminiAppOpenCodePlugin();
  const hooks = await plugin({
    magpie: {
      option: (provider, key) => {
        assert.equal(provider, 'gemini-app');
        return key === 'native_youtube';
      },
    },
  });
  const tool = hooks.tool;
  assert.ok(tool);
  assert.deepEqual(Object.keys(tool).sort(), [
    'ask_gemini',
    'gemini_generate_image',
    'gemini_generate_music',
    'gemini_generate_video',
    'gemini_search',
    'gemini_youtube',
  ]);
  const option = must(hooks.auth.options.find((entry) => entry.key === 'native_youtube'));
  assert.equal(Object.hasOwn(option, 'default'), false);
});

void test('tool provider options gate image/music/video/search/youtube at execute time', async () => {
  const cases: Array<[string, string]> = [
    ['image_tools', 'gemini_generate_image'],
    ['music_tools', 'gemini_generate_music'],
    ['video_tools', 'gemini_generate_video'],
    ['search_tools', 'gemini_search'],
    ['native_youtube', 'gemini_youtube'],
  ];
  for (const [optionKey, toolName] of cases) {
    const plugin = createGeminiAppOpenCodePlugin();
    const hooks = await plugin({
      magpie: {
        option: (provider, key) => {
          assert.equal(provider, 'gemini-app');
          return key !== optionKey;
        },
      },
    });
    const tool = hooks.tool;
    assert.ok(tool);
    await assert.rejects(must(tool[toolName]).execute({}, {}), {
      message: new RegExp(`\\[FEATURE_DISABLED\\].*${optionKey}`),
    });
  }
});

void test('buildMagpieToolHook filters tools, preserves schema, executes with abort signal, and throws errors', async () => {
  const askSchema = {
    type: 'object',
    properties: { prompt: { type: 'string' } },
    required: ['prompt'],
  };
  const tools: McpToolDefinition[] = [
    { name: 'ask_gemini', description: 'Ask Gemini', inputSchema: askSchema },
    { name: 'gemini_search', description: 'Search', inputSchema: { type: 'object', properties: {} } },
    { name: 'gemini_quota', description: 'Host managed quota', inputSchema: { type: 'object' } },
    { name: 'gemini_account', description: 'Host managed account', inputSchema: { type: 'object' } },
  ];
  let failNext = false;
  const calls: Array<{ name: string; args: Record<string, unknown>; signal: AbortSignal | undefined }> = [];
  const source: MagpieToolHandlerSource = {
    getTools: () => tools,
    callTool: (name, args, options) =>
      runAsync(() => {
        calls.push({ name, args, signal: options?.signal });
        if (failNext) {
          return {
            isError: true,
            content: [
              { type: 'text', text: '[FEATURE_DISABLED] Search disabled' },
              { type: 'text', text: 'second line' },
            ],
          };
        }
        return { content: [{ type: 'text', text: `ok:${name}:${textValue(args.prompt ?? '')}` }] };
      }),
  };

  const hook = buildMagpieToolHook(source);
  const askTool = must(hook.ask_gemini);
  const searchTool = must(hook.gemini_search);
  assert.deepEqual(Object.keys(hook).sort(), ['ask_gemini', 'gemini_search']);
  assert.equal(askTool.description, 'Ask Gemini');
  assert.deepEqual(askTool.args, askSchema);
  assert.deepEqual(searchTool.args, { type: 'object', properties: {} });

  const controller = new AbortController();
  const result = await askTool.execute({ prompt: 'hello' }, { abort: controller.signal });
  assert.deepEqual(result, { content: [{ type: 'text', text: 'ok:ask_gemini:hello' }] });
  assert.deepEqual(calls[0], {
    name: 'ask_gemini',
    args: { prompt: 'hello' },
    signal: controller.signal,
  });

  await searchTool.execute('not-an-object', { abort: controller.signal });
  assert.deepEqual(must(calls[1]).args, {});

  failNext = true;
  await assert.rejects(searchTool.execute({}, { abort: controller.signal }), {
    message: '[FEATURE_DISABLED] Search disabled\nsecond line',
  });
  assert.equal(must(calls[2]).name, 'gemini_search');
});

void test('root plugin forwards Magpie package option defaultModel to ask_gemini', async () => {
  let seenMode: number | null | undefined;
  const authClient = {
    auth: {
      lock: (
        _request: { path: { id: string } },
        fn: (stored: { type: string; refresh?: string; access?: string; expires?: number; subscriptionTier?: string } | undefined) => unknown,
      ) =>
        runAsync(() => fn({
          type: 'oauth',
          refresh: 'refresh-1',
          access: 'access-1',
          expires: Date.now() + 600_000,
          subscriptionTier: 'pro',
        })),
      set: () => runAsync(() => ({ data: true })),
    },
  };
  const openTurn = (_token: string, opts: { modeCategory?: number | null; thinkingLevel?: number | null }) => {
    seenMode = opts.modeCategory;
    return {
      cancel: () => {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame('reply:gemini-carbon', { mode: 8, thinking: 2, attribution: 'Used 4 Carbon High model' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  };
  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    toolDeps: { openTurn },
  }));
  const hooks = await plugin({ client: authClient }, { defaultModel: 'gemini-carbon' });
  const tool = hooks.tool;
  assert.ok(tool);
  await must(tool.ask_gemini).execute({ prompt: 'hello' }, {});
  assert.equal(seenMode, 8);
});

void test('root plugin injects Magpie tool auth into executable tools', async () => {
  let locked = 0;
  let turns = 0;
  const authClient = {
    auth: {
      lock: (
        request: { path: { id: string } },
        fn: (stored: { type: string; refresh?: string; access?: string; expires?: number; subscriptionTier?: string } | undefined) => unknown,
      ) =>
        runAsync(() => {
          assert.deepEqual(request, { path: { id: 'gemini-app' } });
          locked++;
          return fn({
            type: 'oauth',
            refresh: 'refresh-1',
            access: 'access-1',
            expires: Date.now() + 600_000,
            subscriptionTier: 'pro',
          });
        }),
      set: () => runAsync(() => ({ data: true })),
    },
  };
  const openTurn = () => {
    turns++;
    return {
      cancel: () => {},
      events: throwingAsyncIterable(() => Object.assign(new Error('synthetic failure'), {
        code: 'NATIVE_STREAM_FAILED',
        status: 502,
      })),
    };
  };
  const plugin = createGeminiAppOpenCodePlugin(
    asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      toolDeps: { openTurn },
    }),
  );
  const hooks = await plugin({ client: authClient });
  const tool = hooks.tool;
  assert.ok(tool);
  await assert.rejects(must(tool.gemini_search).execute({ query: 'hello' }, {}));
  assert.equal(locked, 1);
  assert.equal(turns, 1);
});

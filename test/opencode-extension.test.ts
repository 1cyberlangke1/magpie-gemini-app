import test from 'node:test';
import assert from 'node:assert/strict';



import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';


import { PROVIDER_ID, VIRTUAL_BASE_URL, OPENCODE_MODELS, OPENCODE_REASONING_EFFORTS, mergeOpenCodeConfig, filterOpenCodeModels } from '../extensions/opencode/models.ts';
import { readRequestJson } from '../extensions/opencode/fetch-request.ts';
import { MODEL_SPECS } from '../src/openai-contract.ts';
import { MODEL_IDS_FOR_PLUS, makeFrame } from './opencode-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";
import { asyncFromSync, must, runAsync, textValue } from './strict-helpers.ts';

void test('OpenCode config hook registers gemini-app provider from MODEL_SPECS and preserves user overrides', () => runAsync(() => {
  assert.deepEqual(Object.keys(OPENCODE_MODELS), Object.keys(MODEL_SPECS));
  for (const [id, spec] of Object.entries(MODEL_SPECS)) {
    assert.equal(must(OPENCODE_MODELS[id]).limit.context, spec.contextWindow);
    assert.equal(must(OPENCODE_MODELS[id]).limit.output, spec.maxTokens);
    assert.equal(must(OPENCODE_MODELS[id]).reasoning, spec.reasoning);
  }

  interface MutableProviderEntry {
    npm?: string;
    options: Record<string, unknown>;
    models: Record<string, { name?: string; limit?: { context: number } }>;
  }
  const cfg: { provider: Record<string, MutableProviderEntry> } = {
    provider: {
      'gemini-app': {
        options: { customFlag: true },
        models: { 'gemini-neon': { name: 'Custom Neon' } },
      },
    },
  };
  mergeOpenCodeConfig(asParam<Parameters<typeof mergeOpenCodeConfig>[0]>(cfg));
  assert.equal(must(cfg.provider[PROVIDER_ID]).npm, '@ai-sdk/openai-compatible');
  assert.equal(must(cfg.provider[PROVIDER_ID]).options.baseURL, VIRTUAL_BASE_URL);
  assert.equal(must(cfg.provider[PROVIDER_ID]).options.customFlag, true);
  assert.equal(must(must(cfg.provider[PROVIDER_ID]).models['gemini-neon']).name, 'Custom Neon');
  assert.equal(must(must(must(cfg.provider[PROVIDER_ID]).models['gemini-helium']).limit).context, 256000);

  // Free tier filter keeps gemini-auto; Pro keeps all models; Plus hides gemini-neon and gemini-carbon
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'free')), ['gemini-auto']);
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'pro')), Object.keys(MODEL_SPECS));
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'plus')), MODEL_IDS_FOR_PLUS);
}));

void test('OpenCode registers gemini-carbon with Neon-equivalent metadata and lists it for Pro, Ultra, or unknown tiers (hidden on Free and Plus)', () => {
  const expectedOrder = ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'];
  assert.deepEqual(Object.keys(OPENCODE_MODELS), expectedOrder);
  const carbon = OPENCODE_MODELS['gemini-carbon'];
  assert.equal(must(carbon).id, 'gemini-carbon');
  assert.equal(must(carbon).name, 'Gemini Carbon');
  assert.equal(must(carbon).reasoning, true);
  assert.equal(must(carbon).tool_call, true);
  assert.equal(must(carbon).attachment, true);
  assert.equal(must(carbon).limit.context, 256000);
  assert.equal(must(carbon).limit.output, 16384);
  assert.deepEqual(must(carbon).modalities.input, ['text', 'image', 'audio', 'video', 'pdf']);

  const cfg: { provider: Record<string, { models: Record<string, unknown> }> } = { provider: {} };
  mergeOpenCodeConfig(asParam<Parameters<typeof mergeOpenCodeConfig>[0]>(cfg));
  assert.deepEqual(Object.keys(must(cfg.provider[PROVIDER_ID]).models), expectedOrder);

  for (const tier of ['pro', 'ultra', 'ultra_neon', 'unknown', undefined]) {
    assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, tier)), expectedOrder, `tier ${textValue(tier)} keeps Carbon`);
  }
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'plus')), MODEL_IDS_FOR_PLUS, 'tier plus hides Neon and Carbon');
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'free')), ['gemini-auto']);
  // The filter copies its input: hiding Carbon never mutates the shared model table.
  assert.deepEqual(Object.keys(OPENCODE_MODELS), expectedOrder);
  // Tier strings that look like prototype keys behave like an unknown tier.
  for (const hostile of ['__proto__', 'constructor', 'prototype']) {
    assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, hostile)), expectedOrder, `tier ${hostile}`);
  }
});

void test('OpenCode fetch sends gemini-carbon as native mode 8 on a Google AI Ultra account and still routes Free accounts to gemini-auto', async () => {
  const runCarbon = async (tier: string) => {
    let seenMode: string | number | null = 'unset';
    const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
      decodeSubscription: () => ({ tier }),
      openTurn: (_tok: string, opts: { modeCategory?: number | null }) => {
        seenMode = opts.modeCategory ?? null;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: (function() { return asyncFromSync((function* () {
            yield {
              type: 'frame',
              bytes: tier === 'free'
                ? makeFrame('free auto ok', { mode: 4, thinking: 0 })
                : makeFrame('carbon ok', { mode: 8, thinking: 2, attribution: 'Used 4 Carbon High model' }),
            };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })()); })(),
        };
      },
    }));
    const hooks = await plugin({});
    const loaded = await hooks.auth.loader(() => runAsync(() => ({
      type: 'oauth',
      refresh: `carbon-refresh-${tier}`,
      access: `carbon-access-${tier}`,
      expires: Date.now() + 600_000,
    })));
    const res = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-app/gemini-carbon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    return { res, seenMode };
  };

  const ultra = await runCarbon('ultra');
  assert.equal(ultra.res.status, 200);
  const ultraJson = await ultra.res.json() as { model?: string };
  assert.equal(ultraJson.model, 'gemini-carbon');
  assert.equal(ultra.seenMode, 8);

  const free = await runCarbon('free');
  assert.equal(free.res.status, 200);
  assert.equal(((await free.res.json()) as { model?: string }).model, 'gemini-auto');
  assert.equal(free.seenMode, null, 'a Free account never sends Carbon mode 8');
});

void test('readRequestJson zero-copy slices Uint8Array views with non-zero byteOffset', async () => {
  const jsonText = JSON.stringify({ model: 'gemini-flash-lite', messages: [{ role: 'user', content: 'hello slice' }] });
  const jsonBytes = Buffer.from(jsonText, 'utf8');
  const backing = Buffer.concat([Buffer.from('GARBAGE_PREFIX', 'utf8'), jsonBytes, Buffer.from('GARBAGE_SUFFIX', 'utf8')]);
  const slice = new Uint8Array(backing.buffer, backing.byteOffset + 14, jsonBytes.byteLength);
  const parsed = await readRequestJson(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    body: slice,
  }) as { model?: string; messages?: Array<{ content?: string }> };
  assert.equal(parsed.model, 'gemini-flash-lite');
  assert.equal(parsed.messages?.[0]?.content, 'hello slice');
});

void test('OpenCode fetch skips usage on stream without include_usage and emits accurate usage for include_usage and non-stream', async () => {
  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame('hello usage world') };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    }),
  }));
  const hooks = await plugin({});
  const loaded = await hooks.auth.loader(() => runAsync(() => ({
    type: 'oauth',
    refresh: 'usage-refresh',
    access: 'usage-access',
    expires: Date.now() + 600_000,
  })));
  const fetchFn = must(loaded.fetch);
  const messages = [{ role: 'user', content: 'Count these prompt characters accurately please.' }];

  // 1. Streaming without include_usage: no usage chunk, ends cleanly with static data: [DONE].
  const streamNoUsageRes = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages }),
  });
  assert.equal(streamNoUsageRes.status, 200);
  const streamNoUsageText = await streamNoUsageRes.text();
  assert.ok(streamNoUsageText.endsWith('data: [DONE]\n\n'));
  const noUsageEvents = streamNoUsageText
    .split('\n\n')
    .filter((block) => block.startsWith('data: ') && block !== 'data: [DONE]')
    .map((block) => JSON.parse(block.slice(6)) as { usage?: unknown });
  assert.ok(noUsageEvents.length > 0);
  assert.equal(noUsageEvents.some((ev) => ev.usage !== undefined), false);

  // 2. Streaming with include_usage: true -> final usage chunk has accurate prompt_tokens > 0.
  const streamUsageRes = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      stream_options: { include_usage: true },
      messages,
    }),
  });
  assert.equal(streamUsageRes.status, 200);
  const streamUsageText = await streamUsageRes.text();
  assert.ok(streamUsageText.endsWith('data: [DONE]\n\n'));
  const usageEvents = streamUsageText
    .split('\n\n')
    .filter((block) => block.startsWith('data: ') && block !== 'data: [DONE]')
    .map((block) => JSON.parse(block.slice(6)) as { usage?: { prompt_tokens?: number; completion_tokens?: number } | null });
  const finalUsage = usageEvents.find((ev) => ev.usage && typeof ev.usage === 'object')?.usage;
  assert.ok(finalUsage && (finalUsage.prompt_tokens ?? 0) > 0, 'expected non-zero prompt_tokens when include_usage is true');
  assert.ok((finalUsage.completion_tokens ?? 0) > 0, 'expected non-zero completion_tokens when include_usage is true');

  // 3. Non-streaming -> usage.prompt_tokens matches streaming include_usage.
  const nonStreamRes = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages }),
  });
  assert.equal(nonStreamRes.status, 200);
  const nonStreamJson = await nonStreamRes.json() as { usage?: { prompt_tokens?: number; completion_tokens?: number } };
  assert.equal(nonStreamJson.usage?.prompt_tokens, finalUsage.prompt_tokens);
  assert.ok((nonStreamJson.usage?.completion_tokens ?? 0) > 0);
});

void test('OPENCODE_MODELS exposes variants, reasoning_options, and interleaved on reasoning models and omits them on gemini-auto', () => {
  assert.deepEqual(OPENCODE_REASONING_EFFORTS, ['none', 'low', 'medium', 'high']);
  const expectedVariants = {
    none: { reasoningEffort: 'none' },
    low: { reasoningEffort: 'low' },
    medium: { reasoningEffort: 'medium' },
    high: { reasoningEffort: 'high' },
  };
  for (const id of ['gemini-neon', 'gemini-carbon', 'gemini-helium']) {
    const model = must(OPENCODE_MODELS[id]);
    assert.deepEqual(model.interleaved, { field: 'reasoning_content' }, `${id} exposes interleaved reasoning_content`);
    assert.deepEqual(model.reasoning_options, [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }], `${id} exposes reasoning_options`);
    assert.deepEqual(model.variants, expectedVariants, `${id} exposes OpenCode variants`);
  }
  const auto = must(OPENCODE_MODELS['gemini-auto']);
  assert.equal(auto.reasoning, false);
  assert.equal(auto.interleaved, undefined);
  assert.equal(auto.reasoning_options, undefined);
  assert.equal(auto.variants, undefined);
});

void test('OpenCode fetch accepts camelCase reasoningEffort from OpenCode variants and forwards matching thinkingLevel', async () => {
  const seenLevels: Array<number | null> = [];
  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (_tok: string, opts: { thinkingLevel?: number | null }) => {
      seenLevels.push(opts.thinkingLevel ?? null);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: makeFrame('effort ok') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      };
    },
  }));
  const hooks = await plugin({});
  const loaded = await hooks.auth.loader(() => runAsync(() => ({
    type: 'oauth',
    refresh: 'effort-refresh',
    access: 'effort-access',
    expires: Date.now() + 600_000,
  })));
  const fetchFn = must(loaded.fetch);

  for (const effort of ['none', 'low', 'medium', 'high', 'off', 'max']) {
    const res = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        reasoningEffort: effort,
        messages: [{ role: 'user', content: `test ${effort}` }],
      }),
    });
    assert.equal(res.status, 200, `effort ${effort} succeeded`);
  }
  assert.deepEqual(seenLevels, [0, 1, 4, 2, 0, 2]);
});

void test('OpenCode fetch emits Retry-After, x-ratelimit-reset, and reset time in 429 quota errors (probing once and reusing usage cache)', async () => {
  const resetAtMs = Date.now() + 2 * 3600_000 + 15 * 60_000;
  const resetAtIso = new Date(resetAtMs).toISOString();
  let usageInfoCalls = 0;

  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    fetchUsageInfo: () => {
      usageInfoCalls += 1;
      return runAsync(() => ({ payload: Buffer.alloc(0) }));
    },
    decodeUsageInfo: () => ({
      usageRows: [
        { label: '5 hours', providerPercent: 100, providerTimestamp: resetAtIso },
        { label: 'Weekly limit', providerPercent: 12, providerTimestamp: new Date(Date.now() + 40 * 3600_000).toISOString() },
      ],
    }),
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({ httpStatus: 429, grpcStatus: 8, ended: true }),
      events: asyncFromSync((function* () {
        yield {
          type: 'end',
          httpStatus: 429,
          grpcStatus: 8,
          grpcMessage: 'Quota exhausted',
        };
      })()),
    }),
  }));

  const hooks = await plugin({});
  const authRecord = {
    type: 'oauth',
    refresh: 'quota-reset-refresh',
    access: 'quota-reset-access',
    expires: Date.now() + 600_000,
  };
  const loaded = await hooks.auth.loader(() => runAsync(() => authRecord));
  const fetchFn = must(loaded.fetch);

  // 1. Cold cache: 429 probes fetchGoogleUsageInfo once and emits headers + human-readable reset time.
  const firstRes = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(firstRes.status, 429);
  assert.equal(usageInfoCalls, 1);
  const retryAfter = Number(firstRes.headers.get('retry-after'));
  assert.ok(Number.isFinite(retryAfter) && retryAfter > 7000 && retryAfter <= 9000, `expected retry-after ~2h15m, got ${String(retryAfter)}`);
  assert.equal(firstRes.headers.get('x-ratelimit-reset'), String(Math.ceil(resetAtMs / 1000)));
  const firstBody = await firstRes.json() as { error?: { message?: string } };
  assert.match(firstBody.error?.message ?? '', new RegExp(`Quota resets at ${resetAtIso.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(in ~2h 1[45]m\\)\\.`));

  // 2. Warm cache: second 429 reuses cached resetAt without calling fetchGoogleUsageInfo again.
  const secondRes = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi again' }] }),
  });
  assert.equal(secondRes.status, 429);
  assert.equal(usageInfoCalls, 1, 'cached quota resetAt avoids redundant usage probe');
  assert.equal(secondRes.headers.get('x-ratelimit-reset'), String(Math.ceil(resetAtMs / 1000)));
});



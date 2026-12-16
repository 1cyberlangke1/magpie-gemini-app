import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.ts';
import {
  createGeminiAppOpenCodeV2Plugin,
  OPENCODE_V2_PLUGIN_ID,
  OPENCODE_V2_OAUTH_METHOD_ID,
  BRIDGE_TOKEN_HEADER,
} from '../extensions/opencode/v2.ts';
import { PROVIDER_ID, VIRTUAL_BASE_URL, OPENCODE_MODELS, buildOpenCodeV2Models, mergeOpenCodeConfig, filterOpenCodeModels } from '../extensions/opencode/models.ts';
import { MODEL_SPECS } from '../src/openai-contract.ts';
import { MODEL_IDS_FOR_PLUS, makeFrame, createMockOpenCodeV2Context } from './opencode-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";

test('OpenCode config hook registers gemini-app provider from MODEL_SPECS and preserves user overrides', async () => {
  assert.deepEqual(Object.keys(OPENCODE_MODELS), Object.keys(MODEL_SPECS));
  for (const [id, spec] of Object.entries(MODEL_SPECS)) {
    assert.equal(OPENCODE_MODELS[id]!.limit.context, spec.contextWindow);
    assert.equal(OPENCODE_MODELS[id]!.limit.output, spec.maxTokens);
    assert.equal(OPENCODE_MODELS[id]!.reasoning, spec.reasoning);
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
  assert.equal(cfg.provider[PROVIDER_ID]!.npm, '@ai-sdk/openai-compatible');
  assert.equal(cfg.provider[PROVIDER_ID]!.options.baseURL, VIRTUAL_BASE_URL);
  assert.equal(cfg.provider[PROVIDER_ID]!.options.customFlag, true);
  assert.equal(cfg.provider[PROVIDER_ID]!.models['gemini-neon']!.name, 'Custom Neon');
  assert.equal(cfg.provider[PROVIDER_ID]!.models['gemini-hydrogen']!.limit!.context, 512000);

  // Free tier filter keeps only gemini-auto; Pro keeps all models; Plus hides gemini-neon and gemini-carbon
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'free')), ['gemini-auto']);
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'pro')), Object.keys(MODEL_SPECS));
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'plus')), MODEL_IDS_FOR_PLUS);
});

test('OpenCode registers gemini-carbon with Neon-equivalent metadata and lists it for Pro, Ultra, or unknown tiers (hidden on Free and Plus)', () => {
  const expectedOrder = ['gemini-neon', 'gemini-carbon', 'gemini-hydrogen', 'gemini-flash-lite', 'gemini-auto'];
  assert.deepEqual(Object.keys(OPENCODE_MODELS), expectedOrder);
  const carbon = OPENCODE_MODELS['gemini-carbon'];
  assert.equal(carbon!.id, 'gemini-carbon');
  assert.equal(carbon!.name, 'Gemini Carbon');
  assert.equal(carbon!.reasoning, true);
  assert.equal(carbon!.tool_call, true);
  assert.equal(carbon!.attachment, true);
  assert.equal(carbon!.limit.context, 512000);
  assert.equal(carbon!.limit.output, 16384);
  assert.deepEqual(carbon!.modalities.input, ['text', 'image']);

  const v2Carbon = buildOpenCodeV2Models().find((m) => m.id === 'gemini-carbon');
  assert.equal(v2Carbon!.modelID, 'gemini-carbon');
  assert.equal(v2Carbon!.name, 'Gemini Carbon');
  assert.equal(v2Carbon!.limit.context, 512000);
  assert.equal(v2Carbon!.limit.output, 16384);
  assert.equal(v2Carbon!.enabled, true);

  const cfg: { provider: Record<string, { models: Record<string, unknown> }> } = { provider: {} };
  mergeOpenCodeConfig(asParam<Parameters<typeof mergeOpenCodeConfig>[0]>(cfg));
  assert.deepEqual(Object.keys(cfg.provider[PROVIDER_ID]!.models), expectedOrder);

  for (const tier of ['pro', 'ultra', 'ultra_neon', 'unknown', undefined]) {
    assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, tier)), expectedOrder, `tier ${tier} keeps Carbon`);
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

test('OpenCode fetch sends gemini-carbon as native mode 8 on a Google AI Ultra account and still routes Free accounts to gemini-auto', async () => {
  const runCarbon = async (tier: string) => {
    let seenMode: string | number | null = 'unset';
    const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier }),
      openTurn: (_tok: string, opts: { modeCategory?: number | null }) => {
        seenMode = opts.modeCategory ?? null;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: (async function* () {
            yield {
              type: 'frame',
              bytes: tier === 'free'
                ? makeFrame('free auto ok', { mode: 4, thinking: 0 })
                : makeFrame('carbon ok', { mode: 8, thinking: 2, attribution: 'Used 4 Carbon High model' }),
            };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    }));
    const hooks = await plugin({});
    const loaded = await hooks.auth.loader(async () => ({
      type: 'oauth',
      refresh: `carbon-refresh-${tier}`,
      access: `carbon-access-${tier}`,
      expires: Date.now() + 600_000,
    }));
    const res = await loaded.fetch!(`${VIRTUAL_BASE_URL}/chat/completions`, {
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


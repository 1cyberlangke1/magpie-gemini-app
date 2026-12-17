import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import {
  AUTH_OPTION_ACCEPT_TERMS,
  AUTH_OPTION_PREFIX_CACHE,
  buildOpenCodeAuthOptions,
  parseMagpiePackageOptions,
  readPluginOption,
  resolvePrefixCacheEnabled,
  type PluginOptionValue,
} from '../extensions/opencode/options.ts';
import { asParam } from './gateway-fixture-types.ts';
import { must, parseJson, runAsync } from './strict-helpers.ts';

void test('provider auth.options keeps localized accept_terms and default-on prefix_cache switches', () => {
  const allOptions = buildOpenCodeAuthOptions({ acceptTermsDefault: true });
  const withDefault = must(allOptions[0]);
  assert.equal(allOptions.length, 2);
  assert.equal(withDefault.key, AUTH_OPTION_ACCEPT_TERMS);
  assert.equal(withDefault.default, true);
  assert.equal(withDefault.placement, 'top');
  assert.equal(withDefault.labels.zh, '登录后自动接受 Gemini 原生服务条款');
  assert.match(must(withDefault.confirm), /accept native Gemini Terms of Service/i);
  for (const locale of ['zh', 'zh-TW', 'ja', 'de']) {
    assert.ok(withDefault.labels[locale], `accept_terms is missing labels.${locale}`);
    assert.ok(withDefault.descriptions?.[locale], `accept_terms is missing descriptions.${locale}`);
    assert.ok(withDefault.confirms?.[locale], `accept_terms is missing confirms.${locale}`);
  }
  assert.match(must(withDefault.descriptions?.zh), /服务条款/);

  const prefixCache = must(allOptions[1]);
  assert.equal(prefixCache.key, AUTH_OPTION_PREFIX_CACHE);
  assert.equal(prefixCache.default, true);
  assert.equal(prefixCache.placement, 'top');
  assert.equal(prefixCache.labels.zh, '启用 prefix cache 续接缓存');
  for (const locale of ['zh', 'zh-TW', 'ja', 'de']) {
    assert.ok(prefixCache.labels[locale], `prefix_cache is missing labels.${locale}`);
    assert.ok(prefixCache.descriptions?.[locale], `prefix_cache is missing descriptions.${locale}`);
  }
  assert.match(must(prefixCache.descriptions?.zh), /delta/);

  const withoutDefault = must(buildOpenCodeAuthOptions({ acceptTermsDefault: false })[0]);
  assert.equal(Object.hasOwn(withoutDefault, 'default'), false);
  assert.equal(must(buildOpenCodeAuthOptions({ acceptTermsDefault: false })[1]).default, true);
  assert.equal(resolvePrefixCacheEnabled({}), true);
  assert.equal(resolvePrefixCacheEnabled({ GATEWAY_PREFIX_CACHE: '1' }), true);
  assert.equal(resolvePrefixCacheEnabled({ GATEWAY_PREFIX_CACHE: '0' }), false);
  assert.equal(resolvePrefixCacheEnabled({ GATEWAY_PREFIX_CACHE: 'false' }), false);

  const calls: Array<[string, string]> = [];
  const optionValue: PluginOptionValue = (provider, key) => {
    calls.push([provider, key]);
    return false;
  };
  assert.equal(readPluginOption(optionValue, AUTH_OPTION_ACCEPT_TERMS, true), false);
  assert.deepEqual(calls, [['gemini-app', AUTH_OPTION_ACCEPT_TERMS]]);
  assert.equal(readPluginOption(undefined, AUTH_OPTION_ACCEPT_TERMS, true), true);
});

void test('Magpie package option defaultModel is whitelisted and validated for the GUI options editor', () => {
  assert.deepEqual(parseMagpiePackageOptions(undefined), { defaultModel: 'auto' });
  assert.deepEqual(parseMagpiePackageOptions({}), { defaultModel: 'auto' });
  assert.deepEqual(parseMagpiePackageOptions({ defaultModel: 'gemini-carbon' }), { defaultModel: 'gemini-carbon' });
  assert.deepEqual(parseMagpiePackageOptions({ defaultModel: ' auto ' }), { defaultModel: 'auto' });
  assert.throws(() => parseMagpiePackageOptions('bad'), /expected an object/i);
  assert.throws(() => parseMagpiePackageOptions({ unknownOption: true }), /Unknown plugin option: unknownOption/);
  assert.throws(() => parseMagpiePackageOptions({ defaultModel: 123 }), /defaultModel.*string/i);
  assert.throws(() => parseMagpiePackageOptions({ defaultModel: 'not-a-model' }), /Unsupported defaultModel/);

  const plugin = createGeminiAppOpenCodePlugin();
  assert.throws(() => plugin({}, { defaultModel: 'not-a-model' }), /Unsupported defaultModel/);

  const manifest = parseJson<{ magpie?: { options?: { defaultModel?: unknown } } }>(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  assert.equal(manifest.magpie?.options?.defaultModel, 'auto');
});

void test('root plugin is a mixed provider and tool plugin for Magpie', async () => {
  const plugin = createGeminiAppOpenCodePlugin();
  const hooks = await plugin({});
  assert.equal(hooks.auth.provider, 'gemini-app');
  assert.equal(hooks.provider.id, 'gemini-app');
  assert.ok(hooks.tool, 'mixed plugin must expose its tool hook');
  assert.deepEqual(Object.keys(hooks.tool).sort(), [
    'ask_gemini',
    'gemini_generate_image',
    'gemini_generate_music',
    'gemini_generate_video',
    'gemini_search',
    'gemini_youtube',
  ]);
});

void test('Magpie provider option accept_terms is read live by the single browser OAuth method callback', async () => {
  let optionOn = false;
  let termsCalls = 0;
  const authorizationUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=option-test';
  const redirectUri = 'http://127.0.0.1:0/callback';
  const plugin = createGeminiAppOpenCodePlugin(
    asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      env: {},
      startLoopbackLogin: () =>
        runAsync(() => ({
          authorizationUrl,
          redirectUri,
          done: Promise.resolve({ refreshToken: 'refresh-1', expiresInSeconds: 3600 }),
          close: () => {},
          completeCallbackUrl: () => runAsync(() => undefined),
        })),
      refreshNativeCredential: () =>
        runAsync(() => ({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresInSeconds: 3600 })),
      acceptGoogleMainTerms: () =>
        runAsync(() => {
          termsCalls++;
        }),
      fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
      identifyGoogleAccount: () => runAsync(() => ({ email: 'dev@example.invalid' })),
    }),
  );
  const hooks = await plugin({
    magpie: {
      option: (provider, key) => {
        assert.equal(provider, 'gemini-app');
        return key === AUTH_OPTION_ACCEPT_TERMS ? optionOn : false;
      },
    },
  });

  const option = must(hooks.auth.options.find((entry) => entry.key === AUTH_OPTION_ACCEPT_TERMS));
  assert.equal(option.default, true);
  assert.equal(hooks.auth.methods.length, 1);
  const browserMethod = must(hooks.auth.methods[0]);
  assert.equal(browserMethod.labels.zh, '使用 Google 账号登录（浏览器）');

  const disabledFlow = await browserMethod.authorize();
  assert.equal(disabledFlow.method, 'auto');
  assert.equal(disabledFlow.instructions, '');
  const disabledResult = await disabledFlow.callback(`${redirectUri}?code=disabled-code&state=option-test`);
  assert.equal(disabledResult.type, 'success');
  assert.equal(termsCalls, 0);

  optionOn = true;
  const enabledFlow = await browserMethod.authorize();
  assert.equal(enabledFlow.method, 'auto');
  const enabledResult = await enabledFlow.callback(`${redirectUri}?code=enabled-code&state=option-test`);
  assert.equal(enabledResult.type, 'success');
  assert.equal(termsCalls, 1);
});

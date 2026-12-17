import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import {
  AUTH_OPTION_ACCEPT_TERMS,
  AUTH_OPTION_IMAGE_TOOLS,
  AUTH_OPTION_MUSIC_TOOLS,
  AUTH_OPTION_NATIVE_YOUTUBE,
  AUTH_OPTION_SEARCH_TOOLS,
  AUTH_OPTION_VIDEO_TOOLS,
  buildOpenCodeAuthOptions,
  parseMagpiePackageOptions,
  readPluginOption,
  type PluginOptionValue,
} from '../extensions/opencode/options.ts';
import { asParam } from './gateway-fixture-types.ts';
import { must, parseJson, runAsync } from './strict-helpers.ts';

void test('accept_terms option declaration keeps only true defaults and reads provider/key safely', () => {
  const allOptions = buildOpenCodeAuthOptions({ acceptTermsDefault: true });
  const withDefault = must(allOptions[0]);
  assert.equal(allOptions.length, 6);
  assert.equal(withDefault.key, AUTH_OPTION_ACCEPT_TERMS);
  assert.equal(withDefault.default, true);
  assert.equal(withDefault.placement, 'top');
  assert.equal(withDefault.labels.zh, '登录后自动接受 Gemini 原生服务条款');
  assert.match(must(withDefault.confirm), /accept native Gemini Terms of Service/i);

  const expectedToolOptions: Array<[string, string, RegExp]> = [
    [AUTH_OPTION_IMAGE_TOOLS, 'gemini_generate_image', /图片生成/],
    [AUTH_OPTION_MUSIC_TOOLS, 'gemini_generate_music', /音乐生成/],
    [AUTH_OPTION_VIDEO_TOOLS, 'gemini_generate_video', /视频生成/],
    [AUTH_OPTION_SEARCH_TOOLS, 'gemini_search', /搜索/],
  ];
  for (const [index, [key, toolName, zhLabel]] of expectedToolOptions.entries()) {
    const option = must(allOptions[index + 1]);
    assert.equal(option.key, key);
    assert.equal(option.default, true);
    assert.equal(option.placement, 'top');
    assert.match(option.description, new RegExp(toolName));
    assert.match(must(option.labels.zh), zhLabel);
    assert.equal(Object.hasOwn(option, 'confirm'), false);
  }

  const youtubeOption = must(allOptions[5]);
  assert.equal(youtubeOption.key, AUTH_OPTION_NATIVE_YOUTUBE);
  assert.equal(Object.hasOwn(youtubeOption, 'default'), false);
  assert.match(youtubeOption.description, /YouTube/i);
  assert.match(must(youtubeOption.confirms?.zh), /YouTube|gemini_youtube/);

  const withoutDefault = must(buildOpenCodeAuthOptions({ acceptTermsDefault: false })[0]);
  assert.equal(Object.hasOwn(withoutDefault, 'default'), false);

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

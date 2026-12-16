import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import {
  AUTH_OPTION_ACCEPT_TERMS,
  buildOpenCodeAuthOptions,
  readPluginOption,
  type PluginOptionValue,
} from '../extensions/opencode/options.ts';
import { asParam } from './gateway-fixture-types.ts';
import { must, runAsync } from './strict-helpers.ts';

void test('accept_terms option declaration keeps only true defaults and reads provider/key safely', () => {
  const allOptions = buildOpenCodeAuthOptions({ acceptTermsDefault: true });
  const withDefault = must(allOptions[0]);
  assert.equal(allOptions.length, 2);
  assert.equal(withDefault.key, AUTH_OPTION_ACCEPT_TERMS);
  assert.equal(withDefault.default, true);
  assert.equal(withDefault.placement, 'top');
  assert.equal(withDefault.labels.zh, '登录后自动接受 Gemini 原生服务条款');
  assert.match(withDefault.confirm, /accept native Gemini Terms of Service/i);

  const youtubeOption = must(allOptions[1]);
  assert.equal(youtubeOption.key, 'native_youtube');
  assert.equal(Object.hasOwn(youtubeOption, 'default'), false);
  assert.match(youtubeOption.description, /YouTube/i);
  assert.match(must(youtubeOption.confirms.zh), /YouTube|gemini_youtube/);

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

void test('Magpie provider option accept_terms is read live by OAuth authorize and login callback', async () => {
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
  const codeMethod = must(hooks.auth.methods[1]);

  const disabledFlow = await codeMethod.authorize();
  assert.match(disabledFlow.instructions, /acceptance is disabled/i);
  const disabledResult = await disabledFlow.callback(`${redirectUri}?code=disabled-code&state=option-test`);
  assert.equal(disabledResult.type, 'success');
  assert.equal(termsCalls, 0);

  optionOn = true;
  const enabledFlow = await codeMethod.authorize();
  assert.match(enabledFlow.instructions, /also accepts native Gemini Terms of Service/i);
  const enabledResult = await enabledFlow.callback(`${redirectUri}?code=enabled-code&state=option-test`);
  assert.equal(enabledResult.type, 'success');
  assert.equal(termsCalls, 1);
});

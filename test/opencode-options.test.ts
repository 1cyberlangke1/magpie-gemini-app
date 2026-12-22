import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import {
  DEFAULT_OPENCODE_TIMEOUT_MS,
  DEFAULT_PAGE_PORT,
  DEFAULT_PREFIX_CACHE_MAX_ENTRIES,
  DEFAULT_AUTO_DELETE_IDLE_HOURS,
  DEFAULT_MAX_TURNS_PER_CONVERSATION,
  parseMagpiePackageOptions,
  parseOpenCodeTimeoutMs,
  parsePagePort,
  parsePrefixCacheMaxEntries,
  resolveOpenCodeAcceptTerms,
  resolveOpenCodeStreamThoughts,
  resolveOpenCodeTimeoutMs,
  resolvePrefixCacheEnabled,
} from '../extensions/opencode/options.ts';
import { asParam } from './gateway-fixture-types.ts';
import { must, parseJson, runAsync } from './strict-helpers.ts';

const ALL_TOOLS_ON = {
  ask_gemini: true,
  gemini_search: true,
  gemini_generate_image: true,
  gemini_generate_music: true,
  gemini_generate_video: true,
  gemini_youtube: true,
};

void test('package options parse defaults, env fallback, tools and validation', () => {
  assert.equal(resolveOpenCodeAcceptTerms({}), true);
  assert.equal(resolveOpenCodeAcceptTerms({ GEMINI_OPENCODE_ACCEPT_TERMS: '0' }), false);
  assert.equal(resolveOpenCodeAcceptTerms({ GEMINI_OPENCODE_ACCEPT_TERMS: 'false' }), false);
  assert.equal(resolvePrefixCacheEnabled({}), true);
  assert.equal(resolvePrefixCacheEnabled({ GATEWAY_PREFIX_CACHE: '1' }), true);
  assert.equal(resolvePrefixCacheEnabled({ GATEWAY_PREFIX_CACHE: '0' }), false);
  assert.equal(resolvePrefixCacheEnabled({ GATEWAY_PREFIX_CACHE: 'false' }), false);
  assert.equal(resolveOpenCodeStreamThoughts({}), true);
  assert.equal(resolveOpenCodeStreamThoughts({ GEMINI_OPENCODE_STREAM_THOUGHTS: '1' }), true);
  assert.equal(resolveOpenCodeStreamThoughts({ GEMINI_OPENCODE_STREAM_THOUGHTS: 'true' }), true);
  assert.equal(resolveOpenCodeStreamThoughts({ GEMINI_OPENCODE_STREAM_THOUGHTS: '0' }), false);
  assert.equal(resolveOpenCodeStreamThoughts({ GEMINI_OPENCODE_STREAM_THOUGHTS: 'false' }), false);
  assert.equal(parseOpenCodeTimeoutMs(10_000), 10_000);
  assert.equal(parseOpenCodeTimeoutMs('600000'), 600_000);
  assert.equal(parseOpenCodeTimeoutMs(' 45000 '), 45_000);
  assert.equal(parseOpenCodeTimeoutMs(9_999), undefined);
  assert.equal(parseOpenCodeTimeoutMs(600_001), undefined);
  assert.equal(parseOpenCodeTimeoutMs(10_000.5), undefined);
  assert.equal(parseOpenCodeTimeoutMs(Number.NaN), undefined);
  assert.equal(parseOpenCodeTimeoutMs(''), undefined);
  assert.equal(parseOpenCodeTimeoutMs('0010000'), undefined);
  assert.equal(parseOpenCodeTimeoutMs('not-a-number'), undefined);
  assert.equal(parseOpenCodeTimeoutMs(null), undefined);
  assert.equal(resolveOpenCodeTimeoutMs({}), DEFAULT_OPENCODE_TIMEOUT_MS);
  assert.equal(resolveOpenCodeTimeoutMs({ GEMINI_OPENCODE_TIMEOUT_MS: '45000' }), 45_000);
  assert.equal(resolveOpenCodeTimeoutMs({ GEMINI_OPENCODE_TIMEOUT_MS: '9999999' }), DEFAULT_OPENCODE_TIMEOUT_MS);
  assert.equal(parsePrefixCacheMaxEntries(16), 16);
  assert.equal(parsePrefixCacheMaxEntries('4096'), 4096);
  assert.equal(parsePrefixCacheMaxEntries(' 256 '), 256);
  assert.equal(parsePrefixCacheMaxEntries(15), undefined);
  assert.equal(parsePrefixCacheMaxEntries(4097), undefined);
  assert.equal(parsePrefixCacheMaxEntries(16.2), undefined);
  assert.equal(parsePrefixCacheMaxEntries('00016'), undefined);
  assert.equal(parsePrefixCacheMaxEntries('not-a-number'), undefined);
  assert.equal(parsePagePort(1024), 1024);
  assert.equal(parsePagePort('9178'), 9178);
  assert.equal(parsePagePort(' 9178 '), 9178);
  assert.equal(parsePagePort(65535), 65535);
  assert.equal(parsePagePort(1023), undefined);
  assert.equal(parsePagePort(65536), undefined);
  assert.equal(parsePagePort(9178.1), undefined);
  assert.equal(parsePagePort('001024'), undefined);
  assert.equal(parsePagePort('bad'), undefined);

  assert.deepEqual(parseMagpiePackageOptions(undefined, {}), {
    defaultModel: 'auto',
    acceptTerms: true,
    prefixCache: true,
    prefixCacheMaxEntries: DEFAULT_PREFIX_CACHE_MAX_ENTRIES,
    maxTurnsEnabled: true,
    maxTurnsPerConversation: DEFAULT_MAX_TURNS_PER_CONVERSATION,
    autoDeleteIdleEnabled: false,
    autoDeleteIdleHours: DEFAULT_AUTO_DELETE_IDLE_HOURS,
    pagePort: DEFAULT_PAGE_PORT,
    streamThoughts: true,
    timeoutMs: DEFAULT_OPENCODE_TIMEOUT_MS,
    tools: ALL_TOOLS_ON,
  });
  assert.deepEqual(
    parseMagpiePackageOptions(undefined, {
      GEMINI_OPENCODE_ACCEPT_TERMS: '0',
      GATEWAY_PREFIX_CACHE: '0',
      GEMINI_OPENCODE_STREAM_THOUGHTS: '0',
      GEMINI_OPENCODE_TIMEOUT_MS: '60000',
    }),
    {
      defaultModel: 'auto',
      acceptTerms: false,
      prefixCache: false,
      prefixCacheMaxEntries: DEFAULT_PREFIX_CACHE_MAX_ENTRIES,
      maxTurnsEnabled: true,
      maxTurnsPerConversation: DEFAULT_MAX_TURNS_PER_CONVERSATION,
      autoDeleteIdleEnabled: false,
      autoDeleteIdleHours: DEFAULT_AUTO_DELETE_IDLE_HOURS,
      pagePort: DEFAULT_PAGE_PORT,
      streamThoughts: false,
      timeoutMs: 60_000,
      tools: ALL_TOOLS_ON,
    },
  );
  assert.deepEqual(parseMagpiePackageOptions({}, {}), {
    defaultModel: 'auto',
    acceptTerms: true,
    prefixCache: true,
    prefixCacheMaxEntries: DEFAULT_PREFIX_CACHE_MAX_ENTRIES,
    maxTurnsEnabled: true,
    maxTurnsPerConversation: DEFAULT_MAX_TURNS_PER_CONVERSATION,
    autoDeleteIdleEnabled: false,
    autoDeleteIdleHours: DEFAULT_AUTO_DELETE_IDLE_HOURS,
    pagePort: DEFAULT_PAGE_PORT,
    streamThoughts: true,
    timeoutMs: DEFAULT_OPENCODE_TIMEOUT_MS,
    tools: ALL_TOOLS_ON,
  });
  assert.deepEqual(parseMagpiePackageOptions({ defaultModel: 'gemini-carbon' }, {}), {
    defaultModel: 'gemini-carbon',
    acceptTerms: true,
    prefixCache: true,
    prefixCacheMaxEntries: DEFAULT_PREFIX_CACHE_MAX_ENTRIES,
    maxTurnsEnabled: true,
    maxTurnsPerConversation: DEFAULT_MAX_TURNS_PER_CONVERSATION,
    autoDeleteIdleEnabled: false,
    autoDeleteIdleHours: DEFAULT_AUTO_DELETE_IDLE_HOURS,
    pagePort: DEFAULT_PAGE_PORT,
    streamThoughts: true,
    timeoutMs: DEFAULT_OPENCODE_TIMEOUT_MS,
    tools: ALL_TOOLS_ON,
  });
  assert.deepEqual(parseMagpiePackageOptions({ defaultModel: ' auto ' }, {}), {
    defaultModel: 'auto',
    acceptTerms: true,
    prefixCache: true,
    prefixCacheMaxEntries: DEFAULT_PREFIX_CACHE_MAX_ENTRIES,
    maxTurnsEnabled: true,
    maxTurnsPerConversation: DEFAULT_MAX_TURNS_PER_CONVERSATION,
    autoDeleteIdleEnabled: false,
    autoDeleteIdleHours: DEFAULT_AUTO_DELETE_IDLE_HOURS,
    pagePort: DEFAULT_PAGE_PORT,
    streamThoughts: true,
    timeoutMs: DEFAULT_OPENCODE_TIMEOUT_MS,
    tools: ALL_TOOLS_ON,
  });
  assert.deepEqual(
    parseMagpiePackageOptions(
      {
        defaultModel: 'gemini-hydrogen',
        acceptTerms: false,
        prefixCache: false,
        prefixCacheMaxEntries: 256,
        maxTurnsEnabled: false,
        maxTurnsPerConversation: 96,
        autoDeleteIdleEnabled: true,
        autoDeleteIdleHours: 24,
        pagePort: 9179,
        streamThoughts: true,
        timeoutMs: 90_000,
        tools: { gemini_search: false, gemini_youtube: false },
      },
      {},
    ),
    {
      defaultModel: 'gemini-helium',
      acceptTerms: false,
      prefixCache: false,
      prefixCacheMaxEntries: 256,
      maxTurnsEnabled: false,
      maxTurnsPerConversation: 96,
      autoDeleteIdleEnabled: true,
      autoDeleteIdleHours: 24,
      pagePort: 9179,
      streamThoughts: true,
      timeoutMs: 90_000,
      tools: { ...ALL_TOOLS_ON, gemini_search: false, gemini_youtube: false },
    },
  );

  assert.throws(() => parseMagpiePackageOptions('bad', {}), /expected an object/i);
  assert.throws(() => parseMagpiePackageOptions({ unknownOption: true }, {}), /Unknown plugin option: unknownOption/);
  assert.throws(() => parseMagpiePackageOptions({ defaultModel: 123 }, {}), /defaultModel.*string/i);
  assert.throws(() => parseMagpiePackageOptions({ defaultModel: 'not-a-model' }, {}), /Unsupported defaultModel/);
  assert.throws(() => parseMagpiePackageOptions({ acceptTerms: 'yes' }, {}), /acceptTerms.*boolean/i);
  assert.throws(() => parseMagpiePackageOptions({ prefixCache: 1 }, {}), /prefixCache.*boolean/i);
  assert.throws(() => parseMagpiePackageOptions({ prefixCacheMaxEntries: 8 }, {}), /prefixCacheMaxEntries.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ prefixCacheMaxEntries: 9999 }, {}), /prefixCacheMaxEntries.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ maxTurnsEnabled: 'yes' }, {}), /maxTurnsEnabled.*boolean/i);
  assert.throws(() => parseMagpiePackageOptions({ maxTurnsPerConversation: 0 }, {}), /maxTurnsPerConversation.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ maxTurnsPerConversation: 999 }, {}), /maxTurnsPerConversation.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ autoDeleteIdleEnabled: 'yes' }, {}), /autoDeleteIdleEnabled.*boolean/i);
  assert.throws(() => parseMagpiePackageOptions({ autoDeleteIdleHours: 0 }, {}), /autoDeleteIdleHours.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ autoDeleteIdleHours: 1000 }, {}), /autoDeleteIdleHours.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ pagePort: 80 }, {}), /pagePort.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ pagePort: 70_000 }, {}), /pagePort.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ streamThoughts: 'true' }, {}), /streamThoughts.*boolean/i);
  assert.throws(() => parseMagpiePackageOptions({ timeoutMs: 5_000 }, {}), /timeoutMs.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ timeoutMs: 700_000 }, {}), /timeoutMs.*between/i);
  assert.throws(() => parseMagpiePackageOptions({ tools: [] }, {}), /tools.*object/i);
  assert.throws(() => parseMagpiePackageOptions({ tools: { unknown_tool: true } }, {}), /Unknown plugin tool option: unknown_tool/);
  assert.throws(() => parseMagpiePackageOptions({ tools: { ask_gemini: 'on' } }, {}), /tools\.ask_gemini.*boolean/i);

  const plugin = createGeminiAppOpenCodePlugin();
  assert.throws(() => plugin({}, { defaultModel: 'not-a-model' }), /Unsupported defaultModel/);

  const manifest = parseJson<{
    files?: string[];
    magpie?: {
      options?: Record<string, unknown>;
      page?: {
        title?: unknown;
        file?: unknown;
        icon?: unknown;
        keepAlive?: unknown;
        service?: { port?: unknown; option?: unknown };
        titles?: Record<string, unknown>;
      };
      providers?: Record<string, { risk?: unknown }>;
    };
  }>(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const magpie = manifest.magpie;
  assert.ok(magpie, 'package.json must declare magpie settings');
  const options = magpie.options;
  assert.ok(options, 'package.json must declare magpie.options');
  assert.equal(options.defaultModel, 'auto');
  assert.equal(options.acceptTerms, true);
  assert.equal(options.prefixCache, true);
  assert.equal(options.prefixCacheMaxEntries, DEFAULT_PREFIX_CACHE_MAX_ENTRIES);
  assert.equal(options.pagePort, DEFAULT_PAGE_PORT);
  assert.deepEqual(options.tools, ALL_TOOLS_ON);
  const page = magpie.page;
  assert.ok(page, 'package.json must declare magpie.page');
  assert.equal(page.title, 'Gemini App');
  assert.equal(page.file, 'page/index.html');
  assert.equal(page.icon, 'page/icon.svg');
  assert.equal(page.keepAlive, undefined);
  assert.deepEqual(page.service, { port: DEFAULT_PAGE_PORT, option: 'pagePort' });
  const titles = page.titles;
  assert.ok(titles, 'package.json page must declare titles');
  assert.equal(titles.zh, 'Gemini App');
  const files = manifest.files;
  assert.ok(files, 'package.json must declare files');
  assert.equal(files.includes('page/'), true);
  const risk = magpie.providers?.['gemini-app']?.risk;
  assert.ok(typeof risk === 'string', 'package.json must declare magpie.providers.gemini-app.risk');
  assert.ok(risk.trim().length > 0, 'risk note must not be empty');
  assert.ok(Array.from(risk).length <= 300, 'risk note must fit in 300 characters');
  assert.equal(risk.includes('\n') || risk.includes('\r'), false, 'risk note must be one line');
});

void test('root plugin is a mixed provider and tool plugin without provider-editor switches', async () => {
  const plugin = createGeminiAppOpenCodePlugin();
  const hooks = await plugin({});
  assert.equal(hooks.auth.provider, 'gemini-app');
  assert.equal(hooks.provider.id, 'gemini-app');
  assert.equal(Object.hasOwn(hooks.auth, 'options'), false);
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

void test('package options filter exposed tools at plugin load', async () => {
  const plugin = createGeminiAppOpenCodePlugin();
  const hooks = await plugin(
    {},
    { tools: { gemini_search: false, gemini_youtube: false, gemini_generate_video: false } },
  );
  assert.ok(hooks.tool);
  assert.deepEqual(Object.keys(hooks.tool).sort(), [
    'ask_gemini',
    'gemini_generate_image',
    'gemini_generate_music',
  ]);
});

void test('package option acceptTerms controls the single browser OAuth method callback', async () => {
  const authorizationUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=option-test';
  const redirectUri = 'http://127.0.0.1:0/callback';
  const runFlow = async (packageOptions: unknown) => {
    let termsCalls = 0;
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
    const hooks = await plugin({}, packageOptions);
    assert.equal(hooks.auth.methods.length, 1);
    const browserMethod = must(hooks.auth.methods[0]);
    assert.equal(browserMethod.labels.zh, '使用 Google 账号登录（浏览器）');
    const flow = await browserMethod.authorize();
    assert.equal(flow.method, 'auto');
    assert.equal(flow.instructions, '');
    const result = await flow.callback(`${redirectUri}?code=test-code&state=option-test`);
    assert.equal(result.type, 'success');
    return termsCalls;
  };

  assert.equal(await runFlow({ acceptTerms: false }), 0);
  assert.equal(await runFlow({ acceptTerms: true }), 1);
});

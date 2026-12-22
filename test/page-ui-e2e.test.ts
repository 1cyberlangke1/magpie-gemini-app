import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Frame, type Page } from 'playwright-core';
import { lengthDelimited as m } from '../native-wire/protobuf.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { startPageServer, type RunningPageServer } from '../extensions/opencode/page-server.ts';
import { ContinuationCache } from '../src/gateway/continuation-cache.ts';
import { asParam } from './gateway-fixture-types.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asyncFromSync, must, runAsync } from './strict-helpers.ts';

const PAGE_DIR = fileURLToPath(new URL('../page', import.meta.url));

const contFrame = (convId: string, token = 'tok_ui_e2e_1') =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, 'utf8')),
    m(2, Buffer.from(token, 'utf8')),
  ])));

interface SavedOptionsView {
  defaultModel?: string;
  acceptTerms?: boolean;
  prefixCache?: boolean;
  prefixCacheMaxEntries?: number;
  maxTurnsEnabled?: boolean;
  maxTurnsPerConversation?: number;
  autoDeleteIdleEnabled?: boolean;
  autoDeleteIdleHours?: number;
  pagePort?: number;
  streamThoughts?: boolean;
  timeoutMs?: number;
  tools?: Record<string, boolean>;
}

// 输入：当前操作系统；输出：本机可用的 Chromium/Edge/Chrome 可执行路径（跨 Windows/macOS/Linux）。
function findChromiumExecutable(): string | null {
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : [
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome',
            '/usr/bin/microsoft-edge',
          ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const SANDBOX_BRIDGE_JS = `(() => {
  if (window.magpie) return;
  const waiting = new Map();
  let next = 0;
  const themed = [];
  const watched = [];
  function call(method, params) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      window.parent.postMessage({ magpie: 1, id, method, params }, '*');
    });
  }
  function paint(theme) {
    if (!theme || typeof theme !== 'object') return;
    const root = document.documentElement;
    root.dataset.theme = theme.dark ? 'dark' : 'light';
    root.lang = theme.lang || 'zh';
    for (const [k, v] of Object.entries(theme.tokens || {})) {
      root.style.setProperty('--magpie-' + k, String(v));
    }
  }
  addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    const m = e.data;
    if (!m || m.magpie !== 1) return;
    if (m.event === 'theme') {
      api.theme = m.data;
      paint(m.data);
      for (const fn of themed) { try { fn(m.data); } catch {} }
      return;
    }
    if (m.event === 'visibility') {
      api.visible = Boolean(m.data && m.data.visible);
      for (const fn of watched) { try { fn(api.visible); } catch {} }
      return;
    }
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error) w.reject(new Error(m.error));
    else w.resolve(m.result);
  });
  const api = {
    theme: null,
    context: {},
    visible: true,
    onTheme(fn) { themed.push(fn); },
    onVisibility(fn) { watched.push(fn); },
    options: {
      get: () => call('options.get'),
      set: (options) => call('options.set', { options }),
    },
    copy: (text) => call('text.copy', { text }),
  };
  api.ready = call('hello').then(({ context, visible, ...theme }) => {
    api.theme = theme;
    if (visible === false) api.visible = false;
    api.context = context || {};
    paint(theme);
    return theme;
  });
  window.magpie = api;
})();
`;

const MIME_MAP: Readonly<Record<string, string>> = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'icon.svg': 'image/svg+xml',
};

interface MockMagpieHost {
  readonly url: string;
  readonly htmlRequestCount: () => number;
  setPagePort: (port: number) => void;
  setExtraOptions: (extra: Record<string, unknown>) => void;
  setOnOptionsSet: (hook: (() => Promise<void>) | null) => void;
  close: () => Promise<void>;
}

// 输入：初始 pagePort；输出：1:1 复刻 Magpie pluginpage.go 沙盒 CSP、postMessage 与 options.set 停止宿主的模拟服务。
async function startMockMagpieHost(initialPagePort: number): Promise<MockMagpieHost> {
  const token = 'e2e00000000000000000000000000001';
  const prefix = `/_magpie/plugin/${token}/`;
  let currentPagePort = initialPagePort;
  let extraOptions: Record<string, unknown> = {};
  let htmlRequests = 0;
  let onOptionsSetHook: (() => Promise<void>) | null = null;

  const buildHostHtml = () => {
    const initialOptionsJson = JSON.stringify({
      defaultModel: 'auto',
      acceptTerms: true,
      prefixCache: true,
      prefixCacheMaxEntries: 512,
      maxTurnsEnabled: true,
      maxTurnsPerConversation: 72,
      autoDeleteIdleEnabled: false,
      autoDeleteIdleHours: 48,
      pagePort: currentPagePort,
      tools: {
        ask_gemini: true,
        gemini_search: true,
        gemini_generate_image: true,
        gemini_generate_music: true,
        gemini_generate_video: true,
        gemini_youtube: true,
      },
      ...extraOptions,
    });
    return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Mock Magpie Host</title></head>
<body style="margin:0">
<iframe id="plugin-frame" sandbox="allow-scripts" src="${prefix}index.html" style="width:100vw;height:100vh;border:0"></iframe>
<script>
  window.__magpieSavedOptions = null;
  window.__magpieCopied = [];
  let storedOptions = ${initialOptionsJson};
  const frame = document.getElementById('plugin-frame');
  window.__magpieSendVisibility = (visible) => {
    frame.contentWindow.postMessage({ magpie: 1, event: 'visibility', data: { visible: Boolean(visible) } }, '*');
  };
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || m.magpie !== 1 || typeof m.method !== 'string') return;
    const reply = (result) => {
      e.source.postMessage({ magpie: 1, id: m.id, result }, '*');
    };
    if (m.method === 'hello') {
      reply({
        dark: false,
        lang: 'zh',
        visible: true,
        context: {},
        tokens: {
          bg: '#ffffff',
          card: '#ffffff',
          pane: '#f6f6f7',
          fg: '#111827',
          'fg-2': '#374151',
          muted: '#6b7280',
          faint: '#9ca3af',
          line: '#e5e7eb',
          accent: '#2563eb',
          'accent-soft': 'rgba(37, 99, 235, 0.12)',
          'accent-fg': '#ffffff',
          green: '#16a34a',
          red: '#dc2626',
          amber: '#d97706',
        },
      });
      return;
    }
    if (m.method === 'options.get') {
      reply(storedOptions);
      return;
    }
    if (m.method === 'options.set') {
      storedOptions = m.params.options;
      window.__magpieSavedOptions = storedOptions;
      fetch('/_test/options-set', { method: 'POST' })
        .catch(() => {})
        .finally(() => { reply(storedOptions); });
      return;
    }
    if (m.method === 'text.copy') {
      window.__magpieCopied.push(m.params.text);
      reply({ ok: true });
      return;
    }
    reply(null);
  });
</script>
</body>
</html>`;
  };

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0] ?? '/';
    if (urlPath === '/_test/options-set' && req.method === 'POST') {
      Promise.resolve(onOptionsSetHook?.())
        .catch(() => {})
        .finally(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        });
      return;
    }
    if (urlPath === '/host') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildHostHtml());
      return;
    }
    if (urlPath.startsWith(prefix)) {
      const rel = urlPath.slice(prefix.length);
      if (rel === 'index.html') htmlRequests += 1;
      const csp =
        "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:";
      if (rel === '_magpie/bridge.js') {
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Security-Policy': csp,
        });
        res.end(SANDBOX_BRIDGE_JS);
        return;
      }
      const mime = MIME_MAP[rel];
      if (!mime) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      fs.readFile(path.join(PAGE_DIR, rel), (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Security-Policy': csp,
          'Cache-Control': 'no-store',
        });
        res.end(data);
      });
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(addr.port)}/host`,
    htmlRequestCount: () => htmlRequests,
    setPagePort: (port: number) => {
      currentPagePort = port;
    },
    setExtraOptions: (extra: Record<string, unknown>) => {
      extraOptions = { ...extra };
    },
    setOnOptionsSet: (hook: (() => Promise<void>) | null) => {
      onOptionsSetHook = hook;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(predicate(), true);
}

async function waitForText(frame: Frame, selector: string, expected: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: string | null = null;
  while (Date.now() < deadline) {
    try {
      last = await frame.textContent(selector);
      if (last === expected) return;
    } catch {
      // Frame may still be navigating.
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(last, expected);
}

async function getPluginFrame(page: Page): Promise<Frame> {
  const handle = await page.waitForSelector('#plugin-frame');
  const frame = await handle.contentFrame();
  assert.ok(frame, 'expected plugin iframe');
  return frame;
}

// 等待 iframe 加载完成且异步 options.get() + apply() 已落盘（#accept-terms 初始未勾选，apply 后变为 checked）。
async function waitForSettingsReady(frame: Frame): Promise<void> {
  await frame.waitForLoadState('load');
  await frame.waitForSelector('#settings-form');
  await frame.waitForSelector('#tools-list input');
  await frame.waitForSelector('#accept-terms:checked');
}

const CHROMIUM_PATH = findChromiumExecutable();

void describe(
  'Browser UI E2E (Magpie sandbox iframe)',
  { skip: CHROMIUM_PATH ? false : 'No local Chromium/Edge/Chrome executable found' },
  () => {
    let mockHost!: Awaited<ReturnType<typeof startMockMagpieHost>>;
    let browser!: Browser;

    const openPage = () => browser.newPage({ viewport: { width: 1280, height: 1200 } });

    before(async () => {
      mockHost = await startMockMagpieHost(9178);
      browser = await chromium.launch({
        executablePath: must(CHROMIUM_PATH),
        headless: true,
        args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check'],
      });
    });

    after(async () => {
      await browser.close();
      await mockHost.close();
    });

    // Scenario 1: Settings ("配置") tab works inside Magpie sandbox without touching 127.0.0.1.
    void test('settings tab edits, preset dropdown, alignment, and save without iframe reload', async () => {
      const page = await openPage();
      try {
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(mockHost.url, { waitUntil: 'domcontentloaded' });
        const frame = await getPluginFrame(page);
        await waitForSettingsReady(frame);
        assert.equal(await frame.textContent('#page-title'), 'Gemini App');
        assert.equal(await frame.isVisible('#panel-config'), true);
        assert.equal(await frame.isVisible('#panel-cache'), false);

        // Visual alignment check: LRU capacity combobox and pagePort input share width, right edge, height, and monospace font.
        const comboBox = must(await frame.locator('#prefix-cache-max-combo').boundingBox());
        const portBox = must(await frame.locator('#page-port').boundingBox());
        assert.ok(
          Math.abs(comboBox.width - portBox.width) <= 1,
          `expected matching widths (${String(comboBox.width)} vs ${String(portBox.width)})`,
        );
        assert.ok(
          Math.abs(comboBox.x - portBox.x) <= 1,
          `expected matching x alignment (${String(comboBox.x)} vs ${String(portBox.x)})`,
        );
        assert.ok(
          Math.abs(comboBox.height - portBox.height) <= 1,
          `expected matching heights (${String(comboBox.height)} vs ${String(portBox.height)})`,
        );
        const fonts = await frame.evaluate<readonly [string, string]>(
          "(() => [getComputedStyle(document.getElementById('prefix-cache-max')).fontFamily, getComputedStyle(document.getElementById('page-port')).fontFamily])()",
        );
        assert.equal(fonts[1], fonts[0]);

        // Edit & save settings (preset dropdown + custom LRU capacity + pagePort); saving on Magpie sandbox MUST NOT reload/navigate the sandboxed iframe.
        const htmlCountBeforeSave = mockHost.htmlRequestCount();
        await frame.selectOption('#default-model', 'gemini-carbon');
        await frame.click('#prefix-cache-max-toggle');
        await frame.waitForSelector('#prefix-cache-max-menu:not([hidden])');
        const presetTexts = await frame.locator('#prefix-cache-max-menu .combo-opt').allTextContents();
        assert.deepEqual(presetTexts, ['128', '256', '512', '1024']);
        await frame.click('#prefix-cache-max-menu .combo-opt[data-value="256"]');
        assert.equal(await frame.inputValue('#prefix-cache-max'), '256');
        assert.equal(await frame.isVisible('#prefix-cache-max-menu'), false);
        await frame.fill('#prefix-cache-max', '300');
        await frame.fill('#page-port', '9180');
        await frame.click('#save');
        await waitForText(frame, '#status', '已保存');
        assert.equal(mockHost.htmlRequestCount(), htmlCountBeforeSave);

        const saved = must(await page.evaluate<SavedOptionsView | null>('window.__magpieSavedOptions ?? null'));
        assert.equal(saved.defaultModel, 'gemini-carbon');
        assert.equal(saved.prefixCacheMaxEntries, 300);
        assert.equal(saved.pagePort, 9180);
        assert.deepEqual(Object.keys(saved).sort(), [
          'acceptTerms',
          'autoDeleteIdleEnabled',
          'autoDeleteIdleHours',
          'defaultModel',
          'maxTurnsEnabled',
          'maxTurnsPerConversation',
          'pagePort',
          'prefixCache',
          'prefixCacheMaxEntries',
          'streamThoughts',
          'tools',
        ]);
        assert.equal(saved.streamThoughts, true);
        assert.equal(await frame.getAttribute('#view-tabs', 'aria-label'), '视图');
        assert.equal(await frame.getAttribute('#prefix-cache-max-toggle', 'aria-label'), '预设');
        assert.deepEqual(pageErrors, []);
      } finally {
        await page.close();
      }
    });

    // Scenario 1b: Settings UI preserves streamThoughts and timeoutMs when originally present in plugins.json.
    void test('settings tab preserves streamThoughts and timeoutMs from plugins.json', async () => {
      mockHost.setExtraOptions({ streamThoughts: true, timeoutMs: 90_000 });
      const page = await openPage();
      try {
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(mockHost.url, { waitUntil: 'domcontentloaded' });
        const frame = await getPluginFrame(page);
        await waitForSettingsReady(frame);
        await frame.selectOption('#default-model', 'gemini-neon');
        await frame.click('#save');
        await waitForText(frame, '#status', '已保存');

        const saved = must(await page.evaluate<SavedOptionsView | null>('window.__magpieSavedOptions ?? null'));
        assert.equal(saved.defaultModel, 'gemini-neon');
        assert.equal(saved.streamThoughts, true);
        assert.equal(saved.timeoutMs, 90_000);
        assert.deepEqual(pageErrors, []);
      } finally {
        await page.close();
        mockHost.setExtraOptions({});
      }
    });

    // Scenario 2: Live plugin server + real OpenCode fetch turns -> real-time LRU blocks, copy, restart reconnect, and port-conflict guard.
    void test('live LRU SSE updates, visibility pause/resume, restart reconnect, and port-conflict guard', async () => {
      let readyServer: RunningPageServer | null = null;
      const plugin = createGeminiAppOpenCodePlugin(
        asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
          env: {},
          prefixCachePersist: false,
          startPageServer: true,
          pagePort: 0,
          onPageServerReady: (server: RunningPageServer) => {
            readyServer = server;
          },
          refreshNativeCredential: () => runAsync(() => ({ accessToken: 'a-ui', expiresInSeconds: 3600 })),
          fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
          decodeSubscription: () => ({ tier: 'pro' }),
          openTurn: (_token: string, opts: { continuation?: Buffer }) => {
            const isDelta = opts.continuation !== undefined;
            return {
              cancel() {},
              events: asyncFromSync(
                (function* () {
                  yield { type: 'frame', bytes: contFrame('c_ui_e2e_1', isDelta ? 'tok_ui_2' : 'tok_ui_1') };
                  yield {
                    type: 'frame',
                    bytes: makeFrame(isDelta ? 'UI Turn 2 reply' : 'UI Turn 1 reply', { convId: 'c_ui_e2e_1' }),
                  };
                  yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
                })(),
              ),
            };
          },
        }),
      );

      const hooks = await plugin({}, { prefixCacheMaxEntries: 64 });
      const liveServer = must<RunningPageServer>(readyServer);
      mockHost.setPagePort(liveServer.port);

      try {
        const page = await openPage();
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(mockHost.url, { waitUntil: 'domcontentloaded' });
        let frame = await getPluginFrame(page);
        await waitForSettingsReady(frame);

        // Zero overhead while on Settings tab.
        assert.equal(liveServer.subscriberCount(), 0);

        // Clicking Cache tab navigates iframe to live 127.0.0.1:<pagePort>/?tab=cache and opens SSE.
        await frame.click('#tab-cache');
        await waitUntil(() => liveServer.subscriberCount() === 1);

        frame = await getPluginFrame(page);
        await frame.waitForSelector('#panel-cache:not([hidden])');
        await waitForText(frame, '#cache-live-badge', '在线');
        assert.equal(await frame.textContent('#flow-mru'), '最热');
        assert.equal(await frame.textContent('#flow-lru'), '最冷');
        assert.equal(await frame.textContent('#cache-capacity'), '0 / 64');

        // Drive real Turn 1 (seed) + Turn 2 (hit) through plugin auth.loader.
        const loaded = await hooks.auth.loader(() =>
          runAsync(() => ({
            type: 'oauth',
            refresh: 'r-ui',
            access: 'a-ui',
            expires: Date.now() + 600_000,
            accountId: 'alice.e2e@gmail.com',
          })),
        );
        const turn1 = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-ui' },
          body: JSON.stringify({
            model: 'gemini-neon',
            stream: false,
            messages: [{ role: 'user', content: 'Hello UI E2E' }],
          }),
        });
        assert.equal(turn1.status, 200);
        await frame.waitForSelector('.lru-tile');
        assert.equal(await frame.textContent('#cache-capacity'), '1 / 64');
        assert.equal(await frame.textContent('.lru-tile-account'), 'alice.e2e@gmail.com');
        assert.equal(await frame.textContent('.lru-tile-model'), 'ui_e2e_1');
        assert.equal(await frame.textContent('.lru-tile-turns'), '×1');
        assert.match((await frame.textContent('#lru-legend')) ?? '', /alice\.e2e@gmail\.com \(1\)/);

        const turn2 = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-ui' },
          body: JSON.stringify({
            model: 'gemini-neon',
            stream: false,
            messages: [
              { role: 'user', content: 'Hello UI E2E' },
              { role: 'assistant', content: 'UI Turn 1 reply' },
              { role: 'user', content: 'Second turn' },
            ],
          }),
        });
        assert.equal(turn2.status, 200);
        await waitForText(frame, '.lru-tile-turns', '×2');
        assert.equal(await frame.textContent('#stat-hits'), '1');

        // Click LRU tile -> expand detail drawer -> copy convId -> verify Magpie bridge received it.
        await frame.click('.lru-tile');
        await frame.waitForSelector('#lru-detail:not([hidden])');
        assert.match((await frame.textContent('#lru-detail')) ?? '', /c_ui_e2e_1/);
        await frame.click('#lru-detail .copy-btn');
        await page.waitForFunction("(window.__magpieCopied ?? []).includes('c_ui_e2e_1')");

        // Switching back to Settings stays in-place (never redirects back to wails.localhost) and disconnects SSE immediately.
        await frame.click('#tab-config');
        await waitUntil(() => liveServer.subscriberCount() === 0);
        assert.equal(await frame.isVisible('#panel-config'), true);
        assert.equal(await frame.isVisible('#panel-cache'), false);

        // Re-entering Cache tab reconnects; Magpie visibility=false disconnects immediately.
        await frame.click('#tab-cache');
        await waitUntil(() => liveServer.subscriberCount() === 1);
        await page.evaluate('window.__magpieSendVisibility(false)');
        await waitUntil(() => liveServer.subscriberCount() === 0);
        await page.evaluate('window.__magpieSendVisibility(true)');
        await waitUntil(() => liveServer.subscriberCount() === 1);

        // Real Magpie RestartFor() behavior: saving on 127.0.0.1 kills the Bun host and does NOT auto-restart it until woken.
        const previousPort = liveServer.port;
        let activeServer: RunningPageServer | null = liveServer;
        mockHost.setOnOptionsSet(async () => {
          if (activeServer) {
            const s = activeServer;
            activeServer = null;
            await s.close();
          }
        });

        await frame.click('#tab-config');
        await waitUntil(() => liveServer.subscriberCount() === 0);
        await frame.fill('#prefix-cache-max', '1024');
        await frame.click('#save');
        await waitForText(
          frame,
          '#status',
          '已保存；宿主已按 Magpie 机制暂停，发起新对话或切换页面重开后恢复实时缓存',
          6_000,
        );
        assert.equal(activeServer, null);

        // Switching to Cache while host is still stopped MUST NOT show stale "1 / 64" — shows cleared "0 / 1024".
        await frame.click('#tab-cache');
        assert.equal(await frame.textContent('#cache-capacity'), '0 / 1024');
        assert.equal(await frame.locator('.lru-tile').count(), 0);

        // Once woken by a new request / host restart on the same port, EventSource reconnects automatically with 1024 capacity.
        let restartedServer: RunningPageServer | null = null;
        const restartedPlugin = createGeminiAppOpenCodePlugin(
          asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
            env: {},
            prefixCachePersist: false,
            startPageServer: true,
            pagePort: previousPort,
            onPageServerReady: (server: RunningPageServer) => {
              restartedServer = server;
            },
          }),
        );
        await restartedPlugin({}, { prefixCacheMaxEntries: 1024, pagePort: previousPort });
        const nextServer = must<RunningPageServer>(restartedServer);
        activeServer = nextServer;
        try {
          assert.equal(nextServer.port, previousPort);
          await waitUntil(() => nextServer.subscriberCount() === 1, 6_000);
          await waitForText(frame, '#cache-live-badge', '在线', 6_000);
          assert.equal(await frame.textContent('#cache-capacity'), '0 / 1024');

          // Runtime port change to an unreachable/occupied port MUST stay on Settings tab and show conflict notice.
          await frame.click('#tab-config');
          await frame.fill('#page-port', '1024');
          await frame.click('#save');
          await waitForText(
            frame,
            '#status',
            '端口 1024 暂未就绪或已被其他程序占用，发起新对话或重开本页后若仍无法连接请更换端口',
            6_000,
          );
          assert.equal(await frame.isVisible('#panel-config'), true);
        } finally {
          mockHost.setOnOptionsSet(null);
          await nextServer.close().catch(() => {});
        }

        assert.deepEqual(pageErrors, []);
        await page.close();
      } finally {
        await liveServer.close().catch(() => {});
      }
    });

    // Scenario 3: In-place tile/detail reconciliation preserves focus & copy feedback, short prefix hash renders verbatim, and formatBytes handles GB & negative values.
    void test('in-place tile/detail reconciliation preserves focus, copy feedback, and GB formatting', async () => {
        const cache = new ContinuationCache({ maxEntries: 32 });
        assert.equal(
          cache.commitSeed({
            owner: 'opencode',
            partition: 'gemini-neon:high',
            accountId: 'alice.e2e@gmail.com',
            nextPrefixHash: 'short-key-12345',
            convId: 'c_reconcile_1',
            contBytes: Buffer.from('opaque-1'),
            enabledEpoch: cache.epoch,
          }),
          true,
        );
        const lease = must(
          cache.acquireLease({
            owner: 'opencode',
            partition: 'gemini-neon:high',
            prefixHash: 'short-key-12345',
          }),
        );
        assert.equal(
          lease.commit({
            nextPrefixHash: 'short-key-12345',
            nextConvId: 'c_reconcile_1',
            nextContBytes: Buffer.from('opaque-2'),
            savedWireBytes: 2 * 1024 * 1024 * 1024,
          }),
          true,
        );

        const directServer = await startPageServer({
          cache,
          isPrefixCacheEnabled: () => true,
          port: 0,
          coalesceMs: 10,
        });
        mockHost.setPagePort(directServer.port);

        try {
          const page = await openPage();
          const pageErrors: string[] = [];
          page.on('pageerror', (err) => pageErrors.push(err.message));

          await page.goto(mockHost.url, { waitUntil: 'domcontentloaded' });
          let frame = await getPluginFrame(page);
          await waitForSettingsReady(frame);
          await frame.click('#tab-cache');
          await waitUntil(() => directServer.subscriberCount() === 1);

          frame = await getPluginFrame(page);
          await frame.waitForSelector('.lru-tile');
          assert.equal(await frame.textContent('#stat-saved'), '2.00 GB');

          // Click tile -> click copy -> focus tile -> mark DOM identity.
          await frame.click('.lru-tile');
          await frame.waitForSelector('#lru-detail:not([hidden])');
          await frame.click('#lru-detail .copy-btn');
          await waitForText(frame, '#lru-detail .copy-btn', '已复制');

          await frame.evaluate(`(() => {
            const tile = document.querySelector('.lru-tile[data-conv-id="c_reconcile_1"]');
            const copyBtn = document.querySelector('#lru-detail .copy-btn');
            if (tile) { tile.__keepTile = true; tile.focus(); }
            if (copyBtn) { copyBtn.__keepCopy = true; }
          })()`);

          // Trigger a live SSE update (seed a second entry so c_reconcile_1 shifts from #1 to #2).
          assert.equal(
            cache.commitSeed({
              owner: 'opencode',
              partition: 'gemini-carbon:high',
              accountId: 'bob.e2e@gmail.com',
              nextPrefixHash: 'short-key-67890',
              convId: 'c_reconcile_2',
              contBytes: Buffer.from('opaque-3'),
              enabledEpoch: cache.epoch,
            }),
            true,
          );
          await waitForText(frame, '#cache-capacity', '2 / 32');

          // Verify DOM node identity, keyboard focus, and copy button feedback were preserved in place.
          const preserved = await frame.evaluate<{
            tileKept: boolean;
            tileFocused: boolean;
            copyKept: boolean;
            copyText: string;
          }>(`(() => {
            const tile = document.querySelector('.lru-tile[data-conv-id="c_reconcile_1"]');
            const copyBtn = document.querySelector('#lru-detail .copy-btn');
            return {
              tileKept: Boolean(tile && tile.__keepTile === true),
              tileFocused: document.activeElement === tile,
              copyKept: Boolean(copyBtn && copyBtn.__keepCopy === true),
              copyText: copyBtn ? (copyBtn.textContent || '') : '',
            };
          })()`);
          assert.equal(preserved.tileKept, true);
          assert.equal(preserved.tileFocused, true);
          assert.equal(preserved.copyKept, true);
          assert.equal(preserved.copyText, '已复制');

          // Close detail drawer -> hides detail and clears .selected without removing tiles.
          await frame.click('#detail-close');
          assert.equal(await frame.isVisible('#lru-detail'), false);
          assert.equal(await frame.locator('.lru-tile.selected').count(), 0);
          assert.equal(await frame.locator('.lru-tile').count(), 2);

          assert.deepEqual(pageErrors, []);
          await page.close();
        } finally {
          await directServer.close().catch(() => {});
        }
    });

    // Scenario 4: Verify negative savedWireBytes clamps cleanly to "0 B" and short prefix hashes (<= 20 chars) render verbatim.
    void test('negative savedWireBytes clamps to 0 B and short prefix hashes render verbatim', async () => {
        const now = Date.now();
        const negativeServer = await startPageServer({
          cache: asParam<ContinuationCache>({
            snapshot: () => ({
              enabled: true,
              entries: 1,
              maxEntries: 16,
              hits: 0,
              seeds: 1,
              fallbacks: 0,
              savedWireBytes: -512,
            }),
            listEntries: () => [
              {
                key: 'short-key-12345',
                partition: 'gemini-neon:high',
                accountId: 'alice.e2e@gmail.com',
                convId: 'c_short_key_1',
                turns: 1,
                createdAt: now,
                lastUsedAt: now,
                leased: false,
              },
            ],
            subscribe: () => () => {},
          }),
          isPrefixCacheEnabled: () => true,
          port: 0,
        });
        mockHost.setPagePort(negativeServer.port);
        try {
          const page = await openPage();
          const pageErrors: string[] = [];
          page.on('pageerror', (err) => pageErrors.push(err.message));

          await page.goto(mockHost.url, { waitUntil: 'domcontentloaded' });
          let frame = await getPluginFrame(page);
          await waitForSettingsReady(frame);
          await frame.click('#tab-cache');
          await waitUntil(() => negativeServer.subscriberCount() === 1);

          frame = await getPluginFrame(page);
          await waitForText(frame, '#cache-capacity', '1 / 16');
          assert.equal(await frame.textContent('#stat-saved'), '0 B');
          await frame.click('.lru-tile');
          await frame.waitForSelector('#lru-detail:not([hidden])');
          const detailText = (await frame.textContent('#lru-detail')) ?? '';
          assert.match(detailText, /short-key-12345/);
          assert.equal(detailText.includes('short-key-12…'), false);
          assert.deepEqual(pageErrors, []);
          await page.close();
        } finally {
          await negativeServer.close().catch(() => {});
        }
    });
  },
);

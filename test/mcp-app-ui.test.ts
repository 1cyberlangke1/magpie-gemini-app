import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { deflateSync } from 'node:zlib';
import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { createMcpAuthManager, writeStoredCredential } from '../extensions/mcp/auth.ts';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.ts';
import { createMcpToolHandlers, MCP_TOOL_DEFINITIONS } from '../extensions/mcp/tools.ts';
import { createMcpServer } from '../extensions/mcp/server.ts';
import { runMcpCli } from '../extensions/mcp/cli.ts';
import {
  ACCOUNT_APP_I18N,
  ACCOUNT_APP_LOCALES,
  renderAccountAppHtml,
  resolveAccountAppLocale,
} from '../extensions/mcp/account-app.ts';
import { TINY_PNG, TINY_PNG_URL, TINY_GIF, TINY_GIF_URL } from './mcp-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";

test('MCP App UI (#31 Copy Link fallback, #32 manual Open vs Copy choice, #35 ToS UX & termsEvidence preservation)', async (t) => {
  // 1. Backend authManager.acceptTermsNow preserves termsEvidence (operation + rstCode) and reassures user sign-in stays active (#35)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tos-ev-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      type: 'oauth',
      owner: 'mcp-gemini-app',
      refresh: 'ref-tok',
      access: 'acc-tok',
      expires: Date.now() + 3_600_000,
    }),
    { mode: 0o600 },
  );
  const auth = createMcpAuthManager({
    authPath,
    acceptGoogleMainTerms: async () => {
      const err = Object.assign(new Error('TOS_STREAM_RESET'), {
        code: 'TOS_STREAM_RESET',
        termsEvidence: { operation: 'version', upstreamHttpStatus: null, grpcStatus: null, upstreamMessage: null, rstCode: 8 },
      });
      throw err;
    },
  });
  await assert.rejects(
    () => auth.acceptTermsNow({ expectedAccountEpoch: auth.status().accountEpoch }),
    (err) => {
      const fault = err as { code?: string; message?: string; termsEvidence?: { operation?: string; rstCode?: number } };
      assert.equal(fault.code, 'TOS_STREAM_RESET');
      assert.equal(fault.termsEvidence?.operation, 'version');
      assert.equal(fault.termsEvidence?.rstCode, 8);
      assert.match(fault.message!, /during version, rstCode=8/);
      assert.match(fault.message!, /sign-in is still active/i);
      return true;
    },
  );

  // 2. Execute renderAccountAppHtml() script in a lightweight DOM harness to test #31, #32, #35 interactively
  const vm = await import('node:vm');
  const { renderAccountAppHtml } = await import('../extensions/mcp/account-app.ts');
  const html = renderAccountAppHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'account-app HTML must contain inline script');

  const createHarness = ({ writeTextImpl, execCommandImpl, openLinkResult = {} }: { writeTextImpl?: (text: string) => Promise<void>; execCommandImpl?: (cmd: string) => boolean; openLinkResult?: Record<string, unknown> } = {}) => {
    type FakeListener = (ev: { target: FakeNode; preventDefault: () => void; [key: string]: unknown }) => unknown;
    class FakeNode {
      attrs = new Map<string, string>();
      children: Array<FakeNode | { nodeType: number; textContent: string }> = [];
      listeners = new Map<string, FakeListener[]>();
      parentNode: FakeNode | null = null;
      style = { setProperty: (_k: string, _v: string) => {} };
      value = '';
      className = '';
      disabled = false;
      checked = false;
      open = false;
      selected = false;
      focused = false;
      lang = '';
      scrollHeight = 0;
      tagName: string;
      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      set textContent(v: string) {
        this.children = v ? [{ nodeType: 3, textContent: String(v) }] : [];
      }
      get textContent() {
        return this.children.map((c) => c.textContent || '').join('');
      }
      setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); if (k === 'open') this.open = true; }
      getAttribute(k: string): string | null { return this.attrs.has(k) ? this.attrs.get(k) ?? null : null; }
      addEventListener(ev: string, fn: FakeListener) {
        const list = this.listeners.get(ev) || [];
        list.push(fn);
        this.listeners.set(ev, list);
      }
      async trigger(ev: string, eventObj: Record<string, unknown> = {}) {
        for (const fn of this.listeners.get(ev) || []) {
          await fn({ target: this, preventDefault() {}, ...eventObj });
        }
      }
      appendChild(child: FakeNode) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      insertBefore(child: FakeNode, ref: FakeNode) {
        child.parentNode = this;
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      }
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
      replaceWith(next: FakeNode) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        next.parentNode = this.parentNode;
        if (idx >= 0) this.parentNode.children[idx] = next;
        this.parentNode = null;
      }
      focus() { doc.activeElement = this; }
      select() { this.selected = true; }
      setSelectionRange() {}
      getBoundingClientRect() { return { width: 420, height: 300 }; }
      querySelector(sel: string): FakeNode | null { return this.querySelectorAll(sel)[0] ?? null; }
      querySelectorAll(sel: string): FakeNode[] {
        const out: FakeNode[] = [];
        const walk = (n: FakeNode) => {
          for (const c of n.children || []) {
            if (!(c instanceof FakeNode)) continue;
            const roleMatch = sel.match(/^\[data-role="([^"]+)"\]$/);
            if (roleMatch && c.getAttribute('data-role') === roleMatch[1]) out.push(c);
            else if (c.tagName.toLowerCase() === sel.toLowerCase()) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
    }

    const rootEl = new FakeNode('div');
    const bodyEl = new FakeNode('body');
    bodyEl.scrollHeight = 300;
    bodyEl.appendChild(rootEl);
    const docEl = new FakeNode('html');
    const doc = {
      documentElement: docEl,
      body: bodyEl,
      activeElement: null as FakeNode | null,
      getElementById: (id: string) => (id === 'root' ? rootEl : null),
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (t: string) => ({ nodeType: 3, textContent: String(t) }),
      execCommand: execCommandImpl,
    };

    const windowListeners = new Map<string, Array<(ev?: { source?: unknown; origin?: string; data?: unknown }) => void>>();
    interface PostedPayload { method?: string; id?: string | number; params?: { arguments?: Record<string, unknown>; url?: string } }
    const posted: PostedPayload[] = [];
    let toolHandler: ((params: { arguments?: Record<string, unknown> }) => unknown) | null = null;
    const parentObj = {
      postMessage(payload: PostedPayload) {
        posted.push(payload);
        if (payload.method === 'ui/initialize') {
          queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: { hostContext: {} } }));
        } else if (payload.method === 'ui/open-link') {
          queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: openLinkResult }));
        } else if (payload.method === 'tools/call' && toolHandler) {
          Promise.resolve(toolHandler(payload.params!)).then((result) => {
            dispatchMessage({ jsonrpc: '2.0', id: payload.id, result });
          });
        }
      },
    };
    const dispatchMessage = (data: unknown) => {
      for (const fn of windowListeners.get('message') || []) {
        fn({ source: parentObj, origin: 'https://host.local', data });
      }
    };
    const ctx = {
      document: doc,
      window: {
        parent: parentObj,
        addEventListener(ev: string, fn: (ev?: { source?: unknown; origin?: string; data?: unknown }) => void) {
          const list = windowListeners.get(ev) || [];
          list.push(fn);
          windowListeners.set(ev, list);
        },
      },
      navigator: writeTextImpl ? { clipboard: { writeText: writeTextImpl } } : {},
      URL,
      setTimeout,
      clearTimeout,
      crypto: globalThis.crypto,
    };
    vm.runInNewContext(scriptMatch[1]!, ctx);
    return {
      rootEl,
      posted,
      setToolHandler: (fn: (params: { arguments?: Record<string, unknown> }) => unknown) => { toolHandler = fn; },
      sendNotification: (method: string, params: Record<string, unknown>) => dispatchMessage({ jsonrpc: '2.0', method, params }),
      teardown: () => {
        for (const fn of windowListeners.get('pagehide') || []) fn();
      },
    };
  };

  const TRUSTED_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc';
  const flush = () => new Promise((r) => setTimeout(r, 20));

  // Case A (#32 + #31 dual-failure -> manual-copy-url input persists across samePendingFlow poll and clears on cancel)
  const h1 = createHarness({
    writeTextImpl: async () => { throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' }); },
    execCommandImpl: () => false,
    openLinkResult: { isError: true },
  });
  t.after(() => h1.teardown());
  const pendingState = {
    signedIn: false,
    pendingLogin: { flowId: 'flow-1', state: 'pending', authorizationUrl: TRUSTED_AUTH_URL },
  };
  h1.setToolHandler((params) => {
    if (params.arguments?.action === 'login') return { structuredContent: pendingState };
    if (params.arguments?.action === 'poll') return { structuredContent: pendingState };
    if (params.arguments?.action === 'cancel_login') return { structuredContent: { signedIn: false, pendingLogin: null } };
    return { structuredContent: { signedIn: false } };
  });
  h1.sendNotification('ui/notifications/tool-result', { structuredContent: { signedIn: false } });
  await flush();

  const signInBtn = h1.rootEl.querySelectorAll('button').find((b) => b.textContent.includes('Sign in with Google'));
  assert.ok(signInBtn);
  await signInBtn.trigger('click');
  await flush();

  // #32: Sign in MUST NOT auto-call ui/open-link
  assert.equal(h1.posted.filter((p) => p.method === 'ui/open-link').length, 0, 'Sign in must not auto-open OS browser');

  // Explicit Open Google Sign-In DOES emit ui/open-link with trusted URL, and {isError: true} shows copy guidance
  const openBtn = h1.rootEl.querySelectorAll('button').find((b) => b.textContent === 'Open Google Sign-In');
  assert.ok(openBtn);
  await openBtn.trigger('click');
  await flush();
  const openCalls = h1.posted.filter((p) => p.method === 'ui/open-link');
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0]!.params!.url, TRUSTED_AUTH_URL);
  assert.match(h1.rootEl.querySelector('[data-role="banner"]')?.textContent || '', /Copy Link/i);

  // #31: Copy Link dual failure renders [data-role="manual-copy-url"] and persists across samePendingFlow poll
  const copyBtn = h1.rootEl.querySelector('[data-role="copy-link-btn"]');
  assert.ok(copyBtn);
  await copyBtn.trigger('click');
  await flush();
  const manualInput = h1.rootEl.querySelector('[data-role="manual-copy-url"]');
  assert.ok(manualInput, 'dual clipboard failure must mount readonly manual-copy-url input');
  assert.equal(manualInput.value, TRUSTED_AUTH_URL);
  assert.equal(manualInput.selected, true);

  // Simulate poll tick with identical pendingLogin: manual input element stays mounted (not destroyed)
  h1.sendNotification('ui/notifications/tool-result', { structuredContent: pendingState });
  await flush();
  assert.equal(h1.rootEl.querySelector('[data-role="manual-copy-url"]'), manualInput, 'manual copy input must persist across samePendingFlow polls');

  // Cancelling clears manual copy input
  const cancelBtn = h1.rootEl.querySelectorAll('button').find((b) => b.textContent === 'Cancel');
  await cancelBtn!.trigger('click');
  await flush();
  assert.equal(h1.rootEl.querySelector('[data-role="manual-copy-url"]'), null);

  // Case B (#31 execCommand fallback succeeds + #35 collapsed ToS troubleshooting when signedIn & termsAccepted=false)
  let execCopied = false;
  const h2 = createHarness({
    writeTextImpl: async () => { throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' }); },
    execCommandImpl: (cmd) => { if (cmd === 'copy') { execCopied = true; return true; } return false; },
  });
  t.after(() => h2.teardown());
  h2.sendNotification('ui/notifications/tool-result', { structuredContent: pendingState });
  await flush();
  const copyBtn2 = h2.rootEl.querySelector('[data-role="copy-link-btn"]');
  await copyBtn2!.trigger('click');
  await flush();
  assert.equal(execCopied, true);
  assert.equal(copyBtn2!.textContent, 'Copied');
  assert.equal(h2.rootEl.querySelector('[data-role="manual-copy-url"]'), null);

  // Signed-in account with termsAccepted: false renders collapsed <details data-role="terms-status">
  h2.sendNotification('ui/notifications/tool-result', {
    structuredContent: { signedIn: true, pendingLogin: null, accountEpoch: 1, accountEmail: 'u@example.com', termsAccepted: false, eligibleModels: ['gemini-neon'] },
  });
  await flush();
  const termsNode = h2.rootEl.querySelector('[data-role="terms-status"]');
  assert.equal(termsNode?.tagName, 'DETAILS', 'unconfirmed local terms receipt should be tucked into collapsible <details>');
  assert.equal(termsNode.open, false);
});

test('MCP App UI (#34 trilingual i18n: EN / zh-HK / zh-CN, hostContext.locale, manual pin, live banner, DOM preservation, zero localStorage)', async (t) => {
  // 1. Dictionary parity & placeholder parity across en / zh-HK / zh-CN
  const keys = Object.keys(ACCOUNT_APP_I18N);
  assert.ok(keys.length >= 60, `expected >= 60 i18n keys, got ${keys.length}`);
  const extractPlaceholders = (str: string) => [...new Set([...str.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!))].sort();
  for (const key of keys) {
    const entry: Record<string, string> = ACCOUNT_APP_I18N[key as keyof typeof ACCOUNT_APP_I18N];
    const enPlaceholders = extractPlaceholders(entry.en!);
    for (const loc of ACCOUNT_APP_LOCALES) {
      assert.equal(typeof entry[loc], 'string', `missing ${loc} for key "${key}"`);
      assert.ok(entry[loc]!.trim().length > 0, `empty ${loc} for key "${key}"`);
      assert.deepEqual(
        extractPlaceholders(entry[loc]!),
        enPlaceholders,
        `placeholder mismatch for key "${key}" (${loc})`,
      );
    }
  }

  // 2. BCP-47 locale resolution matrix (script wins over region, POSIX safe, strict fallback to en)
  const cases = [
    ['zh', 'zh-CN'],
    ['zh-CN', 'zh-CN'],
    ['zh_CN.UTF-8', 'zh-CN'],
    ['zh-SG', 'zh-CN'],
    ['zh-Hans', 'zh-CN'],
    ['zh-Hans-HK', 'zh-CN'],
    ['zh-Hans-US', 'zh-CN'],
    ['zh-HK', 'zh-HK'],
    ['zh_HK', 'zh-HK'],
    ['zh-TW', 'zh-HK'],
    ['zh-MO', 'zh-HK'],
    ['zh-Hant', 'zh-HK'],
    ['zh-Hant-CN', 'zh-HK'],
    ['zh-TW-u-ca-roc', 'zh-HK'],
    ['zh-Latn', 'en'],
    ['zh-MY', 'en'],
    ['en-US', 'en'],
    ['ja-JP', 'en'],
    ['', 'en'],
    [null, 'en'],
    [undefined, 'en'],
    [123, 'en'],
    ['!!!', 'en'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(resolveAccountAppLocale(input), expected, `resolveAccountAppLocale(${JSON.stringify(input)})`);
  }

  // 3. Lightweight DOM harness with throwing localStorage getter & navigator.language = 'zh-CN'
  const vm = await import('node:vm');
  const html = renderAccountAppHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'account-app HTML should contain inline script');

  type FakeTextNode2 = { nodeType: number; textContent: string; parentNode?: FakeNode | null };
  type FakeListener2 = (ev: { target: FakeNode; preventDefault: () => void; [key: string]: unknown }) => unknown;
  class FakeNode {
    attrs = new Map<string, string>();
    children: Array<FakeNode | string | FakeTextNode2> = [];
    listeners = new Map<string, FakeListener2[]>();
    className = '';
    value = '';
    checked = false;
    open = false;
    disabled = false;
    parentNode: FakeNode | null = null;
    style = { setProperty: () => {} };
    focused = false;
    lang = '';
    tagName: string;
    constructor(tag: string) {
      this.tagName = String(tag).toUpperCase();
    }
    setAttribute(k: string, v: unknown) {
      this.attrs.set(k, String(v));
      if (k === 'open') this.open = true;
    }
    getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
    addEventListener(ev: string, fn: FakeListener2) {
      const list = this.listeners.get(ev) || [];
      list.push(fn);
      this.listeners.set(ev, list);
    }
    appendChild(child: FakeNode | FakeTextNode2) {
      if (child && typeof child === 'object') child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child: FakeNode | FakeTextNode2, ref: FakeNode | string | FakeTextNode2) {
      if (child && typeof child === 'object') child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    replaceWith(next: FakeNode | FakeTextNode2) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) {
        next.parentNode = this.parentNode;
        this.parentNode.children[idx] = next;
      }
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    get textContent() {
      return this.children.map((c) => (typeof c === 'string' ? c : c.textContent || '')).join('');
    }
    set textContent(v: string) {
      this.children = v ? [{ nodeType: 3, textContent: String(v) }] : [];
    }
    focus() { this.focused = true; }
    select() {}
    getBoundingClientRect() { return { width: 400, height: 300 }; }
    querySelectorAll(sel: string): FakeNode[] {
      const out: FakeNode[] = [];
      const attrMatches = [...sel.matchAll(/\[([a-z0-9_-]+)="([^"]+)"\]/gi)];
      const tagOnly = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
      const matches = (node: FakeNode) => {
        if (tagOnly) return node.tagName === tagOnly;
        if (attrMatches.length) {
          return attrMatches.every(([, attr, val]) => node.getAttribute(attr!) === val);
        }
        return false;
      };
      const walk = (node: FakeNode) => {
        for (const c of node.children || []) {
          if (c instanceof FakeNode) {
            if (matches(c)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel: string): FakeNode | null { return this.querySelectorAll(sel)[0] ?? null; }
    async trigger(ev: string, extra: Record<string, unknown> = {}) {
      for (const fn of this.listeners.get(ev) || []) {
        await fn({ target: this, preventDefault() {}, ...extra });
      }
    }
  }

  const createI18nHarness = ({ initHostContext = {}, navigatorLanguage = 'zh-CN' }: { initHostContext?: Record<string, unknown>; navigatorLanguage?: string } = {}) => {
    const rootEl = new FakeNode('div');
    const docEl = new FakeNode('html');
    docEl.lang = 'en';
    const bodyEl = new FakeNode('body');
    const doc = {
      documentElement: docEl,
      body: bodyEl,
      getElementById: (id: string) => (id === 'root' ? rootEl : null),
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (txt: string) => ({ nodeType: 3, textContent: String(txt) }),
    };
    const windowListeners = new Map<string, Array<(ev?: { source?: unknown; origin?: string; data?: unknown }) => void>>();
    const parentObj = {
      postMessage(payload: { method?: string; id?: string | number }) {
        if (payload.method === 'ui/initialize') {
          queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: { hostContext: initHostContext } }));
        }
      },
    };
    const dispatchMessage = (data: unknown) => {
      for (const fn of windowListeners.get('message') || []) {
        fn({ source: parentObj, origin: 'https://host.local', data });
      }
    };
    const winObj = {
      parent: parentObj,
      addEventListener(ev: string, fn: (ev?: { source?: unknown; origin?: string; data?: unknown }) => void) {
        const list = windowListeners.get(ev) || [];
        list.push(fn);
        windowListeners.set(ev, list);
      },
    };
    Object.defineProperty(winObj, 'localStorage', {
      get() { throw new Error('SecurityError: sandboxed opaque origin'); },
    });
    const ctx = {
      document: doc,
      window: winObj,
      navigator: { language: navigatorLanguage, languages: [navigatorLanguage], clipboard: { writeText: async () => {} } },
      URL,
      setTimeout,
      clearTimeout,
      crypto: globalThis.crypto,
    };
    Object.defineProperty(ctx, 'localStorage', {
      get() { throw new Error('SecurityError: sandboxed opaque origin'); },
    });
    vm.runInNewContext(scriptMatch[1]!, ctx);
    return {
      rootEl,
      docEl,
      sendNotification: (method: string, params: Record<string, unknown>) => dispatchMessage({ jsonrpc: '2.0', method, params }),
      teardown: () => { for (const fn of windowListeners.get('pagehide') || []) fn(); },
    };
  };

  const flush = () => new Promise((r) => setTimeout(r, 20));
  const TRUSTED_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=i18n';

  // Case A: Missing hostContext.locale -> deterministic English default even with navigator.language = 'zh-CN'
  const hEn = createI18nHarness({ initHostContext: {}, navigatorLanguage: 'zh-CN' });
  t.after(() => hEn.teardown());
  hEn.sendNotification('ui/notifications/tool-result', { structuredContent: { signedIn: false } });
  await flush();
  assert.equal(hEn.docEl.lang, 'en');
  assert.match(hEn.rootEl.textContent, /Sign in with Google/);
  assert.equal(hEn.rootEl.querySelector('[data-role="lang-toggle"][data-lang="en"]')?.getAttribute('aria-pressed'), 'true');

  // Case B: ui/initialize hostContext.locale = 'zh-TW' -> Traditional Chinese (zh-HK) + partial theme update preserves locale
  const hZh = createI18nHarness({ initHostContext: { locale: 'zh-TW', theme: 'light' }, navigatorLanguage: 'en-US' });
  t.after(() => hZh.teardown());
  hZh.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      signedIn: false,
      pendingLogin: { flowId: 'flow-i18n', state: 'pending', authorizationUrl: TRUSTED_AUTH_URL },
    },
  });
  await flush();
  assert.equal(hZh.docEl.lang, 'zh-HK');
  assert.match(hZh.rootEl.textContent, /開啟 Google 登入/);

  // Theme-only host-context-changed (no `locale` key) must NOT reset locale to 'en'
  hZh.sendNotification('ui/notifications/host-context-changed', { theme: 'dark' });
  await flush();
  assert.equal(hZh.docEl.getAttribute('data-theme'), 'dark');
  assert.equal(hZh.docEl.lang, 'zh-HK');

  // Open pending callback <details>, type into input, trigger client banner (Copy Link), then switch to zh-CN via host-context-changed
  const pendingDetails = hZh.rootEl.querySelector('[data-role="pending-callback-details"]');
  assert.ok(pendingDetails);
  pendingDetails.open = true;
  await pendingDetails.trigger('toggle');
  const cbInput = pendingDetails.querySelector('input');
  cbInput!.value = 'http://localhost:43123/callback?code=abc';
  await cbInput!.trigger('input');
  const copyBtn = hZh.rootEl.querySelector('[data-role="copy-link-btn"]');
  await copyBtn!.trigger('click');
  await flush();
  assert.match(hZh.rootEl.querySelector('[data-role="banner"]')?.textContent || '', /已複製登入連結/);

  hZh.sendNotification('ui/notifications/host-context-changed', { locale: 'zh-CN' });
  await flush();
  assert.equal(hZh.docEl.lang, 'zh-CN');
  assert.match(hZh.rootEl.textContent, /打开 Google 登录/);
  // Live banner re-translated to zh-CN, AND <details open> + callbackInput preserved!
  assert.match(hZh.rootEl.querySelector('[data-role="banner"]')?.textContent || '', /已复制登录链接/);
  const pendingDetailsAfter = hZh.rootEl.querySelector('[data-role="pending-callback-details"]');
  assert.equal(pendingDetailsAfter?.open, true);
  assert.equal(pendingDetailsAfter?.querySelector('input')?.value, 'http://localhost:43123/callback?code=abc');

  // Manual pin to zh-CN -> subsequent host-context-changed({ locale: 'en-US', theme: 'light' }) updates theme ONLY, keeps zh-CN!
  const zhCnBtn = hZh.rootEl.querySelector('[data-role="lang-toggle"][data-lang="zh-CN"]');
  await zhCnBtn!.trigger('click');
  await flush();
  hZh.sendNotification('ui/notifications/host-context-changed', { locale: 'en-US', theme: 'light' });
  await flush();
  assert.equal(hZh.docEl.lang, 'zh-CN', 'manual pin must survive host locale changes');
  assert.equal(hZh.docEl.getAttribute('data-theme'), 'light', 'manual pin must still allow host theme updates');

  // Server-returned errorMessage stays verbatim when toggling language manually to EN
  hZh.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      signedIn: true,
      pendingLogin: null,
      accountEpoch: 2,
      accountEmail: 'u@example.com',
      tierConfirmed: true,
      subscriptionTier: 'plus',
      tierLabel: 'Google AI Plus',
      termsAccepted: false,
      eligibleModels: ['gemini-hydrogen'],
      errorMessage: 'Upstream HTTP 503 raw server error',
    },
  });
  await flush();
  const modelsDetails = hZh.rootEl.querySelector('[data-role="models-details"]');
  modelsDetails!.open = true;
  await modelsDetails!.trigger('toggle');
  const termsDetails = hZh.rootEl.querySelector('[data-role="terms-status"]');
  termsDetails!.open = true;
  await termsDetails!.trigger('toggle');

  const enBtn = hZh.rootEl.querySelector('[data-role="lang-toggle"][data-lang="en"]');
  await enBtn!.trigger('click');
  await flush();
  assert.equal(hZh.docEl.lang, 'en');
  assert.equal(hZh.rootEl.querySelector('[data-role="banner"]')?.textContent, 'Upstream HTTP 503 raw server error');
  assert.equal(hZh.rootEl.querySelector('[data-role="models-details"]')?.open, true);
  assert.equal(hZh.rootEl.querySelector('[data-role="terms-status"]')?.open, true);
  assert.equal(hZh.rootEl.querySelector('[data-role="lang-toggle"][data-lang="en"]')?.focused, true);
});

test('Quota ordering stays deterministic (Current usage -> Weekly limit) across MCP tools, formatQuotaDisplay, and MCP App UI with silent auto-refresh', async (t) => {
  // 1. Backend tools + formatQuotaDisplay sort reversed upstream rows deterministically
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-quota-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authPath = path.join(dir, 'auth.json');
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-order',
    access: 'tok-quota-order',
    expires: Date.now() + 3_600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'quota@example.com',
  });
  let fetchCount = 0;
  const auth = createMcpAuthManager({ authPath, env: {} });
  t.after(() => auth.dispose());
  const handlers = asParam<{ callTool: (name: string, args: Record<string, unknown>) => Promise<{ structuredContent?: { quotaRows?: Array<{ label: string }> }; content: Array<{ text: string }> }> }>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: auth,
    fetchGoogleUsageInfo: async () => {
      fetchCount++;
      return { payload: Buffer.from(`mock-${fetchCount}`) };
    },
    decodeUsageInfo: () => ({
      // Alternate upstream row order on every fetch to simulate Google's nondeterministic GetUsageInfo ordering
      usageRows: fetchCount % 2 === 1
        ? [
            { label: 'Weekly limit', providerPercent: 40, providerTimestamp: '2026-12-20T00:00:00Z' },
            { label: 'Bonus bucket', providerPercent: 10, providerTimestamp: null },
            { label: 'Current usage', providerPercent: 15, providerTimestamp: '2026-12-16T08:00:00Z' },
          ]
        : [
            { label: 'Current usage', providerPercent: 18, providerTimestamp: '2026-12-16T08:00:00Z' },
            { label: 'Weekly limit', providerPercent: 42, providerTimestamp: '2026-12-20T00:00:00Z' },
            { label: 'Bonus bucket', providerPercent: 10, providerTimestamp: null },
          ],
    }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('sub') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })));

  const q1 = await handlers.callTool('gemini_quota', {});
  assert.deepEqual(
    q1.structuredContent!.quotaRows!.map((r) => r.label),
    ['Current usage', 'Weekly limit', 'Bonus bucket'],
  );
  const idxCurrent1 = q1.content[0]!.text.indexOf('Current usage');
  const idxWeekly1 = q1.content[0]!.text.indexOf('Weekly limit');
  assert.ok(idxCurrent1 > 0 && idxWeekly1 > idxCurrent1, 'text output must place Current usage before Weekly limit');

  const q2 = await handlers.callTool('gemini_quota', {});
  assert.deepEqual(
    q2.structuredContent!.quotaRows!.map((r) => r.label),
    ['Current usage', 'Weekly limit', 'Bonus bucket'],
  );

  // 2. MCP App UI defensively sorts reversed quotaRows AND runs silent auto-refresh (5m periodic + >60s resume)
  const vm = await import('node:vm');
  const html = renderAccountAppHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  class FakeEl {
    attributes = new Map<string, string>();
    children: FakeEl[] = [];
    listeners = new Map<string, Array<(ev: unknown) => void>>();
    _text = '';
    className = '';
    style = { setProperty: (_k: string, _v: string) => {} };
    scrollWidth = 400;
    scrollHeight = 600;
    tagName: string;
    constructor(tag?: string) {
      this.tagName = String(tag || 'DIV').toUpperCase();
    }
    getBoundingClientRect() { return { width: 400, height: 600 }; }
    setAttribute(k: string, v: unknown) { this.attributes.set(k, String(v)); }
    getAttribute(k: string): string | null { return this.attributes.has(k) ? this.attributes.get(k) ?? null : null; }
    appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
    addEventListener(type: string, fn: (ev: unknown) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type)!.push(fn);
    }
    set innerHTML(v: string) { if (v === '') this.children = []; }
    get textContent(): string { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
    set textContent(v: string) { this.children = []; this._text = String(v); }
    querySelectorAll(sel: string): FakeEl[] {
      const out: FakeEl[] = [];
      const walk = (node: FakeEl) => {
        for (const c of node.children || []) {
          if (sel === '.quota-label' && String(c.className || '').split(/\s+/).includes('quota-label')) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  let fakeNow = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; runAt: number }>();
  const fakeSetTimeout = (fn: () => void, ms?: number): number => {
    const id = nextTimerId++;
    timers.set(id, { fn, runAt: fakeNow + Math.max(0, Number(ms) || 0) });
    return id;
  };
  const fakeClearTimeout = (id: number) => { timers.delete(id); };
  const flushMicrotasks = () => new Promise((r) => setImmediate(r));
  const advanceTime = async (deltaMs: number) => {
    fakeNow += deltaMs;
    for (let guard = 0; guard < 20; guard++) {
      const due = [...timers.entries()].filter(([, t]) => t.runAt <= fakeNow).sort((a, b) => a[1].runAt - b[1].runAt);
      if (!due.length) break;
      const [id, tObj] = due[0]!;
      timers.delete(id);
      tObj.fn();
      await flushMicrotasks();
    }
  };

  const docListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const rootEl = new FakeEl('div');
  const docEl = new FakeEl('html');
  let docHidden = false;
  const refreshCalls: number[] = [];

  const documentMock = {
    documentElement: docEl,
    body: new FakeEl('body'),
    get hidden() { return docHidden; },
    getElementById: (id: string) => (id === 'root' ? rootEl : null),
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (txt: string) => ({ textContent: String(txt), children: [] as FakeEl[] }),
    addEventListener: (type: string, fn: (ev?: unknown) => void) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev?: unknown) => void) => { docListeners.get(type)?.delete(fn); },
  };
  const dispatchHostMessage = (data: unknown) => {
    for (const fn of winListeners.get('message') || []) {
      fn({ source: windowMock.parent, origin: 'https://host.local', data });
    }
  };
  const windowMock = {
    document: documentMock,
    parent: {
      postMessage: (msg: { method?: string; id?: string | number; params?: { name?: string; arguments?: { action?: string } } } | undefined) => {
        if (msg?.method === 'ui/initialize') {
          Promise.resolve().then(() => dispatchHostMessage({ jsonrpc: '2.0', id: msg.id, result: { hostContext: { locale: 'en' } } }));
        } else if (msg?.method === 'tools/call' && msg.params?.name === 'gemini_account_ui_action' && msg.params?.arguments?.action === 'refresh_quota') {
          refreshCalls.push(fakeNow);
          const n = refreshCalls.length;
          Promise.resolve().then(() => dispatchHostMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              structuredContent: {
                stateSeq: 10 + n,
                signedIn: true,
                accountEpoch: 1,
                accountEmail: 'quota@example.com',
                tierConfirmed: true,
                subscriptionTier: 'pro',
                tierLabel: 'Google AI Pro',
                termsAccepted: true,
                eligibleModels: ['gemini-neon'],
                quotaIncluded: true,
                // Deliberately send reversed order back from server to prove UI defensive sort
                quotaRows: [
                  { label: 'Weekly limit', remainingPercent: 60 - n, usedPercent: 40 + n },
                  { label: 'Current usage', remainingPercent: 85 - n, usedPercent: 15 + n },
                ],
              },
            },
          }));
        }
      },
    },
    addEventListener: (type: string, fn: (ev?: unknown) => void) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev?: unknown) => void) => { winListeners.get(type)?.delete(fn); },
  };
  const FakeDate = class extends Date {
    static override now(): number { return fakeNow; }
  };

  vm.runInNewContext(scriptMatch[1]!, {
    window: windowMock,
    document: documentMock,
    navigator: { language: 'en-US' },
    Date: FakeDate,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    URL,
    Promise,
    Map,
    Set,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Error,
    Uint32Array,
  });
  await Promise.resolve();
  await Promise.resolve();

  // Initial signed-in snapshot with reversed quotaRows -> rendered as [Current usage, Weekly limit]
  dispatchHostMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        stateSeq: 1,
        signedIn: true,
        accountEpoch: 1,
        accountEmail: 'quota@example.com',
        tierConfirmed: true,
        subscriptionTier: 'pro',
        tierLabel: 'Google AI Pro',
        termsAccepted: true,
        eligibleModels: ['gemini-neon'],
        quotaIncluded: true,
        quotaRows: [
          { label: 'Weekly limit', remainingPercent: 60, usedPercent: 40 },
          { label: 'Current usage', remainingPercent: 85, usedPercent: 15 },
        ],
      },
    },
  });
  await flushMicrotasks();
  assert.deepEqual(rootEl.querySelectorAll('.quota-label').map((n) => n.textContent), ['Current usage', 'Weekly limit']);

  // Focus while fresh (<60s) -> must NOT auto-refresh
  fakeNow += 30_000;
  for (const fn of winListeners.get('focus') || []) fn();
  await flushMicrotasks();
  assert.equal(refreshCalls.length, 0);

  // Focus while stale (>=60s) -> triggers silent refresh_quota and keeps deterministic order
  fakeNow += 35_000;
  for (const fn of winListeners.get('focus') || []) fn();
  await flushMicrotasks();
  assert.equal(refreshCalls.length, 1);
  assert.deepEqual(rootEl.querySelectorAll('.quota-label').map((n) => n.textContent), ['Current usage', 'Weekly limit']);

  // Hidden panel at 5m boundary -> skips refresh while hidden (and stops spinning timers), then refreshes when visible again
  docHidden = true;
  await advanceTime(5 * 60 * 1000 + 100);
  assert.equal(refreshCalls.length, 1);
  assert.equal(timers.size, 0, 'hidden panel must not spin idle timers');
  docHidden = false;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  await flushMicrotasks();
  assert.equal(refreshCalls.length, 2);

  // Periodic 5-minute auto-refresh while visible
  await advanceTime(5 * 60 * 1000 + 100);
  assert.equal(refreshCalls.length, 3);

  // Teardown cleans up timers and visibility/focus listeners
  dispatchHostMessage({ jsonrpc: '2.0', id: 999, method: 'ui/resource-teardown' });
  await advanceTime(10 * 60 * 1000);
  for (const fn of winListeners.get('focus') || []) fn();
  await flushMicrotasks();
  assert.equal(refreshCalls.length, 3);
  assert.equal(docListeners.get('visibilitychange')?.size || 0, 0);
  assert.equal(winListeners.get('focus')?.size || 0, 0);
});

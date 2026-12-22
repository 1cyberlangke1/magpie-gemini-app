import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { lengthDelimited as m, parse, varintField as v } from '../native-wire/protobuf.ts';
import { frameGrpcMessage } from '../native-wire/robin-current.ts';
import {
  ContinuationCache,
  DEFAULT_MAX_TURNS_PER_CONVERSATION,
  type ContinuationRetireEvent,
} from '../src/gateway/continuation-cache.ts';
import { createConversationAutoCleanup } from '../src/gateway/conversation-auto-cleanup.ts';
import {
  DELETE_CONVERSATION_RPC,
  LIST_CONVERSATIONS_RPC,
  clearAllNativeConversations,
  listAllNativeConversations,
  listNativeConversationsPage,
} from '../src/gateway/native-conversation-cleanup.ts';
import { startPageServer } from '../extensions/opencode/page-server.ts';
import type { connectHttp2 } from '../src/gateway/outbound-proxy.ts';

function fakeH2Connect(
  handler: (req: { path: string; body: Buffer; auth: string }) =>
    | Promise<{ httpStatus?: number; grpcStatus?: number; grpcMessage?: string; frame?: Buffer; closeEarly?: boolean }>
    | { httpStatus?: number; grpcStatus?: number; grpcMessage?: string; frame?: Buffer; closeEarly?: boolean },
): typeof connectHttp2 {
  return (() => {
    const client = new EventEmitter() as EventEmitter & {
      destroy: () => void;
      request: (headers: Record<string, string>) => EventEmitter & {
        rstCode: number;
        close: () => void;
        write: (c: Buffer) => void;
        end: (c?: Buffer) => void;
      };
    };
    client.destroy = () => {};
    client.request = (headers) => {
      const req = new EventEmitter() as EventEmitter & {
        rstCode: number;
        close: () => void;
        write: (c: Buffer) => void;
        end: (c?: Buffer) => void;
      };
      req.rstCode = 0;
      req.close = () => {};
      const chunks: Buffer[] = [];
      req.write = (c) => { chunks.push(Buffer.from(c)); };
      req.end = (c) => {
        if (c) chunks.push(Buffer.from(c));
        const body = Buffer.concat(chunks);
        queueMicrotask(() => {
          void (async () => {
            try {
              const res = await handler({
                path: headers[':path'] ?? '',
                body,
                auth: headers.authorization ?? '',
              });
              if (res.closeEarly) {
                req.emit('close');
                return;
              }
              req.emit('response', { ':status': String(res.httpStatus ?? 200) });
              if (res.frame) req.emit('data', frameGrpcMessage(res.frame));
              req.emit('trailers', {
                'grpc-status': String(res.grpcStatus ?? 0),
                ...(res.grpcMessage ? { 'grpc-message': encodeURIComponent(res.grpcMessage) } : {}),
              });
              req.emit('end');
            } catch {
              req.emit('error', new Error('mock h2 error'));
            }
          })();
        });
      };
      return req;
    };
    return client;
  }) as unknown as typeof connectHttp2;
}

function encodeListResp(
  items: Array<{ id: string; title?: string; ts?: number }>,
  nextToken?: string,
): Buffer {
  return Buffer.concat([
    ...items.map(({ id, title, ts }) =>
      m(
        1,
        Buffer.concat([
          m(1, Buffer.from(id, 'utf8')),
          ...(title !== undefined ? [m(2, Buffer.from(title, 'utf8'))] : []),
          ...(ts !== undefined ? [m(6, v(1, ts))] : []),
        ]),
      ),
    ),
    ...(nextToken ? [m(2, Buffer.from(nextToken, 'utf8'))] : []),
  ]);
}

void test('ContinuationCache defaults to 72 max turns and retires + fires onRetire at turn 72 (and supports disabling via Infinity)', () => {
  assert.equal(DEFAULT_MAX_TURNS_PER_CONVERSATION, 72);
  const retired: ContinuationRetireEvent[] = [];
  const cache = new ContinuationCache({
    onRetire: (ev) => retired.push(ev),
  });
  const guard = cache.captureGuard();
  const seeded = cache.commitSeed({
    owner: 'o1',
    partition: 'p1',
    accountId: 'acct-1',
    nextPrefixHash: 'h1',
    contBytes: Buffer.from('tok-1'),
    convId: 'conv-72',
    guard,
  });
  assert.equal(seeded, true);

  for (let turn = 2; turn <= 72; turn += 1) {
    const lease = cache.acquireLease({ owner: 'o1', partition: 'p1', prefixHash: `h${String(turn - 1)}` });
    assert.ok(lease, `expected lease on turn ${String(turn)}`);
    const kept = lease.commit({
      nextPrefixHash: `h${String(turn)}`,
      nextContBytes: Buffer.from(`tok-${String(turn)}`),
      nextConvId: 'conv-72',
    });
    if (turn < 72) {
      assert.equal(kept, true);
    } else {
      assert.equal(kept, false, 'turn 72 should immediately evict the conversation');
    }
  }
  assert.equal(cache.hasActiveConversation('acct-1', 'conv-72'), false);
  assert.deepEqual(retired, [{ accountId: 'acct-1', conversationId: 'conv-72', reason: 'expired' }]);

  // When maxTurnsPerConversation is Infinity (maxTurnsEnabled: false), turn 72+ stays cached.
  const unlimited = new ContinuationCache({ maxTurnsPerConversation: Number.POSITIVE_INFINITY });
  const g2 = unlimited.captureGuard();
  assert.equal(unlimited.commitSeed({ owner: 'o1', partition: 'p1', accountId: 'acct-1', nextPrefixHash: 'u1', contBytes: Buffer.from('tok-1'), convId: 'conv-unlim', guard: g2 }), true);
  for (let turn = 2; turn <= 80; turn += 1) {
    const lease = unlimited.acquireLease({ owner: 'o1', partition: 'p1', prefixHash: `u${String(turn - 1)}` });
    assert.ok(lease);
    assert.equal(lease.commit({ nextPrefixHash: `u${String(turn)}`, nextContBytes: Buffer.from(`tok-${String(turn)}`), nextConvId: 'conv-unlim' }), true);
  }
  assert.equal(unlimited.hasActiveConversation('acct-1', 'conv-unlim'), true);
});

void test('ContinuationCache optional idle TTL (e.g. 48h) evicts stale entries on purgeExpired and enqueues cleanup', async () => {
  let now = 1_000_000;
  const deleted: string[] = [];
  let cacheRef: ContinuationCache | null = null;
  const autoCleanup = createConversationAutoCleanup({
    enabled: true,
    delayMs: 0,
    deleteConversation: (_tok, convId) => {
      deleted.push(String(convId));
      return Promise.resolve({ ok: true });
    },
    isActiveConvId: (acctId, convId) => cacheRef?.hasActiveConversation(acctId, convId) ?? false,
  });
  const cache = new ContinuationCache({
    idleTtlMs: 48 * 60 * 60 * 1000,
    now: () => now,
    onRetire: ({ accountId, conversationId }) => {
      autoCleanup.enqueue(accountId, conversationId);
    },
  });
  cacheRef = cache;

  const guard = cache.captureGuard();
  cache.commitSeed({
    owner: 'o1',
    partition: 'p1',
    accountId: 'acct-1',
    nextPrefixHash: 'h1',
    contBytes: Buffer.from('tok-1'),
    convId: 'conv-idle-48h',
    guard,
  });

  // 47 hours later: still alive
  now += 47 * 60 * 60 * 1000;
  assert.equal(cache.purgeExpired(), 0);
  assert.equal(cache.hasActiveConversation('acct-1', 'conv-idle-48h'), true);

  // 2 more hours later (49h total): evicted and queued for deletion
  now += 2 * 60 * 60 * 1000;
  assert.equal(cache.purgeExpired(), 1);
  assert.equal(cache.hasActiveConversation('acct-1', 'conv-idle-48h'), false);
  assert.equal(autoCleanup.snapshot().pending, 1);

  await autoCleanup.triggerSweep({ getAccessToken: () => Promise.resolve('tok_valid') });
  assert.deepEqual(deleted, ['conv-idle-48h']);
  assert.equal(autoCleanup.snapshot().deleted, 1);
});

void test('listNativeConversationsPage and listAllNativeConversations extract titles and paginate safely', async () => {
  const connect = fakeH2Connect(({ path: rpcPath, body }) => {
    assert.equal(rpcPath, LIST_CONVERSATIONS_RPC);
    const hasPage2 = body.subarray(5).includes(Buffer.from('page-2'));
    return hasPage2
      ? {
          frame: encodeListResp([
            { id: 'c-2', title: 'Duplicate item', ts: 1700000002 },
            { id: 'c-3', title: '  Veo\nCat\tVideo  ', ts: 1700000003 },
          ]),
        }
      : {
          frame: encodeListResp(
            [
              { id: 'c-1', title: '帮我写个单元测试', ts: 1700000001 },
              { id: 'c-2', ts: 1700000002 },
            ],
            'page-2',
          ),
        };
  });

  const page1 = await listNativeConversationsPage('tok_ok', { connect });
  assert.equal(page1.ok, true);
  assert.equal(page1.conversations.length, 2);
  assert.equal(page1.conversations[0]?.title, '帮我写个单元测试');
  assert.equal(page1.conversations[1]?.title, null);

  const all = await listAllNativeConversations('tok_ok', { connect });
  assert.equal(all.ok, true);
  assert.equal(all.pages, 2);
  assert.equal(all.truncated, false);
  assert.deepEqual(all.conversations, [
    { conversationId: 'c-1', title: '帮我写个单元测试', updatedAtMs: 1700000001000 },
    { conversationId: 'c-2', title: null, updatedAtMs: 1700000002000 },
    { conversationId: 'c-3', title: 'Veo Cat Video', updatedAtMs: 1700000003000 },
  ]);
});

void test('clearAllNativeConversations skips active IDs, retries transient + auth errors, and reconciles', async () => {
  let listCalls = 0;
  let authFailedOnce = false;
  let transientFailedOnce = false;
  const deleted: string[] = [];

  const connect = fakeH2Connect(({ path: rpcPath, body, auth }) => {
    if (rpcPath === LIST_CONVERSATIONS_RPC) {
      listCalls += 1;
      const items = listCalls === 1
        ? [{ id: 'c-1', title: 'One' }, { id: 'c-active', title: 'Active' }, { id: 'c-2', title: 'Two' }]
        : [{ id: 'c-active', title: 'Active' }];
      return { frame: encodeListResp(items) };
    }
    assert.equal(rpcPath, DELETE_CONVERSATION_RPC);
    const id = body.subarray(7).toString('utf8');
    if (id === 'c-1' && !authFailedOnce) {
      authFailedOnce = true;
      return { httpStatus: 401, grpcStatus: 16 };
    }
    if (id === 'c-2' && !transientFailedOnce) {
      transientFailedOnce = true;
      return { closeEarly: true };
    }
    assert.ok(auth.startsWith('Bearer tok_'));
    deleted.push(id);
    return { httpStatus: 200, grpcStatus: 0 };
  });

  const res = await clearAllNativeConversations({
    getAccessToken: (force) => Promise.resolve(force ? 'tok_fresh' : 'tok_initial'),
    excludeIds: ['c-active'],
    concurrency: 2,
    delayMs: 0,
    connect,
  });

  assert.equal(res.ok, true);
  assert.equal(res.discovered, 3);
  assert.equal(res.skippedActive, 1);
  assert.equal(res.deleted, 2);
  assert.equal(res.failed, 0);
  assert.equal(res.remaining, 0);
  assert.equal(res.verified, true);
  assert.deepEqual(deleted.sort(), ['c-1', 'c-2']);
});

void test('page-server exposes GET /api/privacy/conversations with titles and POST /api/privacy/conversations/clear', async () => {
  const cache = new ContinuationCache();
  let clearCalls = 0;
  const server = await startPageServer({
    cache,
    isPrefixCacheEnabled: () => true,
    port: 0,
    accountPrivacy: {
      getStatus: () => Promise.resolve({ signedIn: true, accounts: [] }),
      setHistory: () => Promise.resolve({ signedIn: true, accounts: [] }),
      setMemory: () => Promise.resolve({ signedIn: true, accounts: [] }),
      listConversations: (accountId) =>
        Promise.resolve({
          accountId: accountId ?? 'acct-1',
          accountLabel: 'u@example.com',
          conversations: [
            { conversationId: 'conv-a', title: '项目排期讨论', updatedAtMs: 1700000001000 },
            { conversationId: 'conv-b', title: null, updatedAtMs: null },
          ],
          truncated: false,
        }),
      clearAllConversations: (accountId) => {
        clearCalls += 1;
        return Promise.resolve({
          ok: true,
          accountId: accountId ?? 'acct-1',
          discovered: 2,
          skippedActive: 0,
          attempted: 2,
          deleted: 2,
          failed: 0,
          remaining: 0,
          verified: true,
          truncated: false,
        });
      },
    },
  });

  try {
    const listRes = await fetch(`${server.baseUrl}/api/privacy/conversations?accountId=acct-1`);
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as { conversations: Array<{ title: string | null }> };
    assert.equal(listed.conversations.length, 2);
    assert.equal(listed.conversations[0]?.title, '项目排期讨论');

    const badConfirm = await fetch(`${server.baseUrl}/api/privacy/conversations/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-1', confirm: false }),
    });
    assert.equal(badConfirm.status, 400);

    const clearRes = await fetch(`${server.baseUrl}/api/privacy/conversations/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-1', confirm: true }),
    });
    assert.equal(clearRes.status, 200);
    const cleared = (await clearRes.json()) as { ok: boolean; deleted: number };
    assert.equal(cleared.ok, true);
    assert.equal(cleared.deleted, 2);
    assert.equal(clearCalls, 1);
  } finally {
    await server.close();
  }
});

void test('ContinuationCache.evictAccount clears idle entries, preserves leased entries, and notifies SSE subscribers', () => {
  const cache = new ContinuationCache();
  let notifications = 0;
  const unsub = cache.subscribe(() => { notifications += 1; });
  try {
    const g1 = cache.captureGuard();
    cache.commitSeed({
      owner: 'o1',
      partition: 'p-idle',
      accountId: 'acct-clear',
      nextPrefixHash: 'h-idle',
      contBytes: Buffer.from('tok-idle'),
      convId: 'conv-idle',
      guard: g1,
    });
    const g2 = cache.captureGuard();
    cache.commitSeed({
      owner: 'o1',
      partition: 'p-leased',
      accountId: 'acct-clear',
      nextPrefixHash: 'h-leased',
      contBytes: Buffer.from('tok-leased'),
      convId: 'conv-leased',
      guard: g2,
    });
    const lease = cache.acquireLease({ owner: 'o1', partition: 'p-leased', prefixHash: 'h-leased' });
    assert.ok(lease);
    const before = notifications;
    const removed = cache.evictAccount('acct-clear', { notifyRetire: false });
    assert.equal(removed, 1);
    assert.equal(notifications, before + 1, 'evictAccount must notify cache monitor subscribers');
    assert.equal(cache.hasActiveConversation('acct-clear', 'conv-idle'), false);
    assert.equal(cache.hasActiveConversation('acct-clear', 'conv-leased'), true);
    lease.releaseWithoutCommit();
  } finally {
    unsub();
  }
});

void test('listNativeConversationsPage and clearAllNativeConversations handle CLEANUP_TOS_REQUIRED', async () => {
  const tosMsg = 'com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.';
  let accepted = false;
  let termsCalls = 0;
  let deleteCalls = 0;
  const connect = fakeH2Connect(({ path }) => {
    if (path === LIST_CONVERSATIONS_RPC) {
      if (!accepted) {
        return { httpStatus: 200, grpcStatus: 9, grpcMessage: tosMsg };
      }
      if (deleteCalls > 0) {
        return { httpStatus: 200, grpcStatus: 0, frame: Buffer.alloc(0) };
      }
      return {
        httpStatus: 200,
        grpcStatus: 0,
        frame: encodeListResp([{ id: 'conv-tos-1', title: 'ToS Recovery', ts: 1_700_000_000 }]),
      };
    }
    if (path === DELETE_CONVERSATION_RPC) {
      deleteCalls += 1;
      return { httpStatus: 200, grpcStatus: 0, frame: Buffer.alloc(0) };
    }
    return { httpStatus: 404, grpcStatus: 12 };
  });

  const before = await listNativeConversationsPage('tok-tos', {
    connect: fakeH2Connect(({ path, body }) => {
      assert.equal(path, LIST_CONVERSATIONS_RPC);
      // Verify RequestMetadata is sent in field 4 of ListConversationsRequest.
      const reqFields = parse(body.subarray(5));
      const metaField = reqFields.find((f) => f.number === 4 && f.wire === 2);
      assert.ok(metaField && metaField.payload.length > 0, 'ListConversationsRequest must include field 4 RequestMetadata');
      return { httpStatus: 200, grpcStatus: 9, grpcMessage: tosMsg };
    }),
  });
  assert.equal(before.ok, false);
  assert.equal(before.code, 'CLEANUP_TOS_REQUIRED');

  const cleared = await clearAllNativeConversations({
    getAccessToken: () => Promise.resolve('tok-tos'),
    onTermsRequired: () => {
      termsCalls += 1;
      accepted = true;
      return Promise.resolve(true);
    },
    delayMs: 0,
    connect,
  });
  assert.equal(cleared.ok, true);
  assert.equal(termsCalls, 1);
  assert.equal(cleared.discovered, 1);
  assert.equal(cleared.deleted, 1);
});

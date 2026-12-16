// Regression coverage for the removal of gateway Flash history compaction.
// Client-side compaction is independent; this fixture never reads client state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeChatRequest } from '../src/openai-contract.ts';
import { StateStore, defaults } from '../src/gateway/state.ts';
import { fixture, tools, responseTools, toolBlock } from './gateway-fixture.ts';
import type {
  ApiErrorBody,
  ChatCompletionBody,
  ChatStreamEventBody,
  ChatToolCallBody,
  GatewayFixture,
  ResponseOutputEntryBody,
  ResponsesBody,
  ResponsesStreamEventBody,
  UntypedRecord,
  TestStateStore,
} from "./gateway-fixture-types.ts";
import type { FixtureTool } from "./gateway-fixture.ts";
import { must, parseJson, parseSseJson, textValue } from './strict-helpers.ts';
interface PayloadMessage {
  role: string;
  content: string | null;
  tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}
interface PayloadBody {
  model: string;
  tools: FixtureTool[];
  parallel_tool_calls: boolean;
  messages: PayloadMessage[];
  [key: string]: unknown;
}
// 输入：待回放的完整消息；输出：content/tool_calls 及 Responses 输出条目读取面；预期：仅类型视图不改运行时。
interface HistoryMessage {
  content?: unknown;
  tool_calls?: { id: string; function: { name: string } }[];
  type?: unknown;
  call_id?: unknown;
  output?: unknown;
}
interface HistoryBody {
  messages: HistoryMessage[];
}
// 输入：chat/responses 请求体变体；输出：模型、消息与流式开关；预期：保留其余字段走 unknown。
interface CompactionValue {
  model: string;
  instructions?: string;
  input?: HistoryMessage[];
  messages?: PayloadMessage[];
  tools?: unknown;
  stream?: boolean;
  [key: string]: unknown;
}
// 输入：从响应中捕获的工具调用；输出：按路由区分的响应条目或 Chat 工具调用；预期：供后续请求构造同形对象。
type CapturedToolCall =
  | { kind: 'responses'; value: ResponseOutputEntryBody }
  | { kind: 'chat'; value: ChatToolCallBody };
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
async function until(fn: () => boolean) { for (let i = 0; i < 400; i++) { if (fn()) return; await sleep(5); } assert.fail('Condition did not become true'); }
function payload({ tail = 8, size = 140000 }: { tail?: number; size?: number } = {}): PayloadBody {
  return { model: 'gemini-argon', tools, parallel_tool_calls: false, messages: [
    { role: 'system', content: 'Original system constraint: do not execute caller tools.' },
    { role: 'developer', content: 'Original developer constraint: preserve exact identifiers.' },
    { role: 'user', content: 'LATEST_ORIGINAL_TASK: inspect the project; do not modify the production database.' },
    { role: 'assistant', content: 'OLDER_FILE_BODY_' + 'x'.repeat(size) },
    ...Array.from({ length: 6 }, (_, i) => [
      { role: 'assistant', content: null, tool_calls: [{ id: 'old_' + String(i), type: 'function', function: { name: 'historical_read', arguments: JSON.stringify({ path: 'old-' + String(i) }) } }] },
      { role: 'tool', tool_call_id: 'old_' + String(i), content: 'OLD_RESULT_' + String(i) },
    ]).flat(),
    ...Array.from({ length: tail }, (_, i) => ({ role: 'assistant', content: 'RECENT_VERBATIM_' + String(i) })),
  ] };
}
const headers = { 'X-Session-ID': 'full_history_test' };
interface SendBody { model: string; messages: unknown[]; [key: string]: unknown }
const send = (f: GatewayFixture, body: SendBody = payload(), extra: Record<string, string> = {}) => f.api('/v1/chat/completions', { method: 'POST', body, headers: { ...headers, ...extra } });
const retiredHeaders = ['x-gemini-compaction', 'x-gemini-compaction-provider-attempts', 'x-gemini-original-prompt-bytes', 'x-gemini-sent-prompt-bytes'];
function noCompaction(f: GatewayFixture, response: Response) {
  for (const name of retiredHeaders) assert.equal(response.headers.get(name), null);
  const overview = f.app.overview();
  assert.equal(Object.hasOwn(overview, 'contextCompaction'), false);
  assert.ok(overview.requests.every((row: UntypedRecord) => !Object.hasOwn(row, 'contextCompaction')));
}
function fullHistory(wire: string, body: HistoryBody) {
  for (const message of body.messages) {
    if (typeof message.content === 'string' && message.content) assert.ok(wire.includes(message.content));
    if (message.tool_calls) for (const call of message.tool_calls) { assert.ok(wire.includes(call.id)); assert.ok(wire.includes(call.function.name)); }
  }
  assert.doesNotMatch(wire, /Gateway compacted history/);
}

void test('removed compaction module/defaults/settings/health expose no activation switch', async t => {
  assert.equal(fs.existsSync(new URL('../src/gateway/context-compaction.mjs', import.meta.url)), false);
  assert.equal(Object.hasOwn(defaults, 'contextCompaction'), false);
  assert.equal(Object.hasOwn(defaults, 'compactionThresholdBytes'), false);
  const f = await fixture({ allowFailover: false }); t.after(() => f.close());
  for (const body of [{ contextCompaction: true }, { contextCompaction: false }, { contextCompaction: 1 }, { contextCompaction: 'true' }, { compactionThresholdBytes: 131072 }, { compactionThresholdBytes: 16383 }, { compactionThresholdBytes: 1048577 }, { compactionThresholdBytes: 1.5 }]) {
    const r = await f.admin('settings', { method: 'PATCH', body });
    assert.equal(r.status, 400); assert.equal(((await r.json()) as ApiErrorBody).error.code, 'UNSUPPORTED_SETTING');
  }
  const settings = (await (await f.admin('settings')).json()) as UntypedRecord;
  assert.equal(Object.hasOwn(settings, 'contextCompaction'), false); assert.equal(Object.hasOwn(settings, 'compactionThresholdBytes'), false);
  const health = (await (await f.request('/health')).json()) as UntypedRecord;
  assert.equal(Object.hasOwn(health, 'contextCompactionEnabled'), false); assert.equal((health).liveValidation, true);
  assert.equal(f.seen.length, 0);
});

void test('legacy state keys are inert and opening the state does not rewrite account/key/settings data', async t => {
  const f = await fixture({ allowFailover: false }); t.after(() => f.close());
  Object.assign(f.store.data.settings, { contextCompaction: true, compactionThresholdBytes: 131072 }); f.store.save();
  const before = fs.readFileSync(f.store.file, 'utf8');
  const reopened = (new StateStore({ directory: f.store.directory }) as TestStateStore);
  assert.equal(Object.hasOwn(reopened.settings(), 'contextCompaction'), false);
  assert.equal(Object.hasOwn(reopened.settings(), 'compactionThresholdBytes'), false);
  assert.equal(fs.readFileSync(f.store.file, 'utf8'), before);
  const r = await send(f); assert.equal(r.status, 200); await r.text(); noCompaction(f, r);
  assert.deepEqual(f.seen.map(x => x.modeCategory), [3]); fullHistory(must(must(must(f.seen[0]).messages)[0]).content as string, payload());
  assert.equal(f.store.data.settings.contextCompaction, true); // retained only, never activated
});

for (const size of [100, 140000]) for (const model of ['gemini-argon', 'gemini-hydrogen']) void test(`${model}, history=${textValue(size)}: only the explicitly selected model receives full input`, async t => {
  const f = await fixture({ allowFailover: false }); t.after(() => f.close());
  const body = { ...payload({ size, tail: 14 }), model };
  const r = await send(f, body); assert.equal(r.status, 200); await r.text(); noCompaction(f, r);
  assert.deepEqual(f.seen.map(x => x.modeCategory), [model === 'gemini-hydrogen' ? 1 : 3]);
  fullHistory(must(must(must(f.seen[0]).messages)[0]).content as string, body);
});

for (const route of ['chat/completions', 'responses']) for (const stream of [false, true]) void test(`${route} stream=${textValue(stream)}: full history, validated caller tool and linked result need no summary turn`, async t => {
  const f = await fixture({ turns: [toolBlock, 'Final validated answer'], allowAutomaticRecovery: true, allowFailover: false }); t.after(() => f.close());
  const original = payload();
  const value: CompactionValue = route === 'responses' ? { model: original.model, instructions: must(original.messages[0]).content as string + '\n' + (must(original.messages[1]).content as string), input: original.messages.slice(2).filter(m => !m.tool_calls && m.role !== 'tool'), tools: responseTools, stream } : { ...original, stream };
  const request = (body: CompactionValue) => f.api('/v1/' + route, { method: 'POST', body, headers });
  const r = await request(value); assert.equal(r.status, 200); noCompaction(f, r);
  assert.equal(r.headers.get('x-gemini-provider-attempts'), '1'); const wire = await r.text(); assert.match(wire, /fixture_lookup/);
  const responsesCall = route === 'responses'
    ? (stream
      ? must(parseSseJson<ResponsesStreamEventBody>(wire).find(e => e.type === 'response.completed')).response.output.find(x => x.type === 'function_call')
      : parseJson<ResponsesBody>(wire).output.find(x => x.type === 'function_call'))
    : undefined;
  const chatCall = route === 'responses'
    ? undefined
    : (stream
      ? parseSseJson<ChatStreamEventBody>(wire).flatMap(e => e.choices ?? []).flatMap(c => c.delta?.tool_calls ?? [])[0]
      : must(must(parseJson<ChatCompletionBody>(wire).choices[0]).message.tool_calls)[0]);
  const call: CapturedToolCall | undefined = responsesCall
    ? { kind: 'responses', value: responsesCall }
    : chatCall ? { kind: 'chat', value: chatCall } : undefined;
  assert.ok(call); assert.equal(f.seen.length, 1);
  fullHistory(must(must(must(f.seen[0]).messages)[0]).content as string, route === 'responses' ? { messages: [must(original.messages[0]), must(original.messages[1]), ...must(value.input)] } : original);
  // Only the caller creates a result; the gateway never runs the lookup.
  const next: CompactionValue = call.kind === 'responses'
    ? { ...value, input: [...must(value.input), call.value, { type: 'function_call_output', call_id: must(call.value.call_id), output: 'Caller result' }] }
    : { ...value, messages: [...must(value.messages), { role: 'assistant', content: null, tool_calls: [{ id: call.value.id, type: 'function', function: must(call.value.function) }] }, { role: 'tool', tool_call_id: call.value.id, content: 'Caller result' }] };
  const follow = await request(next); assert.equal(follow.status, 200); assert.match(await follow.text(), /Final validated answer/); noCompaction(f, follow);
  assert.deepEqual(f.seen.map(x => x.modeCategory), [3, 3]);
  fullHistory(must(must(must(f.seen[1]).messages)[0]).content as string, route === 'responses' ? { messages: [must(original.messages[0]), must(original.messages[1]), ...must(value.input)] } : original);
  assert.match(must(must(must(f.seen[1]).messages)[0]).content as string, /Caller result/);
  const row = f.app.overview().requests[0]; assert.doesNotMatch(JSON.stringify(row), /OLDER_FILE_BODY|LATEST_ORIGINAL_TASK|Caller result/);
});

void test('identical, appended, edited, different-owner and different-session histories are replayed, not summarized or cached as summaries', async t => {
  const f = await fixture({ allowFailover: false }); t.after(() => f.close());
  const base = payload(); const other = f.store.createKey('Other synthetic caller');
  const cases = [base, base, { ...base, messages: [...base.messages, { role: 'user', content: 'New latest instruction' }] }, { ...base, messages: base.messages.map((m, i) => i === 3 ? { ...m, content: must(m.content) + 'EDIT' } : m) }];
  for (const body of cases) { const r = await send(f, body); assert.equal(r.status, 200); await r.text(); fullHistory(must(must(must(f.seen.at(-1)).messages)[0]).content as string, body); }
  for (const extra of [{ 'X-Session-ID': 'other_session' }, { Authorization: 'Bearer ' + other.key }]) { const r = await send(f, base, extra); assert.equal(r.status, 200); await r.text(); fullHistory(must(must(must(f.seen.at(-1)).messages)[0]).content as string, base); }
  assert.equal(f.seen.length, 6); assert.ok(f.seen.every(x => x.modeCategory === 3));
  const revoke = await f.admin('keys/' + other.id, { method: 'DELETE' }); assert.equal(revoke.status, 200); await revoke.text(); assert.equal(f.seen.length, 6);
});

void test('quota traversal replays the exact full prompt on every selected-model attempt', async t => {
  const quota = () => Object.assign(Error('Synthetic quota'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 });
  const f = await fixture({ turns: [quota(), quota(), 'Argon success'], accountCount: 4, allowFailover: false, allowQuotaFailover: true }); t.after(() => f.close());
  const r = await send(f); assert.equal(r.status, 200); await r.text(); noCompaction(f, r);
  assert.equal(r.headers.get('x-gemini-provider-attempts'), '3'); assert.deepEqual(f.seen.map(x => x.modeCategory), [3, 3, 3]);
  assert.deepEqual(must(f.seen[0]).messages, must(f.seen[2]).messages); fullHistory(must(must(must(f.seen[2]).messages)[0]).content as string, payload());
});

void test('reconnection and a current settings save during work share one full-history Argon attempt', async t => {
  const f = await fixture({ turns: ['Argon resumed answer'], delay: 90, allowAutomaticRecovery: true, allowFailover: false }); t.after(() => f.close());
  const controller = new AbortController(), body = payload();
  const request = (signal?: AbortSignal) => fetch(f.base + '/v1/chat/completions', { method: 'POST', ...(signal ? { signal } : {}), headers: { Authorization: 'Bearer ' + f.key.key, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const pending = request(controller.signal); await until(() => f.seen.length === 1);
  const saved = await f.admin('settings', { method: 'PATCH', body: { maxConcurrent: 9 } }); assert.equal(saved.status, 200); await saved.text();
  controller.abort(); await assert.rejects(pending, { name: 'AbortError' }); await until(() => (f.app.overview().requestResumption as UntypedRecord).detached === 1);
  const r = await request(); assert.equal(r.status, 200); assert.equal(r.headers.get('x-gemini-request-resumed'), 'true'); assert.match(await r.text(), /Argon resumed answer/);
  noCompaction(f, r); assert.deepEqual(f.seen.map(x => x.modeCategory), [3]); fullHistory(must(must(must(f.seen[0]).messages)[0]).content as string, body);
});

void test('caller disconnect without integrated recovery cancels the sole selected-model attempt, not a preparatory Flash turn', async t => {
  const f = await fixture({ delay: 100, allowFailover: false }); t.after(() => f.close());
  const controller = new AbortController();
  const pending = fetch(f.base + '/v1/chat/completions', { method: 'POST', signal: controller.signal, headers: { Authorization: 'Bearer ' + f.key.key, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload()) });
  await until(() => f.seen.length === 1); controller.abort(); await assert.rejects(pending, { name: 'AbortError' });
  await until(() => (f.app.overview().metrics as UntypedRecord).active === 0); await sleep(120);
  assert.deepEqual(f.seen.map(x => x.modeCategory), [3]); assert.equal(must(f.app.overview().requests[0]).providerAttempts, 1);
  assert.ok(f.app.pool.listSessions().every((s: UntypedRecord) => !s.inFlight)); assert.ok(f.cancelled > 0);
});

void test('large latest user input stays verbatim even before a long tail; normal prompt bounds still apply', async t => {
  const f = await fixture({ allowFailover: false }); t.after(() => f.close());
  const body = payload({ tail: 14 }); const latest = must(body.messages[2]); latest.content = must(latest.content) + 'y'.repeat(180000);
  const r = await send(f, body); assert.equal(r.status, 200); await r.text(); fullHistory(must(must(must(f.seen[0]).messages)[0]).content as string, body);
  assert.throws(() => normalizeChatRequest(payload({ size: 4 * 1024 * 1024 })), error => (error as UntypedRecord).status === 413);
});

void test('large-history transport failure does not trigger hidden Flash work or quarantine the sole account', async t => {
  const reset = Object.assign(Error('Synthetic connection failure'), { code: 'NATIVE_CONNECTION_FAILED', status: 502 });
  const f = await fixture({ accountCount: 1, turns: [reset, 'Original Argon history recovered'], allowFailover: false }); t.after(() => f.close());
  const failed = await send(f); assert.equal(failed.status, 422); assert.equal(((await failed.json()) as ApiErrorBody).error.upstream_code, 'NATIVE_CONNECTION_FAILED');
  assert.deepEqual(f.seen.map(x => x.modeCategory), [3]); fullHistory(must(must(must(f.seen[0]).messages)[0]).content as string, payload());
  const recovered = await send(f); assert.equal(recovered.status, 200); assert.match(await recovered.text(), /Original Argon history recovered/); noCompaction(f, recovered);
  assert.deepEqual(f.seen.map(x => x.modeCategory), [3, 3]); assert.equal(Object.hasOwn(f.app.pool.stats('acc-0'), 'cooldownUntil'), false);
});

void test('changed account eligibility at the request boundary replays full history on an eligible account, without a preparation phase', async t => {
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: true }); t.after(() => f.close());
  const seed = await send(f, { model: 'gemini-argon', messages: [{ role: 'user', content: 'Seed session' }] }); assert.equal(seed.status, 200); await seed.text();
  const preferred = must(f.app.overview().requests[0]).accountId;
  must(f.store.data.accounts.find(a => a.id === preferred)).enabled = false;
  const r = await send(f); assert.equal(r.status, 200); await r.text(); noCompaction(f, r);
  assert.notEqual(must(f.app.overview().requests[0]).accountId, preferred); assert.deepEqual(f.seen.map(x => x.modeCategory), [3, 3]);
  fullHistory(must(must(must(f.seen[1]).messages)[0]).content as string, payload()); assert.ok(f.app.pool.listSessions().every((s: UntypedRecord) => !s.inFlight));
});

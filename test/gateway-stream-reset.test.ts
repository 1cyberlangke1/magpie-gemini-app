import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { NativeDiagnostic, NATIVE_DIAGNOSTIC_FILES as F } from '../src/gateway/native-diagnostic.ts';
import test from "node:test";
import type { TestContext } from "node:test";
import type { ServerHttp2Stream } from "node:http2";
import assert from "node:assert/strict";
import http2 from "node:http2";
import net from "node:net";
import { NativeDirectProvider } from "../src/native-provider.ts";
import { openDirectTurn } from "../src/gateway/native-transport.ts";
import type { NativeTransportTurn } from "../src/gateway/native-transport.ts";
import type { OpenTurnFunction } from "../src/native-turn-types.ts";
import { safeNativeEvidence } from "../src/gateway/native-evidence.ts";
import { classifyFailure } from "../src/gateway/pool.ts";
import { frameGrpcMessage } from "../native-wire/robin-current.ts";
import { lengthDelimited as m } from "../native-wire/protobuf.ts";
import { fixture, textFrame, tools, toolBlock } from "./gateway-fixture.ts";
import type { UntypedRecord, OverviewBody, SeenTurnOptions, ChatStreamEventBody } from "./gateway-fixture-types.ts";
import { asParam } from "./gateway-fixture-types.ts";
import { must, parseJson, parseSseJson, responseJson, runAsync, textValue } from './strict-helpers.ts';
interface ErrorEvidence { nativeEvidence: { http2ResetCode?: unknown; grpcStatus?: unknown; wireEnded?: unknown; [key: string]: unknown }; [key: string]: unknown }
// 输入：NativeDiagnostic 持久化报告；输出：attempt 事件名与状态字段；预期：仅描述测试已断言字段。
interface DiagnosticReportView {
  attempts: Array<{
    events: Array<{ name?: string; rstCode?: number; [key: string]: unknown }>;
    tailEvents: Array<{ name?: string; rstCode?: number; [key: string]: unknown }>;
  }>;
  status?: number;
  providerAttempts?: number;
  [key: string]: unknown;
}
// 边界适配器：wire.openTurn 返回 NativeTransportTurn，与源码 OpenTurnFunction 事件联合不完全重合，仅此一处收口。
const asOpenTurn = (fn: (token: string, options: SeenTurnOptions) => NativeTransportTurn): OpenTurnFunction => asParam<OpenTurnFunction>(fn);

// Node's server stream.close(code) may send a graceful END_STREAM first.
// Inject an actual RST_STREAM frame on the server-to-client wire instead.
async function resetFixture(
  t: TestContext,
  {
    code = 8,
    output = textFrame("Synthetic complete reply"),
    hang = false,
  }: { code?: number | null; output?: Buffer; hang?: boolean } = {},
) {
  const sessions = new Set<http2.Http2Session>(),
    sockets = new Set<net.Socket>();
  const backend = http2.createServer();
  const proxy = net.createServer();
  let injections = 0,
    requests = 0,
    turn: NativeTransportTurn | undefined;
  backend.on("session", (session) => {
    sessions.add(session);
    session.on("error", () => {});
    session.on("close", () => sessions.delete(session));
  });
  backend.on("stream", (stream) => {
    stream.on("error", () => {});
    stream.resume();
    stream.on("end", () => {
      (stream as ServerHttp2Stream).respond({ ":status": 200, "content-type": "application/grpc" });
      if (code === null && !hang) stream.end(frameGrpcMessage(output));
      else stream.write(frameGrpcMessage(output));
    });
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", () => { resolve(undefined); }));
  proxy.on("connection", (down) => {
    const up = net.connect((backend.address() as net.AddressInfo).port, "127.0.0.1");
    for (const [socket, peer] of [
      [up, down],
      [down, up],
    ] as Array<[net.Socket, net.Socket]>) {
      sockets.add(socket);
      must(socket).on("error", () => {});
      must(socket).on("close", () => {
        sockets.delete(must(socket));
        must(peer).destroy();
      });
    }
    down.pipe(up);
    let pending = Buffer.alloc(0),
      injected = false;
    up.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 9) {
        const size = pending.readUIntBE(0, 3);
        if (pending.length < 9 + size) break;
        const frame = pending.subarray(0, 9 + size);
        pending = pending.subarray(9 + size);
        down.write(frame);
        if (
          frame[3] === 0 &&
          frame.readUInt32BE(5) === 1 &&
          !injected &&
          code !== null
        ) {
          const reset = Buffer.alloc(13);
          reset.writeUIntBE(4, 0, 3);
          reset[3] = 3;
          reset.writeUInt32BE(1, 5);
          reset.writeUInt32BE(code, 9);
          down.write(reset);
          injected = true;
          injections++;
        }
      }
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => { resolve(undefined); }));
  t.after(async () => {
    turn?.cancel();
    for (const socket of sockets) socket.destroy();
    for (const session of sessions) session.destroy();
    await Promise.all([
      new Promise<void>((resolve) => proxy.close(() => { resolve(undefined); })),
      new Promise<void>((resolve) => backend.close(() => { resolve(undefined); })),
    ]);
  });
  const openTurn = (token: string, options: SeenTurnOptions) => {
    requests++;
    turn = openDirectTurn(token, options as Parameters<typeof openDirectTurn>[1], {
      connect: () => http2.connect(`http://127.0.0.1:${textValue((proxy.address() as net.AddressInfo).port)}`),
    });
    return turn;
  };
  return {
    openTurn,
    get injections() {
      return injections;
    },
    get requests() {
      return requests;
    },
    get turn() {
      return turn;
    },
  };
}
const chat = {
  model: "gemini-argon",
  messages: [{ role: "user", content: "Synthetic request" }],
};
for (const code of [8, 2, 7]) {
  void test(`actual HTTP2 reset ${textValue(code)} with a completed model frame must not escape as success`, async (t) => {
    const wire = await resetFixture(t, { code });
    const provider = new NativeDirectProvider(
      { getValidAccessToken: () => runAsync(() => "synthetic-token") },
      { openTurn: asOpenTurn(wire.openTurn), timeoutMs: 1000 },
    );
    const output: UntypedRecord[] = [];
    const diagnosticEvents: UntypedRecord[] = [];
    const nativeDiagnostic = { event: (name: string, values: UntypedRecord) => diagnosticEvents.push({ name, ...values }) };
    await assert.rejects(
      provider.runTurn("synthetic-account", chat, (x: UntypedRecord) => output.push(x), { nativeDiagnostic }),
      (error) => {
        assert.equal((error as UntypedRecord).code, "NATIVE_STREAM_RESET");
        assert.equal((error as UntypedRecord).status, 502);
        assert.equal((error as ErrorEvidence).nativeEvidence.http2ResetCode, code);
        assert.equal((error as ErrorEvidence).nativeEvidence.grpcStatus, null);
        assert.equal((error as ErrorEvidence).nativeEvidence.wireEnded, false);
        assert.equal(
          classifyFailure(error as Parameters<typeof classifyFailure>[0]),
          "other",
          "an HTTP2 code is not a gRPC quota/auth status",
        );
        return true;
      },
    );
    assert.deepEqual(output, []);
    assert.equal(wire.injections, 1);
    assert.equal(wire.requests, 1);
    assert.equal(
      must(wire.turn).getSafeStatus().http2ResetCode,
      code,
      "local cleanup retains observed peer evidence",
    );
    const names = diagnosticEvents.map(event => event.name);
    assert.ok(names.indexOf('peer_reset') >= 0);
    assert.ok(names.indexOf('peer_reset') < names.indexOf('local_stream_close'));
    assert.equal(must(diagnosticEvents.find(event => event.name === 'peer_reset')).rstCode, code);
    assert.equal(names.slice(0, names.indexOf('peer_reset')).includes('local_signal_abort'), false);
  });
}

void test("reset of an empty initialization is a transport failure, not a successful HTTP end", async (t) => {
  const wire = await resetFixture(t, { output: m(1003, Buffer.alloc(0)) });
  const turn = wire.openTurn("synthetic-token", { messages: chat.messages });
  const events: string[] = [];
  await assert.rejects(
    async () => {
      for await (const event of turn.events) events.push(event.type);
    },
    (e) => (e as UntypedRecord).code === "NATIVE_STREAM_RESET",
  );
  assert.equal(events.includes("end"), false);
  assert.equal(turn.getSafeStatus().ended, false);
});

void test("normal completed response without trailers still validates and local cleanup creates no peer-reset evidence", async (t) => {
  const wire = await resetFixture(t, { code: null });
  const provider = new NativeDirectProvider(
    { getValidAccessToken: () => runAsync(() => "synthetic-token") },
    { openTurn: asOpenTurn(wire.openTurn), timeoutMs: 1000 },
  );
  const diagnosticEvents: string[] = [];
  const result = await provider.runTurn("synthetic-account", chat, () => {}, {
    nativeDiagnostic: { event: (name: string) => diagnosticEvents.push(name) },
  });
  assert.equal(result.content, "Synthetic complete reply");
  assert.equal(result.resolvedModeCategory, 3);
  assert.equal(must(wire.turn).getSafeStatus().ended, true);
  assert.equal(must(wire.turn).getSafeStatus().http2ResetCode, undefined);
  assert.equal(wire.injections, 0);
  assert.equal(diagnosticEvents.includes('peer_reset'), false);
  assert.ok(diagnosticEvents.indexOf('stream_end') < diagnosticEvents.indexOf('local_stream_close'));
});

void test("caller cancellation is not reclassified as a provider reset after local cleanup", async (t) => {
  const wire = await resetFixture(t, { code: null, hang: true });
  const controller = new AbortController();
  const provider = new NativeDirectProvider(
    { getValidAccessToken: () => runAsync(() => "synthetic-token") },
    { openTurn: asOpenTurn(wire.openTurn), timeoutMs: 1000 },
  );
  const output: UntypedRecord[] = [];
  const diagnosticEvents: string[] = [];
  const pending = provider.runTurn(
    "synthetic-account",
    chat,
    (x: UntypedRecord) => output.push(x),
    { signal: controller.signal, nativeDiagnostic: { event: (name: string) => diagnosticEvents.push(name) } },
  );
  const timer = setTimeout(() => { controller.abort(); }, 40);
  try {
    await assert.rejects(
      pending,
      (e) =>
        (e as UntypedRecord).code === "NATIVE_TURN_ABORTED" &&
        (e as UntypedRecord).status === 499 &&
        (e as ErrorEvidence).nativeEvidence.http2ResetCode === undefined,
    );
  } finally {
    clearTimeout(timer);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(output, []);
  assert.equal(must(wire.turn).getSafeStatus().http2ResetCode, undefined);
  assert.equal(diagnosticEvents.includes('peer_reset'), false);
  assert.ok(diagnosticEvents.indexOf('provider_stop') < diagnosticEvents.indexOf('local_signal_abort'));
  assert.ok(diagnosticEvents.indexOf('local_signal_abort') < diagnosticEvents.indexOf('local_stream_close'));
});

void test("real gateway keeps a committed validated SSE tool call from a reset native turn with incomplete diagnostics", async (t) => {
  const wire = await resetFixture(t, { output: textFrame(toolBlock) });
  const f = await fixture({ accountCount: 1 });
  t.after(() => f.close());
  f.app.provider.openTurn = wire.openTurn;
  const response = await f.api("/v1/chat/completions", {
    method: "POST",
    body: { ...chat, tools, tool_choice: "required", stream: true },
  });
  assert.equal(response.status, 200);
  assert.match(must(response.headers.get("content-type")), /text\/event-stream/);
  const body = await response.text();
  assert.doesNotMatch(body, /SYNTHETIC|http2ResetCode|rstCode/);
  const events = parseSseJson<ChatStreamEventBody>(body);
  const calls = events.flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? []);
  assert.equal(calls.length, 1);
  assert.equal(must(must(calls[0]).function).name, "fixture_lookup");
  assert.deepEqual(parseJson<{ key: string }>(must(must(calls[0]).function).arguments), { key: "sample" });
  const terminal = must(events.at(-1));
  assert.equal(must(must(terminal.choices)[0]).finish_reason, "tool_calls");
  assert.equal(terminal.incomplete, true);
  assert.equal(must(terminal.incomplete_details).code, "NATIVE_STREAM_RESET");
  assert.match(body, /data: \[DONE\]\n\n$/);
  assert.equal(must(f.app.overview().requests[0]).toolCalls, 1);
  assert.equal(must(f.app.overview().requests[0]).outputIncomplete, true);
  assert.equal(wire.requests, 1);
  assert.equal((f.app.pool.failovers as UntypedRecord).length, 0);
  const overview = await responseJson<OverviewBody>(await f.admin("overview"));
  assert.equal(must(must(overview.requests[0]).nativeEvidence).http2ResetCode, 8);
  assert.equal(must(must(overview.requests[0]).nativeEvidence).grpcStatus, null);
  assert.equal(
    must(must(f.app.accounts.list()[0]).modelStates["gemini-neon"]).state,
    "unverified",
  );
});

void test("reset diagnostic codes are numeric and bounded, never an arbitrary message or quota alias", () => {
  for (const bad of [0, -1, 0x100000000, "8", "SYNTHETIC_PRIVATE"])
    assert.equal(
      must(safeNativeEvidence({ http2ResetCode: bad })).http2ResetCode,
      undefined,
    );
  assert.equal(must(safeNativeEvidence({ http2ResetCode: 8 })).http2ResetCode, 8);
  assert.equal(must(safeNativeEvidence({ http2ResetCode: 8 })).grpcStatus, null);
});

void test('one-shot report persists actual HTTP2 peer reset before local cleanup, without changing rejection', { skip: process.platform === 'win32' }, async t => {
  const directory = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), 'reset-metadata-test-'));
  fs.chmodSync(directory, 0o700);
  t.after(() => { fs.rmSync(directory, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(directory, F.arm), JSON.stringify({ version: 1, expiresAt: Date.now() + 60000 }), { mode: 0o600 });
  const trace = new NativeDiagnostic(directory).claim('req_' + crypto.randomUUID());
  const wire = await resetFixture(t);
  const provider = new NativeDirectProvider({ getValidAccessToken: () => runAsync(() => 'synthetic-token') }, { openTurn: asOpenTurn(wire.openTurn), timeoutMs: 1000 });
  await assert.rejects(provider.runTurn('synthetic-account', chat, () => {}, { nativeDiagnostic: must(trace).attempt() }), error => (error as UntypedRecord).code === 'NATIVE_STREAM_RESET' && (error as UntypedRecord).status === 502);
  must(trace).finish({ status: 502, errorCode: 'NATIVE_STREAM_RESET', providerAttempts: 1 });
  const resultFile = path.join(directory, F.result);
  for (let i = 0; i < 200 && !fs.existsSync(resultFile); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const report = parseJson<DiagnosticReportView>(fs.readFileSync(resultFile, 'utf8'));
  const attempt = must(report.attempts[0]), events = [...attempt.events, ...attempt.tailEvents], names = events.map(event => event.name);
  assert.ok(names.indexOf('peer_reset') >= 0);
  assert.ok(names.indexOf('peer_reset') < names.indexOf('local_stream_close'));
  assert.equal(must(events.find(event => event.name === 'peer_reset')).rstCode, 8);
  assert.equal(report.status, 502); assert.equal(report.providerAttempts, 1);
  assert.doesNotMatch(JSON.stringify(report), /Synthetic request|Synthetic complete reply|synthetic-token|synthetic-account/);
  assert.equal(new NativeDiagnostic(directory).claim('req_' + crypto.randomUUID()), null);
});

import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import {
  fixture,
  tools,
  responseTools,
  toolBlock,
} from "./gateway-fixture.ts";
import type { UntypedRecord, ApiErrorBody, ChatCompletionBody, ChatMessageBody, ResponsesBody, OverviewBody, AccountsBody, ModelsBody, CreatedKeyBody, KeysBody, FixtureOptions, FixtureOpenTurn, GatewayFixture } from "./gateway-fixture-types.ts";
import { must, parseJson, responseJson, textValue } from './strict-helpers.ts';
const PACKAGE_VERSION = parseJson<{ version: string }>(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;
const chat = {
  model: "gemini-argon",
  messages: [{ role: "user", content: "Synthetic request" }],
};
async function setup(t: TestContext, options?: FixtureOptions) {
  const f = await fixture(options);
  t.after(() => f.close());
  return f;
}
async function until(check: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("Synthetic request did not enter provider");
}
function holdTurns(f: GatewayFixture, t: TestContext) {
  let release: () => void = () => {}; const gate = new Promise<void>(resolve => { release = () => { resolve(undefined); }; });
  t.after(async () => { release(); await f.close(); });
  const open = f.app.provider.openTurn;
  f.app.provider.openTurn = (...args: Parameters<FixtureOpenTurn>) => {
    const turn = open(...args), events = turn.events;
    return { ...turn, events: (async function* () { await gate; yield* events; })() } as ReturnType<FixtureOpenTurn>;
  };
  return release;
}
void test("HTTP health and readiness separate, models require API key and admin cookie cannot substitute", async (t) => {
  const f = await setup(t);
  const healthRes = await f.request("/health");
  assert.equal(healthRes.status, 200);
  const health = await responseJson<UntypedRecord>(healthRes);
  assert.equal(health.version, PACKAGE_VERSION);
  assert.equal((await f.request("/ready")).status, 200);
  const overviewRes = await f.request("/admin/api/overview", {
    headers: { Cookie: f.cookie },
  });
  assert.equal(overviewRes.status, 200);
  const overview = await responseJson<UntypedRecord>(overviewRes);
  assert.equal(overview.version, PACKAGE_VERSION);
  assert.equal((await f.request("/v1/models")).status, 401);
  assert.equal(
    (await f.request("/v1/models", { headers: { Cookie: f.cookie } })).status,
    401,
  );
  assert.equal(
    (
      await f.request("/admin/api/overview", {
        headers: { Authorization: "Bearer " + f.key.key },
      })
    ).status,
    401,
  );
  const models = await responseJson<ModelsBody>(await f.api("/v1/models"));
  assert.deepEqual(
    models.data.map((m: UntypedRecord) => m.id),
    ["gemini-neon", "gemini-carbon", "gemini-hydrogen", "gemini-flash-lite"],
  );
  // Carbon is advertised with the same advisory window as Neon (not measured for Carbon).
  assert.equal(
    must(models.data.find((m: UntypedRecord) => m.id === "gemini-carbon")).context_window,
    512000,
  );
  // Prototype-ish ids never resolve to a model, on either API, and the error names Carbon.
  for (const id of ["__proto__", "constructor", "prototype", "models/__proto__"]) {
    for (const [path, body] of [
      ["/v1/chat/completions", { model: id, messages: chat.messages }],
      ["/v1/responses", { model: id, input: "Synthetic request" }],
    ] as Array<[string, unknown]>) {
      const r = await f.api(path, { method: "POST", body });
      assert.equal(r.status, 400);
      const error = ((await r.json()) as ApiErrorBody).error;
      assert.equal((error as UntypedRecord).code, "UNSUPPORTED_MODEL");
      assert.match(error.message, /gemini-carbon/);
    }
  }
  assert.equal(f.seen.length, 0);
  const hostStatus = await new Promise((resolve, reject) => {
    const request = http.get(
      f.base + "/health",
      { headers: { Host: "evil.invalid" } },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on("error", reject);
  });
  assert.equal(hostStatus, 403);
});
void test("missing account readiness is 503; no virtual default inference", async (t) => {
  const f = await setup(t, { accountCount: 0 });
  assert.equal((await f.request("/ready")).status, 503);
  const r = await f.api("/v1/chat/completions", { method: "POST", body: chat });
  assert.equal(r.status, 503);
  assert.equal(f.seen.length, 0);
});
void test("admin mutations require csrf and same origin, keys are one-time and revocation effective", async (t) => {
  const f = await setup(t);
  assert.equal(
    (
      await f.admin("keys", {
        method: "POST",
        body: { label: "one" },
        headers: { "X-CSRF-Token": "wrong" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.admin("keys", {
        method: "POST",
        body: { label: "one" },
        headers: { Origin: "https://evil.invalid" },
      })
    ).status,
    403,
  );
  const created = await responseJson<CreatedKeyBody>(await f.admin("keys", { method: "POST", body: { label: "one" } }));
  assert.ok(created.key);
  const keys = await responseJson<KeysBody>(await f.admin("keys"));
  assert.equal(JSON.stringify(keys).includes(created.key), false);
  assert.equal(JSON.stringify(keys).includes("hash"), false);
  assert.equal(must(keys.keys[0]).copyable, true);
  assert.match(must(must(keys.keys[0]).preview), /^gsk_.+••••••/);
  const getReveal = await f.admin(`keys/${created.id}/reveal`, { method: "GET" });
  assert.ok([404, 405].includes(getReveal.status), `GET /reveal must not succeed: ${textValue(getReveal.status)}`);
  assert.equal((await getReveal.text()).includes(created.key), false);
  const diagRes = await f.admin("diagnostics");
  assert.equal(diagRes.status, 200);
  const diagBody = await responseJson<UntypedRecord>(diagRes);
  assert.equal(typeof diagBody.version, "string");
  assert.equal(typeof diagBody.metrics, "object");
  const diagText = JSON.stringify(diagBody);
  const keyDigest = crypto.createHash("sha256").update(created.key).digest("hex");
  assert.equal(diagText.includes(created.key), false);
  assert.equal(diagText.includes(keyDigest), false);
  assert.equal(
    (
      await f.admin(`keys/${created.id}/reveal`, {
        method: "POST",
        body: {},
        headers: { "X-CSRF-Token": "wrong" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.admin(`keys/${created.id}/reveal`, {
        method: "POST",
        body: {},
        headers: { Origin: "https://evil.invalid" },
      })
    ).status,
    403,
  );
  const revealed = await responseJson<{ id: string; label: string; key: string }>(await f
    .admin(`keys/${created.id}/reveal`, { method: "POST", body: {} }));
  assert.deepEqual(revealed, { id: created.id, label: "one", key: created.key });
  assert.equal(
    (
      await f.request("/v1/models", {
        headers: { Authorization: "Bearer " + created.key },
      })
    ).status,
    200,
  );
  assert.equal(
    (await f.admin("keys/" + created.id, { method: "DELETE" })).status,
    200,
  );
  assert.equal(
    (await f.admin(`keys/${created.id}/reveal`, { method: "POST", body: {} })).status,
    404,
  );
  assert.equal(
    (
      await f.request("/v1/models", {
        headers: { Authorization: "Bearer " + created.key },
      })
    ).status,
    401,
  );
  assert.equal((await f.admin("logout", { method: "POST" })).status, 200);
  assert.equal((await f.admin("overview")).status, 401);
});
void test("accounts enabled/removed settings audit and diagnostic privacy", async (t) => {
  const f = await setup(t);
  assert.equal(
    (
      await f.admin("accounts/acc-0", {
        method: "PATCH",
        body: { enabled: false },
      })
    ).status,
    200,
  );
  const accounts = await responseJson<AccountsBody>(await f.admin("accounts"));
  assert.equal(must(accounts.accounts[0]).enabled, false);
  assert.equal(
    (await f.admin("accounts/acc-0", { method: "DELETE" })).status,
    200,
  );
  assert.equal(
    (
      await f.admin("settings", {
        method: "PATCH",
        body: { maxConcurrent: 3, continuation: false },
      })
    ).status,
    200,
  );
  assert.equal(
    (await f.admin("settings", { method: "PATCH", body: { maxConcurrent: 0 } }))
      .status,
    400,
  );
  const d = await responseJson<UntypedRecord>(await f.admin("diagnostics"));
  for (const value of [
    "synthetic-access",
    "synthetic-refresh",
    "synthetic-only",
    "fixture.apps",
    "Fixture 1",
  ])
    assert.equal(JSON.stringify(d).includes(value), false);
  const overview = await responseJson<OverviewBody>(await f.admin("overview"));
  assert.ok(must(overview.audit).some((a) => a.action === "account.removed"));
  assert.equal(overview.toolProtocol, "prompt");
});
void test("chat tool first round and role tool result second round through actual HTTP", async (t) => {
  const f = await setup(t, { turns: [toolBlock, "SYNTHETIC_FINAL"] });
  const firstRes = await f.api("/v1/chat/completions", {
    method: "POST",
    body: { ...chat, tools },
    headers: { "X-Session-ID": "tool-chat" },
  });
  assert.equal(firstRes.status, 200);
  const first = must((await responseJson<ChatCompletionBody>(firstRes)).choices[0]);
  assert.equal(first.finish_reason, "tool_calls");
  assert.equal(must(must(must(first.message.tool_calls)[0]).function).name, "fixture_lookup");
  const second = await f.api("/v1/chat/completions", {
    method: "POST",
    headers: { "X-Session-ID": "tool-chat" },
    body: {
      ...chat,
      tools,
      messages: [
        ...chat.messages,
        first.message,
        {
          role: "tool",
          tool_call_id: must(must(first.message.tool_calls)[0]).id,
          content: "SYNTHETIC_RESULT",
        },
      ],
    },
  });
  assert.equal(second.status, 200);
  const secondJson = await responseJson<ChatCompletionBody>(second);
  assert.equal(
    must(secondJson.choices[0]).message.content,
    "SYNTHETIC_FINAL",
  );
  assert.ok((must(must(must(f.seen[1]).messages)[0]).content as string).includes("SYNTHETIC_RESULT"));
  const logs = await responseJson<OverviewBody>(await f.admin("overview"));
  assert.equal(JSON.stringify(logs.requests).includes("SYNTHETIC"), false);
  assert.equal(must(logs.requests[1]).toolCalls, 1);
});
void test("Responses preserves model instructions thinking and function output", async (t) => {
  const f = await setup(t, { turns: [toolBlock, "SYNTHETIC_FINAL"] });
  const body = {
    model: "gemini-flash-lite",
    instructions: "SYNTHETIC_SYSTEM",
    thinking_level: 4, // Non-default synchronous level; 3 is async Deep Think.
    input: "Synthetic request",
    tools: responseTools,
  };
  const firstRes = await f.api("/v1/responses", { method: "POST", body });
  assert.equal(firstRes.status, 200);
  const first = await responseJson<ResponsesBody>(firstRes);
  assert.equal(first.model, "gemini-flash-lite");
  const call = first.output.find(i => i.type === "function_call");
  assert.ok(call);
  assert.equal(must(f.seen[0]).modeCategory, 6);
  assert.equal(must(f.seen[0]).thinkingLevel, 4);
  assert.ok((must(must(must(f.seen[0]).messages)[0]).content as string).includes("SYNTHETIC_SYSTEM"));
  const secondRes = await f.api("/v1/responses", {
    method: "POST",
    body: {
      ...body,
      input: [
        { role: "user", content: "Synthetic request" },
        call,
        {
          type: "function_call_output",
          call_id: call.call_id,
          output: "SYNTHETIC_RESULT",
        },
      ],
    },
  });
  assert.equal(secondRes.status, 200);
  const second = await responseJson<ResponsesBody>(secondRes);
  const message = second.output.find(i => i.type === "message");
  assert.equal(
    must(must(message).content[0]).text,
    "SYNTHETIC_FINAL",
  );
  assert.ok((must(must(must(f.seen[1]).messages)[0]).content as string).includes("SYNTHETIC_RESULT"));
});
for (const [name, body] of [
  ["unsupported model", { ...chat, model: "unsupported" }],
  ["unsupported option", { ...chat, unsupported_flag: true }],
  [
    "tool schema",
    {
      ...chat,
      tools: [
        {
          type: "function",
          function: {
            name: "fixture_lookup",
            parameters: { type: "object", oneOf: [] },
          },
        },
      ],
    },
  ],
] as Array<[string, UntypedRecord]>)
  void test("invalid input rejected before inference: " + name, async (t) => {
    const f = await setup(t);
    const r = await f.api("/v1/chat/completions", { method: "POST", body });
    assert.equal(r.status, 400);
    assert.equal(f.seen.length, 0);
    const e = await responseJson<ApiErrorBody>(r);
    assert.ok(e.error.code);
  });
void test("nonempty downgraded tool call never leaks SSE call or success", async (t) => {
  const f = await setup(t, { turns: [{ text: toolBlock, mode: 6 }] });
  const r = await f.api("/v1/chat/completions", {
    method: "POST",
    body: { ...chat, tools, stream: true },
  });
  assert.equal(r.status, 502);
  const text = await r.text();
  assert.equal(text.includes("fixture_lookup"), false);
  assert.equal(text.includes('"tool_calls"'), false);
  assert.equal(parseJson<ApiErrorBody>(text).error.code, "MODEL_DOWNGRADE_REJECTED");
});
void test("bounded failover completes a single response, records a transition; auth rejection stops", async (t) => {
  const quota = Object.assign(Error("PRIVATE_ERROR_DETAIL"), {
    code: "NATIVE_QUOTA_EXHAUSTED",
    status: 429,
  });
  const f = await setup(t, { turns: [quota, "Recovered fixture"] });
  const r = await f.api("/v1/chat/completions", {
    method: "POST",
    body: chat,
    headers: { "X-Session-ID": "failover" },
  });
  assert.equal(r.status, 200);
  assert.equal(
    must((await responseJson<ChatCompletionBody>(r)).choices[0]).message.content,
    "Recovered fixture",
  );
  assert.equal((f.app.pool.failovers as UntypedRecord).length, 1);
  assert.equal(f.seen.length, 2);
  const d = await responseJson<UntypedRecord>(await f.admin("diagnostics"));
  assert.equal(JSON.stringify(d).includes("PRIVATE"), false);
});
void test("JSON body limit, invalid JSON and unsupported endpoint fail without inference", async (t) => {
  const f = await setup(t);
  const a = await fetch(f.base + "/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + f.key.key,
      "Content-Type": "application/json",
    },
    body: "{invalid",
  });
  assert.equal(a.status, 400);
  assert.equal(
    (await f.api("/v1/embeddings", { method: "POST", body: {} })).status,
    404,
  );
  const b = await fetch(f.base + "/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + f.key.key,
      "Content-Type": "text/plain",
    },
    body: "{}",
  });
  assert.equal(b.status, 415);
  assert.equal(f.seen.length, 0);
});
void test("actual HTTP different same-session requests run concurrently without crossing caller ownership", async (t) => {
  const f = await fixture({ turns: ["First answer", "Second answer", "Other owner answer"] });
  const release = holdTurns(f, t);
  const body = {
      model: "gemini-argon",
      messages: [{ role: "user", content: "concurrent synthetic" }],
    },
    headers = { "X-Session-ID": "same-session" };
  const first = f.api("/v1/chat/completions", {
    method: "POST",
    body,
    headers,
  });
  await until(() => f.seen.length === 1);
  const second = f.api("/v1/chat/completions", {
    method: "POST", body: { ...body, messages: [{ role: "user", content: "Second input" }] }, headers,
  });
  await until(() => f.seen.length === 2);
  const otherKey = f.store.createKey("Other caller");
  const other = f.api("/v1/chat/completions", {
    method: "POST", body, headers: { ...headers, Authorization: "Bearer " + otherKey.key },
  });
  await until(() => f.seen.length === 3);
  assert.equal((must(must(f.app.overview().metrics).active)), 3);
  assert.ok(f.app.pool.listSessions().some((s: UntypedRecord) => s.inFlightCount === 2));
  release();
  for (const [pending, expected] of [[first, "First answer"], [second, "Second answer"], [other, "Other owner answer"]] as Array<[Promise<Response>, string]>) {
    const response = await pending;
    assert.equal(must(response).status, 200);
    assert.equal(must((await responseJson<ChatCompletionBody>(must(response))).choices[0]).message.content, expected);
  }
  assert.equal(f.seen.length, 3);
  assert.equal(f.app.pool.listSessions().length, 2);
  assert.ok(f.app.pool.listSessions().every((s: UntypedRecord) => s.inFlightCount === 0));
});
void test("edited/rewound history and model/tool changes use fresh full replay without opaque handles", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const send = (body: UntypedRecord) =>
    f.api("/v1/chat/completions", {
      method: "POST",
      body,
      headers: { "X-Session-ID": "edits" },
    });
  assert.equal(
    (
      await send({
        model: "gemini-argon",
        messages: [{ role: "user", content: "original user" }],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await send({
        model: "gemini-flash-lite",
        messages: [
          { role: "user", content: "original user" },
          { role: "assistant", content: "edited assistant" },
          { role: "user", content: "new followup" },
        ],
        tools,
        tool_choice: "none",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await send({
        model: "gemini-argon",
        messages: [{ role: "user", content: "rewound replacement" }],
      })
    ).status,
    200,
  );
  assert.match(must(must(must(f.seen[1]).messages)[0]).content as string, /edited assistant/);
  assert.match(must(must(must(f.seen[1]).messages)[0]).content as string, /new followup/);
  assert.equal(must(f.seen[1]).modeCategory, 6);
  assert.match(must(must(must(f.seen[2]).messages)[0]).content as string, /rewound replacement/);
  assert.doesNotMatch(
    must(must(must(f.seen[2]).messages)[0]).content as string,
    /edited assistant|new followup|original user/,
  );
  for (const options of f.seen) assert.equal(options.continuation, undefined);
});
void test("injected transient and auth HTTP failures preserve safe classification, full replay and no tool duplication", async (t) => {
  const transient = Object.assign(Error("private upstream details"), {
    code: "NATIVE_CONNECTION_FAILED",
    status: 502,
  });
  const f = await fixture({
    turns: [transient, toolBlock, "caller result accepted"],
  });
  t.after(() => f.close());
  const messages: ChatMessageBody[] = [{ role: "user", content: "full context marker" }],
    headers = { "X-Session-ID": "failure-replay" };
  const first = await f.api("/v1/chat/completions", {
    method: "POST",
    headers,
    body: { model: "gemini-argon", messages, tools },
  });
  assert.equal(first.status, 200);
  const output = await responseJson<ChatCompletionBody>(first),
    call = must(must(output.choices[0]).message.tool_calls)[0];
  assert.equal(must(must(output.choices[0]).message.tool_calls).length, 1);
  assert.equal(f.seen.length, 2);
  assert.equal(must(must(must(f.seen[0]).messages)[0]).content, must(must(must(f.seen[1]).messages)[0]).content);
  assert.equal(must((f.app.pool.failovers as Array<{ reason?: unknown; [key: string]: unknown }>)[0]).reason, "transient");
  messages.push(must(output.choices[0]).message, {
    role: "tool",
    tool_call_id: must(call).id,
    content: "caller-only-result-marker",
  });
  const last = await f.api("/v1/chat/completions", {
    method: "POST",
    headers,
    body: { model: "gemini-argon", messages, tools, tool_choice: "none" },
  });
  assert.equal(last.status, 200);
  assert.equal(f.seen.length, 3);
  assert.match(must(must(must(f.seen[2]).messages)[0]).content as string, /caller-only-result-marker/);
  const rejected = await fixture({
    turns: [
      Object.assign(Error("private auth rejection"), {
        code: "NATIVE_PERMISSION_OR_AUTH",
        status: 403,
      }),
    ],
  });
  t.after(() => rejected.close());
  const r = await rejected.api("/v1/chat/completions", {
    method: "POST",
    body: {
      model: "gemini-argon",
      messages: [{ role: "user", content: "test" }],
    },
  });
  assert.equal(r.status, 403);
  assert.equal(((await r.json()) as ApiErrorBody).error.code, "NATIVE_PERMISSION_OR_AUTH");
  assert.equal(rejected.seen.length, 1);
  assert.equal((rejected.app.pool.failovers as UntypedRecord).length, 0);
  assert.equal(must(rejected.store.data.accounts[0]).status, "ready");
  assert.equal(must(rejected.store.data.accounts[0]).refreshToken, "synthetic-refresh-0");
  assert.equal((rejected.app.accounts as { access: Map<string, unknown> }).access.has("acc-0"), false, "generation permission failure invalidates only cached access");
});

void test("account updates and deletion during generation do not cancel accepted work or resurrect configuration", async t => {
  const f = await fixture({ accountCount: 1, allowFailover: false, turns: ["Accepted work completed"] });
  const release = holdTurns(f, t);
  const pending = f.api("/v1/chat/completions", { method: "POST", body: chat, headers: { "X-Session-ID": "deleted-account-session" } });
  await until(() => f.seen.length === 1);
  const patch = await f.admin("accounts/acc-0", { method: "PATCH", body: { label: "Updated while generating" } });
  assert.equal(patch.status, 200); await patch.text();
  assert.equal(must(f.store.data.accounts[0]).label, "Updated while generating");
  assert.equal((must(must(f.app.overview().metrics).active)), 1);
  const removed = await f.admin("accounts/acc-0", { method: "DELETE" });
  assert.equal(removed.status, 200); await removed.text();
  assert.equal(f.store.data.accounts.length, 0); assert.equal((must(must(f.app.overview().metrics).active)), 1);
  release();
  const completed = await pending; assert.equal(completed.status, 200);
  assert.equal(must(((await completed.json()) as ChatCompletionBody).choices[0]).message.content, "Accepted work completed");
  assert.equal(f.store.data.accounts.length, 0); assert.equal((f.app.pool.runtime as Map<string, unknown>).has("acc-0"), false);
  assert.equal(must(f.app.pool.listSessions()[0]).accountId, null);
  const later = await f.api("/v1/chat/completions", { method: "POST", body: chat });
  assert.equal(later.status, 503); assert.equal(((await later.json()) as ApiErrorBody).error.code, "NO_AVAILABLE_ACCOUNTS");
  assert.equal(f.seen.length, 1);
});

void test("in-flight generation aborted by gateway shutdown returns retryable 503 SERVER_SHUTDOWN instead of 499 invalid_request_error", async (t) => {
  const f = await fixture({ accountCount: 1, allowFailover: false, turns: ["Never delivered"] });
  const release = holdTurns(f, t);
  const pending = f.api("/v1/chat/completions", { method: "POST", body: chat });
  await until(() => f.seen.length === 1);
  const closing = f.close();
  try {
    const res = await pending;
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "2");
    const payload = await responseJson<ApiErrorBody>(res);
    assert.equal(payload.error.code, "SERVER_SHUTDOWN");
    assert.equal(payload.error.type, "server_error");
    assert.match(payload.error.message, /SERVER_SHUTDOWN/);
  } finally {
    release();
    await closing;
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";
import {
  fixture,
  tools,
  responseTools,
  toolBlock,
} from "./gateway-fixture.ts";

void test("official JavaScript SDK: models, Chat JSON/SSE tools and caller result continuation", async (t) => {
  const f = await fixture({
    turns: [
      toolBlock,
      "Synthetic final",
      toolBlock,
      "Synthetic streamed final",
    ],
  });
  t.after(() => f.close());
  const client = new OpenAI({
    apiKey: f.key.key,
    baseURL: f.base + "/v1",
    maxRetries: 0,
  });
  const models = await client.models.list();
  const firstModel = models.data[0];
  assert.ok(firstModel);
  assert.equal(firstModel.id, "gemini-neon");
  const messages = [{ role: "user" as const, content: "Synthetic request" }];
  const first = await client.chat.completions.create({
    model: "gemini-argon",
    messages,
    tools,
  });
  const firstChoice = first.choices[0];
  assert.ok(firstChoice);
  assert.equal(firstChoice.finish_reason, "tool_calls");
  const firstToolCalls = firstChoice.message.tool_calls;
  assert.ok(firstToolCalls);
  const firstToolCall = firstToolCalls[0];
  assert.ok(firstToolCall);
  const second = await client.chat.completions.create({
    model: "gemini-argon",
    tools,
    messages: [
      ...messages,
      firstChoice.message,
      {
        role: "tool",
        tool_call_id: firstToolCall.id,
        content: "Synthetic caller output",
      },
    ],
  });
  const secondChoice = second.choices[0];
  assert.ok(secondChoice);
  assert.equal(secondChoice.message.content, "Synthetic final");
  const stream = await client.chat.completions.create({
    model: "gemini-argon",
    messages,
    tools,
    stream: true,
  });
  let calls = 0;
  let finish: string | null | undefined;
  for await (const chunk of stream) {
    const choice = chunk.choices[0];
    if (!choice) continue;
    calls += choice.delta.tool_calls?.length ?? 0;
    finish = choice.finish_reason ?? finish;
  }
  assert.equal(calls, 1);
  assert.equal(finish, "tool_calls");
  const text = await client.chat.completions.create({
    model: "gemini-argon",
    messages,
    stream: true,
  });
  let output = "";
  for await (const chunk of text) {
    const choice = chunk.choices[0];
    if (!choice) continue;
    output += choice.delta.content ?? "";
  }
  assert.equal(output, "Synthetic streamed final");
});
void test("official JavaScript SDK: Responses JSON and event stream with tools/results", async (t) => {
  const f = await fixture({
    turns: [
      toolBlock,
      "Synthetic response final",
      toolBlock,
      "Synthetic response stream",
    ],
  });
  t.after(() => f.close());
  const client = new OpenAI({
    apiKey: f.key.key,
    baseURL: f.base + "/v1",
    maxRetries: 0,
  });
  const first = await client.responses.create({
    model: "gemini-argon",
    input: "Synthetic request",
    tools: responseTools,
  });
  const call = first.output.find((v) => v.type === "function_call");
  assert.ok(call);
  assert.equal(call.name, "fixture_lookup");
  const second = await client.responses.create({
    model: "gemini-argon",
    tools: responseTools,
    input: [
      { role: "user", content: "Synthetic request" },
      ...(first.output as never[]),
      {
        type: "function_call_output",
        call_id: call.call_id,
        output: "Synthetic caller output",
      },
    ],
  });
  assert.equal(second.output_text, "Synthetic response final");
  const stream = await client.responses.create({
    model: "gemini-argon",
    input: "Synthetic request",
    tools: responseTools,
    stream: true,
  });
  const types = [];
  let finished;
  for await (const event of stream) {
    types.push(event.type);
    if (event.type === "response.completed") finished = event.response;
  }
  assert.ok(types.includes("response.function_call_arguments.done"));
  assert.ok(types.includes("response.completed"));
  assert.ok(finished);
  const finishedCall = finished.output.find((v) => v.type === "function_call");
  assert.ok(finishedCall);
  assert.equal(finishedCall.name, "fixture_lookup");
  const textStream = await client.responses.create({
    model: "gemini-argon",
    input: "Synthetic request",
    stream: true,
  });
  let text = "";
  for await (const event of textStream)
    if (event.type === "response.output_text.delta") text += event.delta;
  assert.equal(text, "Synthetic response stream");
});

// Explicit live opt-in: set GEMINI_GATEWAY_KEY and run with text | chat-tools | responses-tools.
// This CALLER executes one fixed local function. The gateway never executes tools.
// 输入：argv 模式与环境变量；输出：标准输出中的模型文本；预期：非法模式或缺失密钥时抛错。
import OpenAI from "openai";

type Mode = "text" | "chat-tools" | "responses-tools";

// Gateway Chat responses may carry `status` (e.g. "incomplete") that the upstream SDK type omits.
// 输入：SDK ChatCompletion；输出：带可选 status 的网关响应类型；预期：运行时字段原样保留。
type GatewayChatCompletion = OpenAI.ChatCompletion & { status?: string | null };

// 输入：任意字符串或 undefined；输出：是否为受支持模式；预期：仅三种模式返回 true。
function isMode(value: string | undefined): value is Mode {
  return value === "text" || value === "chat-tools" || value === "responses-tools";
}

// 输入：Responses 输出项数组；输出：可回填为 Responses 输入的项视图；预期：运行时对象不变。
// 网关接受回显的输出项，SDK 的输入/输出项类型并不完全重合，故在此集中转换（不改运行时值）。
function asInputItems(
  items: OpenAI.Responses.ResponseOutputItem[],
): OpenAI.Responses.ResponseInputItem[] {
  return items as unknown as OpenAI.Responses.ResponseInputItem[];
}

const rawMode: string | undefined = process.argv[2];
if (!isMode(rawMode))
  throw Error(
    "Choose text | chat-tools | responses-tools (these make real model requests)",
  );
const mode: Mode = rawMode;
const gatewayKey = process.env.GEMINI_GATEWAY_KEY;
if (!gatewayKey?.trim()) throw Error("GEMINI_GATEWAY_KEY required");
const client = new OpenAI({
  baseURL: process.env.GEMINI_GATEWAY_URL || "http://127.0.0.1:18989/v1",
  apiKey: gatewayKey.trim(),
  maxRetries: 0,
  timeout: 180000,
});
const model = "gemini-argon";
// 输入：本地函数声明；输出：Chat 与 Responses 两种工具形态共用定义；预期：parameters 必填以满足 Responses 工具类型。
type LocalFunctionDefinition = {
  name: string;
  description: string;
  parameters: OpenAI.FunctionParameters;
};

const fn: LocalFunctionDefinition = {
  name: "local_example_lookup",
  description: "Return a harmless local example record.",
  parameters: {
    type: "object",
    properties: { key: { type: "string" } },
    required: ["key"],
    additionalProperties: false,
  },
};
// 输入：工具名与原始参数 JSON；输出：本地记录 JSON；预期：不符声明的调用被拒绝。
function execute(name: string, raw: string): string {
  const args = JSON.parse(raw) as { key?: unknown } | null;
  if (
    name !== fn.name ||
    !args ||
    typeof args.key !== "string" ||
    Object.keys(args).length !== 1
  )
    throw Error("Caller rejected tool request");
  return JSON.stringify({ found: true, value: "local-example-value" });
}
if (mode === "text") {
  // thinking_level is a gateway extension the upstream SDK params type does not declare.
  const textParams: OpenAI.Responses.ResponseCreateParamsNonStreaming & {
    thinking_level?: number;
  } = {
    model,
    input: "Say hello briefly.",
    thinking_level: 2,
  };
  const r = await client.responses.create(textParams);
  if (r.status !== "completed")
    throw Error("Incomplete response: " + (r.status ?? "unknown"));
  console.log(r.output_text);
} else if (mode === "chat-tools") {
  const messages: OpenAI.ChatCompletionMessageParam[] = [
    {
      role: "user",
      content:
        "Look up the example record using the declared local tool, then summarize its actual result.",
    },
  ];
  const firstParams: OpenAI.ChatCompletionCreateParamsNonStreaming = {
    model,
    messages,
    tools: [{ type: "function", function: fn }],
    tool_choice: "required",
  };
  const first: GatewayChatCompletion =
    await client.chat.completions.create(firstParams);
  const choice = first.choices[0];
  if (first.status === "incomplete" || choice?.finish_reason !== "tool_calls")
    throw Error("Incomplete or non-tool Chat turn");
  const message = choice.message;
  if (!message.tool_calls?.length) throw Error("No caller tool request");
  messages.push({
    role: "assistant",
    content: message.content,
    tool_calls: message.tool_calls,
  });
  for (const call of message.tool_calls) {
    if (call.type !== "function") throw Error("No caller tool request");
    messages.push({
      role: "tool",
      tool_call_id: call.id,
      content: execute(call.function.name, call.function.arguments),
    });
  }
  const lastParams: OpenAI.ChatCompletionCreateParamsNonStreaming = {
    model,
    messages,
    tools: [{ type: "function", function: fn }],
    tool_choice: "none",
  };
  const last: GatewayChatCompletion =
    await client.chat.completions.create(lastParams);
  if (last.status === "incomplete" || last.choices[0]?.finish_reason !== "stop")
    throw Error("Incomplete final Chat turn");
  console.log(last.choices[0]?.message.content);
} else {
  const input: OpenAI.Responses.ResponseInputItem[] = [
    {
      role: "user",
      content:
        "Look up the example record using the declared local tool, then summarize its actual result.",
    },
  ];
  // 输入：本地函数声明；输出：Responses 工具对象类型视图；预期：不新增运行时字段（不带 strict）。
  const responsesTool = { type: "function", ...fn } as unknown as OpenAI.Responses.FunctionTool;
  const firstParams: OpenAI.Responses.ResponseCreateParamsNonStreaming = {
    model,
    input,
    tools: [responsesTool],
    tool_choice: "required",
  };
  const first = await client.responses.create(firstParams);
  if (
    first.status !== "completed" ||
    first.output.some(
      (item) =>
        "status" in item && item.status && item.status !== "completed",
    )
  )
    throw Error("Incomplete tool turn: " + (first.status ?? "unknown"));
  const calls = first.output.filter(
    (item): item is OpenAI.Responses.ResponseFunctionToolCall =>
      item.type === "function_call",
  );
  if (!calls.length) throw Error("No caller tool request");
  input.push(...asInputItems(first.output));
  for (const call of calls)
    input.push({
      type: "function_call_output",
      call_id: call.call_id,
      output: execute(call.name, call.arguments),
    });
  const lastParams: OpenAI.Responses.ResponseCreateParamsNonStreaming = {
    model,
    input,
    tools: [responsesTool],
    tool_choice: "none",
  };
  const last = await client.responses.create(lastParams);
  if (last.status !== "completed")
    throw Error("Incomplete final response: " + (last.status ?? "unknown"));
  console.log(last.output_text);
}

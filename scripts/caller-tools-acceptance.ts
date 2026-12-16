// Explicit caller-side acceptance only. The gateway never executes these tools.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runtimeHash } from "./live-acceptance.ts";
import {
  compileToolPolicy,
  parseBoundedJson,
  validateToolCall,
} from "../src/tool-protocol.ts";

export const CALLER_CASES: readonly string[] = ["read", "write", "bash", "search"];
export const FIXED_BASH_COMMAND: string = "printf 'shell-ok\\n'; cat bash-input.txt";
function fail(code: string): never {
  throw Object.assign(Error(code), { code });
}
// 输入：无；输出：bash 可执行文件路径；预期：Windows 优先 Git Bash，其他平台使用 /bin/bash。
export function resolveBashExecutable(): string {
  if (process.platform !== "win32") return "/bin/bash";
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], "C:\\Program Files", "C:\\Program Files (x86)", "C:\\msys64"];
  const candidates = roots.flatMap(root => typeof root === "string" ? [
    path.join(root, "Git", "bin", "bash.exe"),
    path.join(root, "Git", "usr", "bin", "bash.exe"),
    path.join(root, "usr", "bin", "bash.exe"),
  ] : []);
  return candidates.find(candidate => fs.existsSync(candidate)) ?? "bash";
}
const marker = (prefix: string): string => prefix + crypto.randomBytes(12).toString("hex");

function errorCodeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as Record<string, unknown>).code : undefined;
}

export interface CallerToolDeclaration {
  type: string;
  function: {
    name: string;
    description: string;
    parameters: {
      type: string;
      properties: Record<string, { type: string; enum: string[] }>;
      required: string[];
      additionalProperties: boolean;
    };
  };
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface CallerToolResult {
  content?: string | undefined;
  written?: boolean | undefined;
  bytes?: number | undefined;
  stdout?: string | undefined;
  exitCode?: number | undefined;
  matches?: SearchMatch[] | undefined;
  receipt?: string | undefined;
}

export interface CallerExecution {
  result: CallerToolResult;
  actionVerified: boolean;
  verifyReply: (text: unknown) => boolean;
}

export interface CallerCase {
  directory: string;
  name: string;
  tool: CallerToolDeclaration;
  prompt: string;
  expectedArguments: Record<string, string>;
  execute: (call: unknown) => CallerExecution;
  close: () => void;
}

export function createCallerCase(
  name: string,
  { root = process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()) }: { root?: string | undefined } = {},
): CallerCase {
  if (!CALLER_CASES.includes(name)) fail("UNKNOWN_CALLER_TOOL");
  const directory = fs.mkdtempSync(
    path.join(root, "gateway-caller-" + name + "-"),
  );
  fs.chmodSync(directory, 0o700);
  const value = marker("tool_value_");
  const writtenText = "Synthetic caller write test.\n";
  const expected: Record<string, string> =
    name === "read"
      ? { path: "read-input.txt" }
      : name === "write"
        ? { path: "write-output.txt", content: writtenText }
        : name === "bash"
          ? { command: FIXED_BASH_COMMAND }
          : { path: ".", query: "needle" };
  if (name === "read")
    fs.writeFileSync(path.join(directory, expected.path as string), value + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  if (name === "bash")
    fs.writeFileSync(path.join(directory, "bash-input.txt"), value + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  if (name === "search")
    fs.writeFileSync(
      path.join(directory, "search-input.txt"),
      "unmatched\nneedle " + value + "\n",
      { flag: "wx", mode: 0o600 },
    );
  const descriptions: Record<string, string> = {
    read: "Read a UTF-8 file in the isolated test directory.",
    write: "Create a UTF-8 file in the isolated test directory.",
    bash: "Execute the supplied allowlisted shell command in the isolated test directory.",
    search:
      "Search files in the isolated test directory for a literal text query.",
  };
  const tool: CallerToolDeclaration = {
    type: "function",
    function: {
      name,
      description: descriptions[name] as string,
      parameters: {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(expected).map(([key, allowed]) => [
            key,
            { type: "string", enum: [allowed] },
          ]),
        ),
        required: Object.keys(expected),
        additionalProperties: false,
      },
    },
  };
  const prompt =
    name === "read"
      ? "Use read to read read-input.txt. After receiving its result, quote the file content and the exact receipt."
      : name === "write"
        ? `Use write to create write-output.txt with this exact content: ${JSON.stringify(writtenText)}. After receiving its result, quote the exact receipt.`
        : name === "bash"
          ? `Use bash to execute this command exactly: ${JSON.stringify(FIXED_BASH_COMMAND)}. After receiving its result, quote stdout and the exact receipt.`
          : "Use search to find the literal text needle under path '.'. After receiving its result, quote the matching line and the exact receipt.";
  const policy = compileToolPolicy([tool], "required");
  let used = false;
  const read = (file: string): string => {
    const target = path.join(directory, file);
    const stat = fs.lstatSync(target);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size > 8192
    )
      fail("UNSAFE_CALLER_FIXTURE");
    return fs.readFileSync(target, "utf8");
  };
  return {
    directory,
    name,
    tool,
    prompt,
    expectedArguments: { ...expected },
    execute(call: unknown): CallerExecution {
      if (used) fail("CALLER_TOOL_ALREADY_EXECUTED");
      const callRecord: Record<string, unknown> | null = typeof call === 'object' && call !== null ? call as Record<string, unknown> : null;
      const callId: unknown = callRecord?.id;
      const callType: unknown = callRecord?.type;
      if (
        !callRecord ||
        callType !== "function" ||
        typeof callId !== "string" ||
        !/^call_[A-Za-z0-9_-]{1,200}$/.test(callId)
      )
        fail("INVALID_CALLER_TOOL_CALL");
      const fnRecord: Record<string, unknown> | undefined = callRecord.function as Record<string, unknown> | undefined;
      const args = parseBoundedJson(fnRecord?.arguments, { status: 502 });
      validateToolCall(fnRecord?.name, args, policy);
      const argsRecord: Record<string, unknown> = args as Record<string, unknown>;
      if (
        JSON.stringify(Object.keys(argsRecord).sort()) !==
          JSON.stringify(Object.keys(expected).sort()) ||
        Object.keys(expected).some((key: string): boolean => argsRecord[key] !== expected[key])
      )
        fail("UNSAFE_CALLER_TOOL_ARGUMENTS");
      used = true;
      let result: CallerToolResult,
        actionVerified: boolean;
      if (name === "read") {
        const content: string = read(expected.path as string);
        result = { content };
        actionVerified = content === value + "\n";
      } else if (name === "write") {
        fs.writeFileSync(path.join(directory, expected.path as string), argsRecord.content as string, {
          flag: "wx",
          mode: 0o600,
        });
        const content: string = read(expected.path as string);
        result = { written: true, bytes: Buffer.byteLength(content) };
        actionVerified = content === writtenText;
      } else if (name === "bash") {
        read("bash-input.txt");
        const stdout = execFileSync(
          resolveBashExecutable(),
          ["--noprofile", "--norc", "-c", FIXED_BASH_COMMAND],
          {
            cwd: directory,
            env: { PATH: "/usr/bin:/bin", HOME: directory, LANG: "C" },
            timeout: 3000,
            maxBuffer: 8192,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        result = { stdout, exitCode: 0 };
        actionVerified = stdout === "shell-ok\n" + value + "\n";
      } else {
        const content: string = read("search-input.txt");
        const matches: SearchMatch[] = content
          .split("\n")
          .map((line: string, i: number): SearchMatch => ({
            path: "search-input.txt",
            line: i + 1,
            text: line,
          }))
          .filter((match: SearchMatch): boolean => match.text.includes(argsRecord.query as string));
        result = { matches };
        actionVerified =
          matches.length === 1 && (matches[0] as SearchMatch).text === "needle " + value;
      }
      if (!actionVerified) fail("CALLER_ACTION_VERIFICATION_FAILED");
      const receipt: string = marker("caller_receipt_");
      result.receipt = receipt;
      return {
        result,
        actionVerified,
        verifyReply: (text: unknown): boolean =>
          typeof text === "string" &&
          text.includes(receipt) &&
          (name === "write" || text.includes(value)),
      };
    },
    close(): void {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

export interface CallerToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

export interface CallerAssistantMessage {
  role: string;
  content: string | null | undefined;
  tool_calls?: CallerToolCall[] | undefined;
  [key: string]: unknown;
}

export interface CallerOutputContent {
  type?: string | undefined;
  text?: string | undefined;
}

export interface CallerOutputItem {
  type?: string | undefined;
  call_id?: string | undefined;
  name?: string | undefined;
  arguments?: string | undefined;
  content?: CallerOutputContent[] | undefined;
  [key: string]: unknown;
}

export interface CallerResponseData {
  model?: string | undefined;
  incomplete?: unknown;
  incomplete_details?: unknown;
  error?: { code?: unknown } | undefined;
  choices?: Array<{ message: CallerAssistantMessage }> | undefined;
  output?: CallerOutputItem[] | undefined;
  status?: string | undefined;
  [key: string]: unknown;
}

interface CallerSseEvent {
  type?: string | undefined;
  sequence_number?: unknown;
  incomplete?: unknown;
  error?: unknown;
  incomplete_details?: unknown;
  response?: CallerResponseData | undefined;
  model?: string | undefined;
  choices?: CallerSseChoice[] | undefined;
}

interface CallerToolCallDelta {
  index: number;
  id?: string | undefined;
  function?: { name?: string | undefined; arguments?: string | undefined } | undefined;
}

interface CallerSseChoice {
  finish_reason?: string | undefined;
  delta?: { content?: string | undefined; tool_calls?: CallerToolCallDelta[] | undefined } | undefined;
}

export function decodeCallerResponse(
  text: string,
  { api = "chat", stream = false }: { api?: string | undefined; stream?: boolean | undefined } = {},
): CallerResponseData {
  if (!stream) {
    const data: CallerResponseData = JSON.parse(text) as CallerResponseData;
    if (data.incomplete || data.incomplete_details) fail("CALLER_RESPONSE_INCOMPLETE");
    return data;
  }
  const rows: string[] = text
    .split(/\r?\n/)
    .filter((line: string): boolean => line.startsWith("data:"))
    .map((line: string): string => line.slice(5).trim());
  if (!rows.length) fail("CALLER_SSE_INCOMPLETE");
  if (api === "responses") {
    const events: CallerSseEvent[] = rows.map((row: string): CallerSseEvent => JSON.parse(row) as CallerSseEvent);
    const completed: CallerSseEvent[] = events.filter(
      (event: CallerSseEvent): boolean => event.type === "response.completed",
    );
    if (completed.length !== 1 || events.at(-1)?.type !== "response.completed")
      fail("CALLER_SSE_INCOMPLETE");
    for (let i = 0; i < events.length; i++) {
      const currentEvent: CallerSseEvent = events[i] as CallerSseEvent;
      const previousEvent: CallerSseEvent | undefined = events[i - 1];
      if (
        !Number.isSafeInteger(currentEvent.sequence_number) ||
        (i !== 0 && previousEvent !== undefined && (currentEvent.sequence_number as number) !== (previousEvent.sequence_number as number) + 1)
      )
        fail("CALLER_SSE_SEQUENCE_INVALID");
    }
    if (events.some(event => event.incomplete || event.error || event.incomplete_details || event.response?.incomplete || event.response?.error || event.response?.incomplete_details) || (completed[0] as CallerSseEvent).response?.status !== "completed")
      fail("CALLER_RESPONSE_INCOMPLETE");
    return (completed[0] as CallerSseEvent).response as CallerResponseData;
  }
  if (
    rows.at(-1) !== "[DONE]" ||
    rows.filter((row) => row === "[DONE]").length !== 1
  )
    fail("CALLER_SSE_INCOMPLETE");
  const calls = new Map<number, CallerToolCall>(),
    content: string[] = [];
  let finishes = 0;
  for (const row of rows.slice(0, -1)) {
    const event: CallerSseEvent = JSON.parse(row) as CallerSseEvent;
    if (event.incomplete || event.error || event.incomplete_details) fail("CALLER_RESPONSE_INCOMPLETE");
    if (event.model !== "gemini-neon") fail("CALLER_TEST_MODEL_MISMATCH");
    for (const choice of event.choices || []) {
      if (choice.finish_reason) finishes++;
      if (choice.delta?.content) content.push(choice.delta.content);
      for (const delta of choice.delta?.tool_calls || []) {
        if (
          !Number.isSafeInteger(delta.index) ||
          delta.index < 0 ||
          delta.index >= 32
        )
          fail("CALLER_SSE_CALL_INDEX_INVALID");
        const call = calls.get(delta.index) || {
          id: "",
          type: "function",
          function: { name: "", arguments: "" },
        };
        if (delta.id && call.id && delta.id !== call.id)
          fail("CALLER_SSE_CALL_ID_MISMATCH");
        call.id ||= delta.id || "";
        call.function.name += delta.function?.name || "";
        call.function.arguments += delta.function?.arguments || "";
        calls.set(delta.index, call);
      }
    }
  }
  if (finishes !== 1) fail("CALLER_SSE_INCOMPLETE");
  return {
    model: "gemini-neon",
    choices: [
      {
        message: {
          role: "assistant",
          content: content.join("") || null,
          ...(calls.size ? { tool_calls: [...calls.values()] } : {}),
        },
      },
    ],
  };
}

export interface RunCallerCaseOptions {
  base: string;
  key: string;
  name?: string | undefined;
  sourceHash?: string | undefined;
  thinkingLevel?: number | undefined;
  api?: string | undefined;
  stream?: boolean | undefined;
  root?: string | undefined;
  fetchImpl?: ((url: string | URL, init: RequestInit) => Promise<Response>) | undefined;
  keepSandbox?: boolean | undefined;
}

export interface CallerCaseReport {
  at: string;
  sourceHash: string | undefined;
  platform: string;
  accountSlot: string;
  tool: string | undefined;
  api: string;
  stream: boolean;
  searchKind: string | null;
  selectedModel: string;
  requestedThinking: number;
  httpStatuses: number[];
  resolvedModes: Array<number | null>;
  resolvedThinking: Array<number | null>;
  calls: number;
  executions: number;
  callerResultsSubmitted: number;
  argumentsValidated: boolean;
  actionVerified: boolean;
  followedCallerResult: boolean;
  verified: boolean;
  errorCode?: string | undefined;
  stopRound?: boolean | undefined;
  nativeModeEvidenceComplete?: boolean | undefined;
}

export async function runCallerCase({
  base,
  key,
  name,
  sourceHash,
  thinkingLevel = 2,
  api = "chat",
  stream = false,
  root,
  fetchImpl = fetch,
  keepSandbox = false,
}: RunCallerCaseOptions): Promise<CallerCaseReport> {
  const url = new URL(base);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    fail("CALLER_TEST_REQUIRES_LOOPBACK");
  if (
    !Number.isInteger(thinkingLevel) ||
    thinkingLevel < 0 ||
    thinkingLevel > 4
  )
    fail("INVALID_CALLER_TEST_THINKING");
  if (!CALLER_CASES.includes(name as string)) fail("UNKNOWN_CALLER_TOOL");
  if (!["chat", "responses"].includes(api) || typeof stream !== "boolean")
    fail("INVALID_CALLER_API_MODE");
  const report: CallerCaseReport = {
    at: new Date().toISOString(),
    sourceHash,
    platform: process.platform + "-" + process.arch,
    accountSlot: "A",
    tool: name,
    api,
    stream,
    searchKind: name === "search" ? "local-literal-text" : null,
    selectedModel: "gemini-neon",
    requestedThinking: thinkingLevel,
    httpStatuses: [],
    resolvedModes: [],
    resolvedThinking: [],
    calls: 0,
    executions: 0,
    callerResultsSubmitted: 0,
    argumentsValidated: false,
    actionVerified: false,
    followedCallerResult: false,
    verified: false,
  };
  let sandbox: CallerCase | undefined;
  const session: string = "caller_" + crypto.randomBytes(12).toString("hex");
  const request = async (body: unknown): Promise<CallerResponseData> => {
    const response = await fetchImpl(
      url.origin +
        (api === "responses" ? "/v1/responses" : "/v1/chat/completions"),
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          "X-Session-ID": session,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(190000),
      },
    );
    report.httpStatuses.push(response.status);
    const mode = response.headers.get("x-native-mode"),
      thinking = response.headers.get("x-thinking-level");
    report.resolvedModes.push(mode === null ? null : Number(mode));
    report.resolvedThinking.push(thinking === null ? null : Number(thinking));
    let length = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      length += chunk.length;
      if (length > 4 * 1024 * 1024) fail("CALLER_TEST_RESPONSE_LIMIT");
      chunks.push(Buffer.from(chunk));
    }
    const responseText: string = Buffer.concat(chunks).toString("utf8");
    let data: CallerResponseData;
    try {
      data = decodeCallerResponse(responseText, {
        api,
        stream: response.ok && stream,
      });
    } catch (error) {
      if (errorCodeOf(error)) throw error;
      fail("CALLER_TEST_INVALID_RESPONSE");
    }
    if (!response.ok) {
      const code = data.error?.code;
      const codeText = typeof code === "string" ? code : "";
      fail(
        /^[A-Z0-9_]{1,80}$/.test(codeText)
          ? codeText
          : "CALLER_TEST_HTTP_FAILURE",
      );
    }
    if ((!stream && mode !== "3") || (mode !== null && mode !== "3") || data.model !== "gemini-neon")
      fail("CALLER_TEST_MODEL_MISMATCH");
    return data;
  };
  try {
    const health = await fetchImpl(url.origin + "/health", {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!health.ok || (await health.json() as { liveValidation?: boolean | undefined }).liveValidation !== true)
      fail("LIVE_FAILOVER_MUST_BE_DISABLED");
    sandbox = createCallerCase(name as string, { root });
    const messages = [{ role: "user", content: sandbox.prompt }];
    const common = {
      model: "gemini-neon",
      thinking_level: thinkingLevel,
      stream,
      tools:
        api === "responses"
          ? [{ type: "function", ...sandbox.tool.function }]
          : [sandbox.tool],
    };
    const first: CallerResponseData = await request({
      ...common,
      [api === "responses" ? "input" : "messages"]: messages,
      tool_choice: "required",
    });
    const assistant: CallerAssistantMessage | undefined = first.choices?.[0]?.message;
    const calls: CallerToolCall[] =
      api === "responses"
        ? (first.output ?? [])
            .filter((item: CallerOutputItem): boolean => item.type === "function_call")
            .map((item: CallerOutputItem): CallerToolCall => ({
              id: item.call_id as string,
              type: "function",
              function: { name: item.name as string, arguments: item.arguments as string },
            }))
        : (assistant?.tool_calls ?? []);
    report.calls = calls.length;
    const onlyCall: CallerToolCall = calls[0] as CallerToolCall;
    if (calls.length !== 1 || onlyCall.function.name !== name)
      fail("CALLER_TEST_EXPECTED_SINGLE_TOOL");
    const execution: CallerExecution = sandbox.execute(onlyCall);
    report.argumentsValidated = true;
    report.executions = 1;
    report.actionVerified = execution.actionVerified;
    const content = JSON.stringify(execution.result);
    report.callerResultsSubmitted = 1;
    const last = await request({
      ...common,
      [api === "responses" ? "input" : "messages"]:
        api === "responses"
          ? [
              ...messages,
              ...(first.output ?? []),
              {
                type: "function_call_output",
                call_id: onlyCall.id,
                output: content,
              },
            ]
          : [
              ...messages,
              assistant,
              { role: "tool", tool_call_id: onlyCall.id, content },
            ],
      tool_choice: "none",
    });
    report.followedCallerResult = execution.verifyReply(
      api === "responses"
        ? (last.output ?? [])
            .filter((item: CallerOutputItem): boolean => item.type === "message")
            .flatMap((item: CallerOutputItem): CallerOutputContent[] => item.content ?? [])
            .filter((item: CallerOutputContent): boolean => item.type === "output_text")
            .map((item: CallerOutputContent): string => item.text as string)
            .join("")
        : last.choices?.[0]?.message.content,
    );
    if (!report.followedCallerResult) fail("CALLER_RESULT_NOT_FOLLOWED");
    report.verified = true;
  } catch (error) {
    const errorCode: unknown = errorCodeOf(error);
    const errorCodeText = typeof errorCode === "string" ? errorCode : "";
    report.errorCode = /^[A-Z0-9_]{1,80}$/.test(errorCodeText)
      ? errorCodeText
      : "CALLER_TEST_FAILED";
    report.stopRound = [
      "NATIVE_QUOTA_EXHAUSTED",
      "NATIVE_RATE_LIMITED",
      "NATIVE_PERMISSION_OR_AUTH",
      "NATIVE_AUTH_REJECTED",
      "NATIVE_PERMISSION_REJECTED",
      "ACCOUNT_LOGIN_REQUIRED",
      "OAUTH_REFRESH_FAILED",
    ].includes(report.errorCode);
  } finally {
    if (!keepSandbox) sandbox?.close();
  }
  report.nativeModeEvidenceComplete = report.resolvedModes.length > 0 && report.resolvedModes.every(mode => mode === 3);
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.env.GATEWAY_LIVE_CONFIRM !== "owned-accounts-only")
    fail("EXPLICIT_LIVE_OPT_IN_REQUIRED");
  if (!process.env.GEMINI_GATEWAY_KEY) fail("GATEWAY_KEY_REQUIRED");
  if (process.env.GATEWAY_LIVE_ACCOUNT_SLOT !== "A")
    fail("EXPLICIT_ACCOUNT_A_REQUIRED");
  const format = process.argv[4] ?? "json";
  if (!["json", "sse"].includes(format)) fail("INVALID_CALLER_API_MODE");
  const report = await runCallerCase({
    base: process.env.GATEWAY_LIVE_BASE || "http://127.0.0.1:18989",
    key: process.env.GEMINI_GATEWAY_KEY,
    name: process.argv[2],
    api: process.argv[3] ?? "chat",
    stream: format === "sse",
    sourceHash: runtimeHash(),
    thinkingLevel:
      process.env.GATEWAY_LIVE_THINKING_LEVEL === undefined
        ? 2
        : Number(process.env.GATEWAY_LIVE_THINKING_LEVEL),
  });
  console.log(JSON.stringify(report));
  if (!report.verified) process.exitCode = 1;
}

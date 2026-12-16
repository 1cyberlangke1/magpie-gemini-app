// Explicitly synthetic test fixture. Never reads user configuration or Google.
// 类型边界说明（输入：源码类 StateStore/Accounts/createGateway 当前未声明字段类型；
// 输出：本文件导出的 TestStateStore/FixtureOptions/SeenTurnOptions 等测试侧类型；
// 预期行为：仅在夹具构造边界用边界适配器收口源码未类型化参数，运行时行为与旧 JS 完全一致，断言不变）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../src/gateway/state.ts";
import { createGateway } from "../src/gateway/app.ts";
import { Accounts } from "../src/gateway/accounts.ts";
import {
  lengthDelimited as m,
  varintField as v,
} from "../native-wire/protobuf.ts";
import { asParam } from "./gateway-fixture-types.ts";
import type {
  FixtureOptions,
  FixtureTurnCandidate,
  FixtureTurnEvent,
  SeenTurnOptions,
  TestGatewayApp,
  TestStateStore,
} from "./gateway-fixture-types.ts";

export { asParam } from "./gateway-fixture-types.ts";
export type {
  ApiErrorBody,
  ApiErrorObject,
  ChatChoiceBody,
  ChatCompletionBody,
  ChatMessageBody,
  ChatToolCallBody,
  CreatedKeyBody,
  ModelTelemetryBody,
  ModelTelemetryByModelBody,
  NativeEvidenceBody,
  NativeTurnEvent,
  NativeTurnHandle,
  RequestTimingAttemptBody,
  RequestTimingsBody,
  ResponseOutputEntryBody,
  ResponsesBody,
  UsageBody,
  FixtureDownloadImage,
  FixtureOptions,
  FixtureQuotaFetch,
  FixtureQuotaResult,
  FixtureRequestOptions,
  FixtureTurnCandidate,
  FixtureTurnEvent,
  FixtureTurnResult,
  GatewayFixture,
  HealthBody,
  JsonObjectBody,
  KeysBody,
  LoginBody,
  ModelsBody,
  OverviewBody,
  OverviewProviderFailureBody,
  OverviewRequestBody,
  OverviewSnapshot,
  PoolSessionBody,
  SeenMessage,
  SeenTurnOptions,
  StateAccount,
  StateData,
  StateKeyRecord,
  StateProfile,
  SubscriptionFetch,
  TermsAccept,
  TestGatewayApp,
  TestPool,
  TestStateStore,
  UntypedRecord,
} from "./gateway-fixture-types.ts";

export const PASSWORD = "synthetic-admin-password-only";
export interface FixtureToolParameters {
  type: string;
  properties: Record<string, { type: string }>;
  required: string[];
  additionalProperties: boolean;
  [key: string]: unknown;
}
export interface FixtureTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: FixtureToolParameters;
  };
}
export interface FixtureResponseTool {
  type: "function";
  name: string;
  description: string;
  parameters: FixtureToolParameters;
  strict: boolean;
}
export const tools: FixtureTool[] = [
  {
    type: "function",
    function: {
      name: "fixture_lookup",
      description: "Synthetic lookup",
      parameters: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
    },
  },
];
export const responseTools: FixtureResponseTool[] = tools.map((t) => ({
  type: "function" as const,
  ...t.function,
  strict: false,
}));
export const toolBlock =
  '```tool_call\n{"name":"fixture_lookup","arguments":{"key":"sample"}}\n```';
// 输入：文本与可选帧参数；输出：native-wire 文本帧字节；预期行为：attribution 为 null 时不写归因字段。
export const textFrame = (
  text: string,
  mode = 3,
  thinking = 2,
  attribution:
    | string
    | null
    | undefined = mode === 1
    ? "Used 4 Hydrogen High model"
    : mode === 3
      ? "Used 4 Neon High model"
      : mode === 8
        ? "Used 4 Carbon High model"
        : null,
): Buffer =>
  m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, m(2, m(1, Buffer.from(text)))),
        v(9, 1),
        v(11, 0),
        ...(typeof attribution === "string"
          ? [m(30, Buffer.from(attribution))]
          : []),
        v(31, 0),
        v(41, mode),
        v(42, thinking),
      ]),
    ),
  );
export async function fixture({
  turns = [],
  accountCount = 2,
  allowFailover = true,
  allowQuotaFailover = false,
  allowEmptyResponseFailover = false,
  allowAutomaticRecovery = false,
  delay = 0,
  adminPassword = PASSWORD,
  quotaFetch,
  subscriptionFetch,
  downloadImages,
  termsAccept = async () => ({
    status: "accepted",
    version: 1,
    legacyVersion: null,
    acceptedAt: new Date().toISOString(),
  }),
  routingAccountIds = null,
  keepaliveHeadersDelayMs = 45000,
  maxInFlightBodyBytes = null,
  queueWaitMs = 0,
  queueMaxPending = undefined,
  maxQueuedRawBytes = undefined,
  maxTotalSockets = undefined,
  downgradeBackoffRetries = 0,
  downgradeBackoffScheduleMs = undefined,
  downgradeBackoffJitter = undefined,
}: FixtureOptions = {}): Promise<
  import("./gateway-fixture-types.ts").GatewayFixture
> {
  const directory = fs.mkdtempSync(
    path.join(
      process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()),
      "gateway-http-fixture-",
    ),
  );
  // 边界收口：StateStore 字段未在源码声明，测试侧以 TestStateStore 描述实际运行时形状。
  const store = new StateStore({ directory, adminPassword }) as TestStateStore;
  store.data.profile = {
    context: 2,
    enableFst: true,
    clientId: "123456789-fixture.apps.googleusercontent.com",
    clientSecret: "synthetic-only",
    scopes: ["https://www.googleapis.com/auth/assistant"],
  };
  for (let i = 0; i < accountCount; i++)
    store.data.accounts.push({
      id: `acc-${i}`,
      label: `Fixture ${i}`,
      enabled: true,
      status: "ready",
      refreshToken: `synthetic-refresh-${i}`,
      createdAt: Date.now(),
    });
  store.save();
  const accounts = new Accounts(
    store,
    {
      identify: async (): Promise<{ email: string; subject: string }> => ({
        email: "synthetic@example.invalid",
        subject: "synthetic-subject",
      }),
      refresh: async (): Promise<{
        accessToken: string;
        expiresInSeconds: number;
      }> => ({
        accessToken: "synthetic-access",
        expiresInSeconds: 3600,
      }),
      // Automatic UI quota refresh must remain offline even when a test does not
      // explicitly supply a quota fixture. An empty snapshot means unknown, not0%.
      quotaFetch:
        quotaFetch ??
        (async (): Promise<{ payload: Buffer; observedAt: string }> => ({
          payload: Buffer.alloc(0),
          observedAt: new Date().toISOString(),
        })),
      ...(subscriptionFetch ? { subscriptionFetch } : {}),
      termsAccept,
    } as ConstructorParameters<typeof Accounts>[1],
  );
  const seen: SeenTurnOptions[] = [];
  let cancelled = 0;
  const app = asParam<TestGatewayApp>(createGateway({
    store,
    accounts,
    allowFailover,
    allowEmptyResponseFailover,
    allowAutomaticRecovery,
    allowQuotaFailover,
    routingAccountIds,
    keepaliveHeadersDelayMs,
    maxInFlightBodyBytes,
    queueWaitMs,
    ...(queueMaxPending !== undefined ? { queueMaxPending } : {}),
    ...(maxQueuedRawBytes !== undefined ? { maxQueuedRawBytes } : {}),
    ...(maxTotalSockets !== undefined ? { maxTotalSockets } : {}),
    downgradeBackoffRetries,
    ...(downgradeBackoffScheduleMs !== undefined
      ? { downgradeBackoffScheduleMs }
      : {}),
    ...(downgradeBackoffJitter !== undefined
      ? { downgradeBackoffJitter }
      : {}),
    downloadImages,
    // Explicitly synthetic uploads; fixture requests never contact Google.
    uploadImages: async (
      _token: string,
      images: import("./gateway-fixture-types.ts").FixtureDownloadImage[],
    ) =>
      images.map((image, index) => ({
        mimeType: image.mimeType,
        blobId: `synthetic_blob_${index}`,
      })),
    openTurn: (_token: string, options: SeenTurnOptions) => {
      seen.push(options);
      const candidate = (
        turns.length ? turns.shift() : "Synthetic answer"
      ) as FixtureTurnCandidate;
      const next =
        typeof candidate === "function" ? candidate(options) : candidate;
      return {
        events: {
          async *[Symbol.asyncIterator](): AsyncIterator<FixtureTurnEvent> {
            if (delay) await new Promise((r) => setTimeout(r, delay));
            if (next instanceof Error) throw next;
            if (options.signal?.aborted)
              throw Object.assign(Error("fixture"), {
                code: "REQUEST_CANCELLED",
                status: 499,
              });
            const nextResult =
              typeof next === "object" ? next : null;
            const frameMode = nextResult?.mode ?? options.modeCategory;
            yield {
              type: "frame",
              bytes: textFrame(
                // 与旧 JS 一致：对象回合缺 text 时保持原样传入（运行时抛错），不静默兜底。
                typeof next === "string" ? next : (nextResult?.text as string),
                frameMode,
                nextResult?.thinking ?? options.thinkingLevel,
                typeof next === "object" &&
                  next !== null &&
                  Object.hasOwn(next, "attribution")
                  ? (nextResult?.attribution ?? null)
                  : frameMode === 1
                    ? "Used 4 Hydrogen High model"
                    : frameMode === 3
                      ? "Used 4 Neon High model"
                      : frameMode === 8
                        ? "Used 4 Carbon High model"
                        : null,
              ),
            };
            yield {
              type: "frame",
              bytes: m(1014, m(1, m(1, Buffer.from("synthetic-conversation")))),
            };
            yield { type: "end", httpStatus: 200, grpcStatus: 0 };
          },
        },
        cancel(): void {
          cancelled++;
        },
      };
    },
  } as Parameters<typeof createGateway>[0]));
  const base = await app.listen({ host: "127.0.0.1", port: 0 }),
    key = store.createKey("Synthetic client");
  const request = async (
    p: string,
    { method = "GET", body, headers = {} }: import("./gateway-fixture-types.ts").FixtureRequestOptions = {},
  ): Promise<Response> =>
    fetch(base + p, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      } as Record<string, string>,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const api = (
    p: string,
    options: import("./gateway-fixture-types.ts").FixtureRequestOptions = {},
  ): Promise<Response> =>
    request(p, {
      ...options,
      headers: { Authorization: "Bearer " + key.key, ...options.headers },
    });
  const loginRes = await request("/admin/api/login", {
    method: "POST",
    body: { password: PASSWORD },
    headers: { Origin: base },
  });
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0],
    login = (await loginRes.json()) as { csrf: string };
  const admin = (
    p: string,
    options: import("./gateway-fixture-types.ts").FixtureRequestOptions = {},
  ): Promise<Response> =>
    request("/admin/api/" + p, {
      ...options,
      headers: {
        Cookie: cookie,
        Origin: base,
        "X-CSRF-Token": login.csrf,
        ...options.headers,
      },
    });
  const close = async (): Promise<void> => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  };
  return {
    app,
    store,
    base,
    key,
    api,
    admin,
    request,
    cookie,
    csrf: login.csrf,
    seen,
    get cancelled() {
      return cancelled;
    },
    close,
  };
}

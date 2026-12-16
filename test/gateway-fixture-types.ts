// Shared test-side types for the offline gateway fixture.
// 输入：网关运行时实际返回/接收的 JSON 与状态形状（由各测试断言反推）；
// 输出：gateway-fixture.ts 与各 gateway 测试共用的具名类型；
// 预期行为：类型仅描述测试已断言的字段，未声明字段走索引签名，不改变任何运行时行为。
import type { StateStore } from "../src/gateway/state.ts";
import type {
  NativeTurnEvent,
  NativeTurnHandle,
} from "../src/native-turn-types.ts";
import type { NativeTransportTurn } from "../src/gateway/native-transport.ts";
import type { LoopbackLoginConfig, LoopbackLoginSession } from "../native-wire/oauth-loopback.ts";

export type { NativeTurnEvent, NativeTurnHandle };

/** 未知 JSON 对象体：字段访问为 unknown，断言比较不受影响，结构化操作需在调用处收窄。 */
export interface JsonObjectBody {
  [key: string]: unknown;
}

/**
 * 测试边界记录类型：用于承载源码未类型化返回的 JSON/错误对象。
 * 输入：unknown 值；输出：可按字段名读取的记录；预期行为：仅类型收口，不改变运行时对象，
 * 字段值仍为 unknown，数值/字符串/数组操作必须在调用处再收窄为具体类型。
 */
export interface UntypedRecord {
  [key: string]: unknown;
}

/**
 * 未类型化函数边界：源码未声明签名的函数在测试中的调用点收口类型。
 * 输入：任意实参；输出：unknown；预期行为：仅类型收口，实参传递与返回值与运行时一致。
 */
export type UnknownFunction = (...args: unknown[]) => unknown;

/**
 * 边界适配器：测试侧合成值（mock 工厂、部分配置、部分视图）与源码严格参数类型不完全重合时，
 * 输入 unknown 值，输出目标类型；仅在此一处由 unknown 单层收口，调用点不再写双层转换。
 * 可选守卫参数让 T 同时出现在入参与返回值，并可在需要时校验边界值。
 */
export function asParam<T>(value: unknown, guard?: (candidate: unknown) => candidate is T): T {
  if (guard && !guard(value)) throw new TypeError('Unexpected test fixture value');
  return value as T;
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | JsonObjectBody;

export interface StateAccount {
  id: string;
  label?: string;
  enabled: boolean;
  status: string;
  refreshToken: string;
  createdAt?: number;
  [key: string]: unknown;
}

export interface StateKeyRecord {
  id: string;
  label: string;
  key: string;
  hash?: string;
  createdAt: number;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
  [key: string]: unknown;
}

export interface StateProfile {
  context?: number;
  enableFst?: boolean;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  [key: string]: unknown;
}

export interface StateSettings {
  [key: string]: unknown;
}

export interface StateData {
  version: number;
  admin: unknown;
  settings: StateSettings;
  accounts: StateAccount[];
  keys: StateKeyRecord[];
  profile: StateProfile | null;
}

export interface CreatedKey {
  id: string;
  key: string;
  label: string;
  [key: string]: unknown;
}

/**
 * StateStore 源码未声明字段（data/file/directory 等），TS 只能看见类方法。
 * 这里用交叉类型补上测试实际读取的字段形状，行为与运行时对象完全一致。
 */
export type TestStateStore = StateStore & {
  directory: string;
  file: string;
  data: StateData;
  runtimeAdmin: unknown;
  runtimeAdminRequired: boolean;
  locked: boolean;
  closed: boolean;
  save(): void;
  reload(): void;
  settings(): StateSettings;
  createKey(label: string): CreatedKey;
  [key: string]: unknown;
};

export interface SeenContentPart {
  type?: string;
  text?: string;
  [key: string]: unknown;
}

export type SeenMessageContent = string | SeenContentPart[];

export interface SeenMessage {
  role?: string;
  content?: SeenMessageContent;
  [key: string]: unknown;
}

export interface SeenTurnOptions {
  messages?: SeenMessage[];
  images?: unknown[];
  modeCategory?: number;
  thinkingLevel?: number;
  smartModelSelection?: boolean;
  temporaryChat?: boolean;
  continuation?: unknown;
  timeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  signal?: AbortSignal;
  allowNativeTools?: boolean;
  nativeToolMode?: unknown;
  videoAspectRatio?: unknown;
  videoFormat?: unknown;
  emitHeaders?: boolean;
  diagnostic?: unknown;
  onHeaders?: unknown;
  [key: string]: unknown;
}

export interface FixtureTurnResult {
  text?: string;
  mode?: number;
  thinking?: number;
  attribution?: string | null | undefined;
  [key: string]: unknown;
}

export type FixtureTurnCandidate =
  | string
  | Error
  | FixtureTurnResult
  | ((
      options: SeenTurnOptions,
    ) => string | Error | FixtureTurnResult | undefined);

/**
 * 测试回合事件与源码 NativeTurnEvent 同形（输入：fixture 或测试自备 openTurn 产出的帧；
 * 输出：网关回合执行器消费的事件；预期行为：frame 携带 bytes、end 携带状态码，headers 事件亦合法）。
 */
export type FixtureTurnEvent = NativeTurnEvent;

export interface FixtureDownloadImage {
  url?: string;
  mimeType?: string;
  data?: unknown;
  kind?: string;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export type FixtureDownloadImages = (
  images: FixtureDownloadImage[],
  options?: { signal?: AbortSignal; [key: string]: unknown },
) => Promise<unknown[]> | unknown[];

export interface FixtureQuotaResult {
  payload: Buffer;
  observedAt?: string;
}

export type FixtureQuotaFetch = (
  token: string,
  options?: { signal?: AbortSignal; [key: string]: unknown },
) => Promise<FixtureQuotaResult>;

export type SubscriptionFetch = (
  token: string,
  options?: { signal?: AbortSignal; [key: string]: unknown },
) => Promise<{ payload: Buffer; observedAt?: string }>;

export type TermsAccept = (
  token: string,
  options?: {
    signal?: AbortSignal;
    beforeAccept?: () => void;
    [key: string]: unknown;
  },
) => Promise<{
  status: string;
  version: number;
  legacyVersion: string | number | null;
  acceptedAt: string;
}>;

export interface FixtureOptions {
  turns?: FixtureTurnCandidate[];
  accountCount?: number;
  allowFailover?: boolean;
  allowQuotaFailover?: boolean;
  allowEmptyResponseFailover?: boolean;
  allowAutomaticRecovery?: boolean;
  delay?: number;
  adminPassword?: string;
  quotaFetch?: FixtureQuotaFetch;
  subscriptionFetch?: SubscriptionFetch;
  downloadImages?: FixtureDownloadImages;
  termsAccept?: TermsAccept;
  routingAccountIds?: string[] | null;
  keepaliveHeadersDelayMs?: number;
  maxInFlightBodyBytes?: number | null;
  queueWaitMs?: number;
  queueMaxPending?: number;
  maxQueuedRawBytes?: number;
  maxTotalSockets?: number;
  downgradeBackoffRetries?: number;
  downgradeBackoffScheduleMs?: number[];
  downgradeBackoffJitter?: number;
}

export interface FixtureRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | undefined>;
  [key: string]: unknown;
}

/** 测试侧 openTurn 签名（输入：token 与回合选项；输出：源码回合句柄或直连传输句柄；预期行为：cancel/getSafeStatus 可缺省）。 */
export type FixtureOpenTurn = (
  token: string,
  options: SeenTurnOptions,
) => NativeTurnHandle | NativeTransportTurn;

export interface PoolSessionBody {
  inFlight?: boolean;
  [key: string]: unknown;
}

export interface ListedAccountLike {
  id?: string;
  authenticationStatus?: string;
  status?: string;
  routingEligible?: boolean;
  terms?: {
    status?: string;
    version?: number;
    errorCode?: string;
    evidence?: { grpcStatus?: unknown; upstreamMessage?: unknown; [key: string]: unknown };
    [key: string]: unknown;
  } | null;
  subscription?: {
    tier?: string;
    status?: string;
    nativeTier?: number;
    errorCode?: string | null;
    updatedAt?: string | null;
    [key: string]: unknown;
  } | null;
  modelStates: Record<string, { state?: string; mode?: number; [key: string]: unknown }>;
  lastError?: { nativeEvidence: { upstreamMessage?: unknown; [key: string]: unknown }; [key: string]: unknown };
  [key: string]: unknown;
}

export interface LoginFlowHandle {
  authorizationUrl: string;
  done: Promise<{ accessToken: string; refreshToken: string | null }>;
  close(code?: string): void;
  [key: string]: unknown;
}

export interface TestAccounts {
  getValidAccessToken(id: string): Promise<string>;
  flow(flowId: string): { status: string; acceptTerms?: boolean; termsStatus?: string; errorCode?: string; phase?: string; termsEvidence?: { operation?: string; grpcStatus?: unknown; upstreamMessage?: string; [key: string]: unknown }; [key: string]: unknown };
  flows: Map<string, { expiresAt?: number; [key: string]: unknown }>;
  access: Map<string, { token?: string; expiresAt?: number; [key: string]: unknown }>;
  termsPending: Map<unknown, unknown>;
  termsTimeoutMs: number;
  acceptTerms(id: string, options?: { confirmed: boolean; signal?: AbortSignal }): Promise<unknown>;
  refreshSubscription(id: string, options?: { signal?: AbortSignal }): Promise<{ status?: string; tier?: string; [key: string]: unknown }>;
  subscriptionAttempts: Set<unknown>;
  subscriptionPending: Map<unknown, unknown>;
  subscriptionFetch: SubscriptionFetch;
  invalidate(id: string): unknown;
  refresh(token: string): Promise<{ accessToken: string; refreshToken: string; expiresInSeconds: number }>;
  remove(id: string): unknown;
  list(): ListedAccountLike[];
  login(config?: LoopbackLoginConfig): Promise<LoginFlowHandle | LoopbackLoginSession>;
  identify(accessToken: string): Promise<{ email: string; subject: string }>;
  beginLogin(): Promise<{ flowId: string; [key: string]: unknown }>;
  cancelFlow(flowId: string): unknown;
  termsAccept(token: string): Promise<unknown>;
  record(id: string): { lastError?: unknown; [key: string]: unknown };
  recordUpstreamError(id: string, error: UntypedRecord): void;
  refreshQuota(id: string, options?: { signal?: AbortSignal; [key: string]: unknown }): Promise<unknown>;
  close(): void;
  quotaPending: Map<unknown, unknown>;
  quotaControllers: Map<unknown, unknown>;
  [key: string]: unknown;
}

export interface PoolAccountSnapshot {
  id?: string;
  modelStates: Record<string, { state?: string; mode?: number; [key: string]: unknown }>;
  routingEligibilityByModel: Record<string, boolean>;
  planExcludedModels: string[];
  routingEligible?: boolean;
  [key: string]: unknown;
}

export interface TestPool {
  stats(accountId: string): { inFlight: number; [key: string]: unknown };
  listSessions(): PoolSessionBody[];
  available(model: string): { id: string; [key: string]: unknown }[];
  snapshotAccounts(): PoolAccountSnapshot[];
  runTest(
    accountId: string,
    request: { model?: string; [key: string]: unknown },
    execute: () => Promise<unknown>,
  ): Promise<unknown>;
  run(
    request: {
      owner?: string;
      sessionId?: string;
      model?: string;
      signal?: AbortSignal;
      [key: string]: unknown;
    },
    execute: (accountId: string) => Promise<unknown>,
  ): Promise<{ accountId: string; [key: string]: unknown }>;
  accounts: {
    list(): { id: string; [key: string]: unknown }[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface TestGatewayApp {
  listen(options?: {
    host?: string;
    port?: number;
    [key: string]: unknown;
  }): Promise<string>;
  close(): Promise<void>;
  provider: {
    openTurn: FixtureOpenTurn;
    [key: string]: unknown;
  };
  pool: TestPool;
  overview(): OverviewSnapshot;
  accounts: TestAccounts;
  server: unknown;
  [key: string]: unknown;
}

export interface GatewayFixture {
  app: TestGatewayApp;
  store: TestStateStore;
  base: string;
  key: CreatedKey;
  api(
    path: string,
    options?: FixtureRequestOptions,
  ): Promise<Response>;
  admin(
    path: string,
    options?: FixtureRequestOptions,
  ): Promise<Response>;
  request(
    path: string,
    options?: FixtureRequestOptions,
  ): Promise<Response>;
  cookie: string | undefined;
  csrf: string;
  seen: SeenTurnOptions[];
  cancelled: number;
  close(): Promise<void>;
}

export interface HealthBody {
  version: string;
  [key: string]: unknown;
}

export interface LoginBody {
  csrf: string;
  [key: string]: unknown;
}

/** 错误体内嵌证据（输入：网关错误响应；输出：nativeEvidence 子对象；预期行为：字段按测试实际断言列出，其余走索引）。 */
export interface NativeEvidenceBody {
  emptyResponseReason?: unknown;
  downgradeReason?: unknown;
  upstreamMessage?: string;
  [key: string]: unknown;
}

export interface ApiErrorObject {
  code: string;
  message: string;
  param?: string | null;
  type?: string;
  upstream_code?: string;
  quota_reason?: string;
  client_action?: string;
  quota_fallback?: unknown;
  nativeEvidence?: NativeEvidenceBody;
  [key: string]: unknown;
}

export interface ApiErrorBody {
  error: ApiErrorObject;
  [key: string]: unknown;
}

/** 用量对象（输入：chat/responses 成功响应；输出：token 计数视图；预期行为：计数为可选数字，细节对象走 unknown）。 */
export interface UsageBody {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; [key: string]: unknown };
  input_tokens_details?: { cached_tokens?: number; [key: string]: unknown };
  estimated?: boolean;
  [key: string]: unknown;
}

export interface ChatToolCallBody {
  id: string;
  index?: number;
  type?: string;
  function?: {
    name: string;
    arguments: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ChatMessageBody {
  role?: string;
  content?: string | null | Array<{ type?: string; text?: string; [key: string]: unknown }>;
  tool_calls?: ChatToolCallBody[];
  annotations?: Array<{
    type?: string;
    url?: string;
    url_citation?: { url: string; title?: string; [key: string]: unknown };
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface ChatChoiceBody {
  index?: number;
  message: ChatMessageBody;
  delta?: ChatMessageBody;
  finish_reason?: string | null;
  [key: string]: unknown;
}

export interface NativeSearchInfoBody {
  googleToolReported?: boolean;
  googleFinalInvocationCount?: number;
  mappedAnnotationCount?: number;
  structuredCitationCount?: number;
  revisionCount?: number;
  provider?: string;
  sources?: Array<{ url?: string; title?: string; [key: string]: unknown }>;
  sourceFormat?: string;
  [key: string]: unknown;
}

/** Chat Completions 成功响应视图（输入：网关 JSON；输出：choices/usage 读取面；预期行为：未列字段走索引）。 */
export interface ChatCompletionBody {
  choices: ChatChoiceBody[];
  model?: string;
  usage: UsageBody;
  error?: ApiErrorObject;
  native_search: NativeSearchInfoBody;
  reasoning_effort?: string;
  reasoning?: { effort?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface ResponseContentPartBody {
  type?: string;
  text: string;
  annotations?: Array<{
    type?: string;
    url?: string;
    url_citation?: { url: string; title?: string; [key: string]: unknown };
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface ResponseOutputEntryBody {
  type?: string;
  call_id?: string;
  id?: string;
  name?: string;
  arguments?: string;
  output?: string;
  content: ResponseContentPartBody[];
  [key: string]: unknown;
}

/** Responses 成功响应视图（输入：网关 JSON；输出：output 读取面；预期行为：条目字段可写以支持测试篡改后回放）。 */
export interface ResponsesBody {
  output: ResponseOutputEntryBody[];
  model?: string;
  status?: string;
  usage: UsageBody;
  error?: ApiErrorObject;
  native_search: NativeSearchInfoBody;
  reasoning?: { effort?: string; [key: string]: unknown };
  [key: string]: unknown;
}

/** 混合 chat/responses 解析视图（输入：测试已知存在的 JSON 字段；输出：任一路由字段可读；预期：仅静态标注，不改运行时值）。 */
export interface NativeSearchResponseBody {
  model?: string;
  choices: ChatChoiceBody[];
  output: ResponseOutputEntryBody[];
  native_search: NativeSearchInfoBody;
  error?: ApiErrorObject;
  usage?: UsageBody;
  incomplete?: boolean;
  incomplete_details: { code?: string; [key: string]: unknown };
  status?: string;
  [key: string]: unknown;
}

/** Responses SSE/事件帧视图（输入：解析后的单条事件 JSON；输出：type/response/item/delta 等字段；预期：仅静态标注）。 */
export interface ResponsesStreamEventBody {
  type?: string;
  response: NativeSearchResponseBody;
  incomplete_details: { code?: string; [key: string]: unknown };
  part?: { annotations?: unknown[]; [key: string]: unknown };
  item?: { type?: string; [key: string]: unknown };
  delta?: string;
  annotation_index?: number;
  annotation?: { url?: string; url_citation?: { url?: string; [key: string]: unknown }; [key: string]: unknown };
  choices?: ChatChoiceBody[];
  native_search?: NativeSearchInfoBody;
  model?: string;
  output?: ResponseOutputEntryBody[];
  incomplete?: boolean;
  error?: ApiErrorObject;
  [key: string]: unknown;
}

/** Chat SSE 增量视图（输入：解析后的单条 chat stream delta；输出：文本与工具调用读取面；预期：仅静态标注）。 */
export interface ChatStreamDeltaBody {
  content?: string | null;
  tool_calls?: ChatToolCallBody[];
  annotations?: ChatMessageBody['annotations'];
  [key: string]: unknown;
}

/** Chat SSE 选项视图（输入：解析后的单条 chat stream choice；输出：delta 与结束原因；预期：仅静态标注）。 */
export interface ChatStreamChoiceBody {
  index?: number;
  delta?: ChatStreamDeltaBody;
  finish_reason?: string | null;
  [key: string]: unknown;
}

/** Chat SSE 帧视图（输入：解析后的单条 chat stream 事件；输出：choices/终止信息读取面；预期：仅静态标注）。 */
export interface ChatStreamEventBody {
  choices?: ChatStreamChoiceBody[];
  incomplete?: boolean;
  error?: ApiErrorObject;
  incomplete_details?: { code?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface ModelEntryBody {
  id: string;
  context_window?: number;
  [key: string]: unknown;
}

export interface ModelsBody {
  data: ModelEntryBody[];
  [key: string]: unknown;
}

export interface CreatedKeyBody {
  id: string;
  key: string;
  [key: string]: unknown;
}

export interface ApiKeyEntryBody {
  id: string;
  key?: string;
  preview?: string;
  copyable?: boolean;
  revokedAt?: string | null;
  [key: string]: unknown;
}

export interface KeysBody {
  keys: ApiKeyEntryBody[];
  [key: string]: unknown;
}

export interface ApiAccountBody {
  id: string;
  label?: string;
  enabled?: boolean;
  status?: string;
  authenticationStatus?: string;
  routingEligible?: boolean;
  modelStates: Record<
    string,
    { state?: string; mode?: number; scope?: string; [key: string]: unknown }
  >;
  lastError?: {
    model?: string;
    nativeEvidence: { upstreamMessage?: unknown; [key: string]: unknown };
    [key: string]: unknown;
  } | null;
  subscription?: {
    tier?: string;
    status?: string;
    nativeTier?: number;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface AccountsBody {
  accounts: ApiAccountBody[];
  [key: string]: unknown;
}

export interface ModelTelemetryByModelBody {
  requests?: number;
  successes?: number;
  failures?: number;
  retries?: number;
  softErrors?: number;
  outputBytes?: number;
  errorCounts?: Record<string, number>;
  [key: string]: unknown;
}

export interface ModelTelemetryBody {
  zeroPromptLogging?: boolean;
  byModel: Record<string, ModelTelemetryByModelBody>;
  [key: string]: unknown;
}

export interface OverviewAccountBody {
  id?: string;
  enabled?: boolean;
  status?: string;
  lastError?: unknown;
  modelStates?: Record<string, { state?: string; [key: string]: unknown }>;
  modelTelemetry?: Record<string, ModelTelemetryByModelBody>;
  quota?: {
    remainingPercent?: number | null;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface OverviewMetricsBody {
  queued?: number;
  active?: number;
  [key: string]: unknown;
}

export interface TrafficShapingBody {
  queuedBytes?: number;
  totalQueued?: number;
  queueEnabled?: boolean;
  downgradeBackoffRetries?: number;
  [key: string]: unknown;
}

export interface OverviewBody {
  version?: string;
  mode?: string;
  toolProtocol?: string;
  models?: string[];
  accounts: OverviewAccountBody[];
  requests: OverviewRequestBody[];
  modelTelemetry: ModelTelemetryBody;
  metrics?: OverviewMetricsBody;
  trafficShaping?: TrafficShapingBody;
  audit?: Array<{ action?: string; [key: string]: unknown }>;
  prefixCache?: { enabled?: boolean; entries?: number; hits?: number; savedWireBytes?: number; fallbacks?: number; [key: string]: unknown };
  requestResumption?: { detached?: number; retained?: number; retainedBytes?: number; pending?: number; resumed?: number; [key: string]: unknown };
  [key: string]: unknown;
}

export interface OverviewProviderFailureBody {
  status?: number;
  code?: string;
  accountId?: string;
  nativeEvidence?: {
    emptyResponseReason?: string;
    downgradeReason?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface RequestTimingAttemptBody {
  outcome?: string;
  firstPublishedTextMs?: number | null;
  firstVerifiedTextMs?: number | null;
  firstTextMs?: number | null;
  startedAtMs: number;
  events?: unknown;
  [key: string]: unknown;
}

export interface RequestTimingsBody {
  attempts: RequestTimingAttemptBody[];
  openToHeadersMs: number;
  firstVerifiedTextMs: number;
  firstPublishedTextMs: number;
  imageDownloadMs?: number | null;
  imageUploadMs?: number | null;
  totalMs: number;
  [key: string]: unknown;
}

export interface OverviewRequestBody {
  id?: string;
  providerFailures: OverviewProviderFailureBody[];
  providerAttempts?: number;
  accountId?: string;
  nativeEvidence?: NativeEvidenceBody;
  timings?: RequestTimingsBody;
  [key: string]: unknown;
}

export interface OverviewSnapshot extends OverviewBody {
  requests: OverviewRequestBody[];
}

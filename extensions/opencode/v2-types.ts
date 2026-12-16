import type {
  OAuthConfig,
  OAuthProfile,
  LoopbackLoginSession,
  RefreshNativeCredentialFunction,
  AcceptGoogleMainTermsFunction,
  FetchPayloadFunction,
  DecodeSubscriptionFunction,
  IdentifyGoogleAccountFunction,
} from './auth.ts';
import type { OpenTurnFunction, UploadImagesFunction } from './fetch.ts';

// 输入：V2 插件宿主契约；输出：插件工厂与 setup 消费视图；预期：仅类型，无运行时副作用。
// 输入：V2 凭据元数据；输出：插件读取的 tier/email 视图；预期：未知字段在 refresh 时保留。
export interface V2CredentialMetadata {
  tier?: unknown;
  tierRpc?: unknown;
  email?: unknown;
  [key: string]: unknown;
}

// 输入：V2 OAuth 凭据；输出：插件消费视图；预期：refresh 为当前账号的刷新令牌。
export interface V2Credential {
  type?: string | undefined;
  methodID?: string | undefined;
  refresh?: string | undefined;
  access?: string | undefined;
  expires?: number | undefined;
  metadata?: V2CredentialMetadata | undefined;
  [key: string]: unknown;
}
export interface V2ResolvedCredential extends V2Credential {
  refresh: string;
}

// 输入：V2 连接对象；输出：连接键计算视图；预期：type/id 可缺失。
export interface V2ConnectionLike {
  type?: unknown;
  id?: unknown;
  [key: string]: unknown;
}

// 输入：V2 事件流条目；输出：事件分类视图；预期：integrationID 可出现在不同层级。
export interface V2PluginEvent {
  type?: unknown;
  data?: { integrationID?: unknown } | undefined;
  properties?: { integrationID?: unknown } | undefined;
  integrationID?: unknown;
  [key: string]: unknown;
}

// 输入：V2 方法规格；输出：宿主注册接口视图；预期：authorize/refresh/label 由插件提供。
interface V2MethodSpec {
  integrationID: string;
  method: { id: string; type: string; label: string };
  authorize: (input: { signal?: AbortSignal | undefined } | undefined) => Promise<{
    url: string;
    instructions: string;
    mode: string;
    callback: Promise<V2OAuthCredential>;
    submit: (redirect: string) => Promise<void>;
  }>;
  refresh: (credential: V2Credential) => Promise<V2OAuthCredential>;
  label: (credential: V2Credential | null | undefined) => string | undefined;
}

// 输入：finalize 后的 OAuth 凭据；输出：宿主保存形状；预期：metadata 仅在非空时出现。
export interface V2OAuthCredential {
  type: 'oauth';
  methodID: string;
  refresh: string;
  access: string;
  expires: number;
  metadata?: V2CredentialMetadata | undefined;
}

// 输入：V2 插件上下文；输出：插件 setup 消费视图；预期：各 transform 可缺失并按需守卫。
export interface V2PluginContext {
  integration: {
    connection?: {
      active?: ((providerID: string) => Promise<V2ConnectionLike | null | undefined>) | undefined;
      resolve?: ((connection: V2ConnectionLike) => Promise<V2Credential | null | undefined>) | undefined;
    } | undefined;
    transform: (fn: (editor: {
      update: (providerID: string, fn: (integration: { name?: string | undefined }) => void) => void;
      method: { update: (spec: V2MethodSpec) => void };
    }) => void) => Promise<unknown>;
  };
  event?: {
    subscribe?: ((options: { signal: AbortSignal }) => AsyncIterable<V2PluginEvent> | null | undefined) | undefined;
  } | undefined;
  model?: {
    reload?: (() => Promise<unknown>) | undefined;
    transform?: ((fn: (editor: {
      list: (providerID: string) => Array<{ id: string; providerID: string }>;
      update: (providerID: string, modelID: string, fn: (draft: { enabled?: boolean | undefined }) => void) => void;
    }) => void) => Promise<unknown>) | undefined;
  } | undefined;
  provider: {
    transform: (fn: (editor: {
      add: (input: { info: Record<string, unknown>; models: unknown[] }) => void;
    }) => void) => Promise<unknown>;
  };
  [key: string]: unknown;
}

// 输入：V2 插件依赖；输出：工厂参数视图；预期：网络与登录依赖均可注入测试替身。
export interface OpenCodeV2PluginDeps {
  env?: NodeJS.ProcessEnv | undefined;
  acceptTerms?: boolean | undefined;
  startLoopbackLogin?: ((config: OAuthConfig, dependencies?: { signal?: AbortSignal | undefined }) => Promise<LoopbackLoginSession>) | undefined;
  refreshNativeCredential?: RefreshNativeCredentialFunction | undefined;
  acceptGoogleMainTerms?: AcceptGoogleMainTermsFunction | undefined;
  fetchGoogleSubscription?: FetchPayloadFunction | undefined;
  fetchGoogleUsageInfo?: FetchPayloadFunction | undefined;
  decodeSubscription?: DecodeSubscriptionFunction | undefined;
  identifyGoogleAccount?: IdentifyGoogleAccountFunction | undefined;
  defaultProfile?: OAuthProfile | undefined;
  openTurn?: OpenTurnFunction | undefined;
  uploadImages?: UploadImagesFunction | undefined;
  now?: (() => number) | undefined;
  timeoutMs?: number | undefined;
  maxBodyBytes?: number | undefined;
  maxTotalBodyBytes?: number | undefined;
}


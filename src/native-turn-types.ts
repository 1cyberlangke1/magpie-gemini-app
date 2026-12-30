import type { CanonicalBody, ProviderResult } from './openai-contract.ts';
import type { CollectInputMessage, ValidatedImageCache } from './image-input.ts';
import type { NativeDirectProvider } from './native-provider.ts';
import type { PromptToolLimits, PromptToolLimitsInput } from './prompt-tool-schema.ts';

export interface NativeTurnEvent {
  type: string;
  bytes?: Buffer | undefined;
  grpcStatus?: number | null | undefined;
  httpStatus?: number | undefined;
  [key: string]: unknown;
}
export interface NativeTurnHandle {
  events: AsyncIterable<NativeTurnEvent>;
  cancel?: (() => void) | undefined;
  getSafeStatus?: (() => Record<string, unknown>) | undefined;
  [key: symbol]: unknown;
}
export type OpenTurnFunction = (token: string, request: Record<string, unknown>) => NativeTurnHandle;
export type WireMessageRenderer = (images: readonly { kind?: unknown; mimeType?: unknown }[]) => Array<{ role: string; content: string }>;
export interface AuthManagerLike {
  getValidAccessToken(accountId: string, options?: { accountTest?: boolean | undefined }): Promise<string>;
  getClientInstanceId?(accountId: string): string | null | undefined;
}
export interface NativeTurnContext {
  timeoutMs?: number | undefined;
  preNormalized?: boolean | undefined;
  imageCache?: ValidatedImageCache | undefined;
  signal?: AbortSignal | null | undefined;
  clientInstanceId?: string | null | undefined;
  postCompleteGraceMs?: number | null | undefined;
  postToolIdleMs?: number | null | undefined;
  postOutputIdleMs?: number | null | undefined;
  postOutputToolIdleMs?: number | null | undefined;
  maxPostOutputThoughtHoldMs?: number | null | undefined;
  openTurn?: OpenTurnFunction | undefined;
  allowTextSnapshotReplacement?: boolean | undefined;
  recoveryCode?: string | null | undefined;
  recoveryReason?: string | null | undefined;
  continuation?: { bytes: Buffer; expectedConvId: string } | null | undefined;
  captureContinuation?: boolean | undefined;
  wireMessages?: CollectInputMessage[] | undefined;
  wireImageOffset?: number | undefined;
  wireRenderMessages?: WireMessageRenderer | undefined;
  incrementalOutput?: boolean | undefined;
  includeThoughts?: boolean | undefined;
  nativeSearchMaxPromptBytes?: number | undefined;
  toolLimits?: PromptToolLimitsInput | PromptToolLimits | null | undefined;
  defaultThinkingLevel?: number | undefined;
  deferToolCalls?: boolean | undefined;
  holdSoftErrorPrefix?: boolean | undefined;
  rejectParallelCallSalvage?: boolean | undefined;
  getOutputCommitState?: (() => { publishedBytes: number; toolCallCount: number; streamCommitted?: boolean | undefined }) | undefined;
  outputMode?: string | undefined;
  accountTest?: boolean | undefined;
  nativeDiagnostic?: unknown;
  timing?: { openStart?: (() => unknown) | undefined; [key: string]: unknown } | undefined;
  [key: string]: unknown;
}
export type NativeDeltaHandler = (event: Record<string, unknown>) => unknown;
export interface NativeToolRunnerRequest {
  provider: NativeDirectProvider;
  accountId: string;
  body: CanonicalBody;
  onDelta: NativeDeltaHandler;
  context: NativeTurnContext;
}
export type NativeToolRunner = (request: NativeToolRunnerRequest) => Promise<NativeTurnResult>;
export type NativeDeleteConversation = (...args: never[]) => unknown;
export type NativeTurnResult = ProviderResult & { [key: string]: unknown };


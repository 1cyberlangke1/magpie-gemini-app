// Read-only GetUserStatus tier lookup. No generation, quota mutation, terms acceptance or retry.
import { buildSubscriptionRequest } from './subscription.ts';
import type { connectHttp2 } from './outbound-proxy.ts';
import { callUnaryGrpc } from './unary-grpc-transport.ts';
import type { UnaryGrpcError, UnaryGrpcResult } from './unary-grpc-transport.ts';

export const SUBSCRIPTION_ORIGIN = 'https://robinfrontend-pa.googleapis.com';
export const SUBSCRIPTION_RPC = '/assistant.mobile.robin.RobinService/GetUserStatus';

/** 输入：错误码与状态；输出：订阅传输错误；行为：仅作结算拒绝原因。 */
export type SubscriptionFailure = UnaryGrpcError;
export type SubscriptionTransportResult = UnaryGrpcResult;
export interface FetchGoogleSubscriptionOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
}

export function fetchGoogleSubscription(
  accessToken: string,
  { signal, timeoutMs = 10000, connect }: FetchGoogleSubscriptionOptions = {},
): Promise<SubscriptionTransportResult> {
  return callUnaryGrpc({
    origin: SUBSCRIPTION_ORIGIN,
    rpcPath: SUBSCRIPTION_RPC,
    accessToken,
    errorPrefix: 'SUBSCRIPTION',
    requestPayload: buildSubscriptionRequest,
    signal,
    timeoutMs,
    connect,
  });
}

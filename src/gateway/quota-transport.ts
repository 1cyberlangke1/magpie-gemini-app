// Read-only Google quota RPC; no generation, quota reset, retry, redirects or model switching.
import type { connectHttp2 } from './outbound-proxy.ts';
import { callUnaryGrpc } from './unary-grpc-transport.ts';
import type { UnaryGrpcError, UnaryGrpcEvidence, UnaryGrpcResult } from './unary-grpc-transport.ts';

export const QUOTA_ORIGIN = 'https://robinfrontend-pa.googleapis.com';
export const QUOTA_RPC = '/assistant.mobile.robin.RobinService/GetUsageInfo';

/** 输入：错误码与状态；输出：带 quotaEvidence 槽位的错误；行为：证据在结算时回填。 */
export interface QuotaFailure extends UnaryGrpcError {
  quotaEvidence?: UnaryGrpcEvidence;
}
export type QuotaUsageResult = UnaryGrpcResult;
export interface FetchGoogleUsageInfoOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
}

export function fetchGoogleUsageInfo(
  accessToken: string,
  { signal, timeoutMs = 10000, connect }: FetchGoogleUsageInfoOptions = {},
): Promise<QuotaUsageResult> {
  return callUnaryGrpc<QuotaFailure>({
    origin: QUOTA_ORIGIN,
    rpcPath: QUOTA_RPC,
    accessToken,
    errorPrefix: 'QUOTA',
    signal,
    timeoutMs,
    connect,
    attachEvidence: (error, evidence) => { error.quotaEvidence = evidence; },
  });
}

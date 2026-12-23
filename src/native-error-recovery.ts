import { ProtocolError, protocolError, errorCode } from './tool-protocol.ts';
import { errorField } from './gateway/native-media-errors.ts';

export const commonPrefixBytes = (prior: string, next: string): number => {
  const limit = Math.min(prior.length, next.length);
  let i = 0;
  while (i < limit && prior.charCodeAt(i) === next.charCodeAt(i)) i++;
  if (i > 0 && prior.charCodeAt(i - 1) >= 0xd800 && prior.charCodeAt(i - 1) <= 0xdbff) i--;
  return Buffer.byteLength(prior.slice(0, i));
};
export const failWithEvidence = (code: string, evidence: Record<string, unknown>): never => {
  throw Object.assign(protocolError(code, 502), { nativeEvidence: evidence });
};
const TRANSPORT_ERRORS = new Set(['NATIVE_CONNECTION_FAILED', 'NATIVE_STREAM_FAILED', 'NATIVE_STREAM_RESET', 'NATIVE_STREAM_CLOSED_EARLY', 'NATIVE_HTTP_REJECTED', 'NATIVE_INVALID_STATUS', 'NATIVE_RECEIVE_LIMIT', 'NATIVE_FRAME_REJECTED', 'NATIVE_READER_BUSY']);
export function safeFailure(error: unknown): ProtocolError {
  if (error instanceof ProtocolError) return error;
  const code = errorCode(error);
  if (code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'NATIVE_QUOTA_INSUFFICIENT') {
    const out = protocolError(code, 429);
    const quotaInfo = errorField(error, 'quotaInfo');
    if (quotaInfo && typeof quotaInfo === 'object') Object.assign(out, { quotaInfo });
    return out;
  }
  if (code === 'NATIVE_PERMISSION_OR_AUTH') return protocolError('NATIVE_PERMISSION_OR_AUTH', 403);
  if (code === 'NATIVE_CREDENTIAL_REQUIRED') return protocolError('NATIVE_CREDENTIAL_REQUIRED', 503);
  if (code === 'NATIVE_UPSTREAM_UNAVAILABLE') return protocolError('NATIVE_UPSTREAM_UNAVAILABLE', 503);
  if (code === 'ACCOUNT_LOGIN_REQUIRED') return protocolError('ACCOUNT_LOGIN_REQUIRED', 401);
  if (code === 'OAUTH_REFRESH_FAILED') return protocolError('OAUTH_REFRESH_FAILED', 502);
  if (code === 'REQUEST_CANCELLED' || code === 'NATIVE_TRANSPORT_ABORTED' || errorField(error, 'name') === 'AbortError') return protocolError('NATIVE_TURN_ABORTED', 499);
  if (code === 'NATIVE_TRANSPORT_TIMEOUT' || code === 'NATIVE_TURN_TIMEOUT') return protocolError('NATIVE_TURN_TIMEOUT', 504);
  if (code === 'RESPONSE_TOO_LARGE') return protocolError('RESPONSE_TOO_LARGE', 502);
  return protocolError(code !== undefined && TRANSPORT_ERRORS.has(code) ? code : 'NATIVE_TURN_FAILED', 502);
}

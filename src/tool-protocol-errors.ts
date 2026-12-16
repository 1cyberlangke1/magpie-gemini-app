/** Caller-owned PROMPT tool protocol, not native function calling.
 * A call requests caller execution; it is never evidence of execution.
 * Tool-call blocks outside quoted/ordinary code request execution, including examples.
 * Inline code references are text; legacy prose-prefixed opening blocks are supported.
 */
import { errorCode } from './prompt-tool-schema.ts';
import type { JsonValue } from './prompt-tool-schema.ts';

export type { JsonValue };

// Input: unknown. Output: true iff plain object (Object.prototype or null proto).
// Expected: type predicate narrows to Record<string, unknown> for safe key access.
export const plainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Reflect.getPrototypeOf(value));

export class ProtocolError extends Error {
  code: string;
  status: number;
  param: string | null;
  type: string;
  toolProtocolReason?: string;
  postFenceOffset?: number;
  nativeEvidence?: unknown;
  partialResult?: unknown;
  unverifiedOutput?: boolean;
  postToolIdleStall?: boolean;
  postOutputIdleStall?: boolean;
  constructor(code: string, status: number = 400, param: string | null = null) {
    super(status >= 500 || status === 429 || status === 499 ? 'Native response failed verification' : 'Unsupported or invalid request');
    this.code = code; this.status = status;
    this.param = typeof param === 'string' ? param : null;
    this.type = status === 429 ? 'rate_limit_error' : status >= 500 || status === 499 ? 'api_error' : 'invalid_request_error';
  }
}
export const protocolError = (code: string, status: number = 400, param: string | null = null): ProtocolError => new ProtocolError(code, status, param);
export const fail = (code: string, status: number = 400, param: string | null = null): never => { throw protocolError(code, status, param); };

// Input: unknown thrown value. Output: string `param` field or null. Expected: never throws.
export function errorParam(errorValue: unknown): string | null {
  if (errorValue && typeof errorValue === 'object' && 'param' in errorValue) {
    const param = (errorValue as { param?: unknown }).param;
    return typeof param === 'string' ? param : null;
  }
  return null;
}
export { errorCode };

export const TOOL_JSON_REASONS = Object.freeze([
  'multiple_root_values',
  'raw_newline_in_string',
  'control_char_in_string',
  'invalid_escape',
  'unexpected_token_after_string',
  'trailing_comma',
  'unterminated_json',
  'duplicate_key',
  'nonfinite_number',
  'invalid_surrogate',
  'limit_exceeded',
  'invalid_syntax',
]);


// Bounded best-effort deletion of a single Robin conversation created by this turn.
// Never lists, reads, or touches any conversation ID other than the one supplied.
import { lengthDelimited as m } from "../../native-wire/protobuf.ts";
import { connectHttp2 } from "./outbound-proxy.ts";
import { hasControlChars } from '../text-guards.ts';
import { sendUnaryGrpcRaw } from './unary-grpc-transport.ts';

export const DELETE_CONVERSATION_RPC =
  "/assistant.mobile.robin.RobinService/DeleteConversation";
const ORIGIN = "https://robinfrontend-pa.googleapis.com";
const MAX_CLEANUP_RESPONSE_BYTES = 64 * 1024;

/** 输入：任意值；输出：是否为合法会话 ID；行为：仅认无空白/控制符的短字符串。 */
export function isValidConversationId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 256 &&
    !hasControlChars(value) &&
    !/\s/.test(value)
  );
}

/** 输入：令牌/会话 ID/选项；输出：清理结果；行为：尽力删除，失败不抛错。 */
export type DeleteNativeConversationResult = { ok: true } | { ok: false; code: string };
export interface DeleteNativeConversationOptions {
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
}
export async function deleteNativeConversation(
  accessToken: unknown,
  conversationId: unknown,
  { timeoutMs = 5000, connect = connectHttp2 }: DeleteNativeConversationOptions = {},
): Promise<DeleteNativeConversationResult> {
  if (
    typeof accessToken !== "string" ||
    !accessToken ||
    accessToken.length > 65536 ||
    /\s/.test(accessToken)
  ) {
    return { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" };
  }
  if (!isValidConversationId(conversationId)) {
    return { ok: false, code: "CLEANUP_INVALID_CONVERSATION_ID" };
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) {
    return { ok: false, code: "CLEANUP_INVALID_TIMEOUT" };
  }

  const outcome = await sendUnaryGrpcRaw({
    origin: ORIGIN,
    rpcPath: DELETE_CONVERSATION_RPC,
    accessToken,
    payload: m(1, Buffer.from(conversationId, "utf8")),
    timeoutMs,
    maxRawBytes: MAX_CLEANUP_RESPONSE_BYTES,
    connect,
  });

  if (outcome.failure) {
    switch (outcome.failure) {
      case 'TIMEOUT': return { ok: false, code: "CLEANUP_TIMEOUT" };
      case 'CONNECTION_FAILED': return { ok: false, code: "CLEANUP_CONNECTION_FAILED" };
      case 'RESPONSE_TOO_LARGE': return { ok: false, code: "CLEANUP_RESPONSE_TOO_LARGE" };
      case 'INVALID_FRAME':
      case 'MULTIPLE_FRAMES': return { ok: false, code: "CLEANUP_MALFORMED_RESPONSE" };
      case 'STREAM_RESET': return { ok: false, code: "CLEANUP_STREAM_RESET" };
      case 'STREAM_FAILED':
      case 'STREAM_ABORTED': return { ok: false, code: "CLEANUP_STREAM_FAILED" };
      default: return { ok: false, code: "CLEANUP_CLOSED_EARLY" };
    }
  }
  if (!outcome.invalidStatus && outcome.httpStatus === 200 && outcome.grpcStatus === 0) {
    return { ok: true };
  }
  return { ok: false, code: "CLEANUP_REJECTED" };
}

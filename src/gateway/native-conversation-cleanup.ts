// Bounded best-effort deletion of a single Robin conversation created by this turn.
// Never lists, reads, or touches any conversation ID other than the one supplied.
import { lengthDelimited as m } from "../../native-wire/protobuf.ts";
import { frameGrpcMessage, GrpcMessageReader } from "../../native-wire/robin-current.ts";
import { connectHttp2, resolveOutboundUserAgent } from "./outbound-proxy.ts";
import type http2 from "node:http2";
import { bestEffort } from '../best-effort.ts';
import { hasControlChars } from '../text-guards.ts';

export const DELETE_CONVERSATION_RPC =
  "/assistant.mobile.robin.RobinService/DeleteConversation";
const ORIGIN = "https://robinfrontend-pa.googleapis.com";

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

  return new Promise<DeleteNativeConversationResult>((resolve) => {
    let client: http2.ClientHttp2Session | undefined, request: http2.ClientHttp2Stream | undefined;
    let settled = false;
    let httpStatus: number | null = null;
    let grpcStatus: number | null = null;
    let invalidStatus = false;
    let receivedBytes = 0;
    let frameCount = 0;
    const MAX_CLEANUP_RESPONSE_BYTES = 64 * 1024;
    const reader = new GrpcMessageReader();
    const finish = (result: DeleteNativeConversationResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bestEffort(() => { request?.close(); });
      bestEffort(() => { client?.destroy(); });
      resolve(result);
    };
    const onHeaders = (headers: Record<string, string | string[] | undefined>): void => {
      if (headers[":status"] !== undefined) {
        const parsed = Number(headers[":status"]);
        if (Number.isInteger(parsed)) httpStatus = parsed;
        else invalidStatus = true;
      }
      if (headers["grpc-status"] !== undefined) {
        const raw = String(headers["grpc-status"]);
        if (/^\d{1,2}$/.test(raw) && Number(raw) <= 16) grpcStatus = Number(raw);
        else invalidStatus = true;
      }
    };
    const timer = setTimeout(() => { finish({ ok: false, code: "CLEANUP_TIMEOUT" }); }, timeoutMs);
    timer.unref();
    try {
      client = connect(ORIGIN);
      client.on("error", () => { finish({ ok: false, code: "CLEANUP_CONNECTION_FAILED" }); });
      client.on("close", () => {
        if (!settled) finish({ ok: false, code: "CLEANUP_CLOSED_EARLY" });
      });
      request = client.request({
        ":method": "POST",
        ":path": DELETE_CONVERSATION_RPC,
        authorization: "Bearer " + accessToken,
        "content-type": "application/grpc",
        te: "trailers",
        "grpc-timeout": `${String(timeoutMs)}m`,
        "user-agent": resolveOutboundUserAgent(),
      });
      request.on("response", onHeaders);
      request.on("trailers", onHeaders);
      request.on("data", (chunk) => {
        if (settled) return;
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_CLEANUP_RESPONSE_BYTES) {
          finish({ ok: false, code: "CLEANUP_RESPONSE_TOO_LARGE" });
          return;
        }
        try {
          const frames = reader.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          frameCount += frames.length;
          if (frameCount > 1) {
            finish({ ok: false, code: "CLEANUP_MALFORMED_RESPONSE" });
            return;
          }
        } catch {
          finish({ ok: false, code: "CLEANUP_MALFORMED_RESPONSE" });
        }
      });
      request.on("error", () => { finish({ ok: false, code: "CLEANUP_STREAM_FAILED" }); });
      request.on("close", () => {
        if (!settled) finish({ ok: false, code: "CLEANUP_CLOSED_EARLY" });
      });
      request.on("end", () => {
        if (settled) return;
        const rstCode = request?.rstCode;
        if (Number.isInteger(rstCode) && typeof rstCode === "number" && rstCode > 0) {
          finish({ ok: false, code: "CLEANUP_STREAM_RESET" });
          return;
        }
        try {
          reader.finish();
        } catch {
          finish({ ok: false, code: "CLEANUP_MALFORMED_RESPONSE" });
          return;
        }
        if (!invalidStatus && httpStatus === 200 && grpcStatus === 0) {
          finish({ ok: true });
        } else {
          finish({ ok: false, code: "CLEANUP_REJECTED" });
        }
      });
      request.end(frameGrpcMessage(m(1, Buffer.from(conversationId, "utf8"))));
    } catch {
      finish({ ok: false, code: "CLEANUP_CONNECTION_FAILED" });
    }
  });
}

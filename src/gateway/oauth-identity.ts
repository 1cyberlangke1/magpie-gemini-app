import { fault } from "./oauth-client-defaults.ts";
import { fetchWithProxy } from "./outbound-proxy.ts";
import { hasControlChars } from "../text-guards.ts";

/** 输入：Google userinfo JSON；输出：邮箱与主题；行为：校验失败抛 FaultError。 */
export interface GoogleIdentityData {
  email_verified?: unknown;
  email?: unknown;
  sub?: unknown;
  [key: string]: unknown;
}
export interface GoogleIdentity {
  email: string;
  subject: string;
}
/** 输入：固定 Google 端点与最小请求形状；输出：Web Response；行为：可注入测试 mock。 */
export type IdentityFetch = (
  url: string,
  init: { headers: Record<string, string>; redirect: "error"; signal: AbortSignal },
) => Promise<Response>;
export interface IdentifyGoogleAccountOptions {
  fetchImpl?: IdentityFetch;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
}
function isIdentityData(value: unknown): value is GoogleIdentityData {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function validateIdentity(data: unknown): GoogleIdentity {
  if (
    !isIdentityData(data) ||
    data.email_verified !== true ||
    typeof data.email !== "string" ||
    data.email.length > 254 ||
    hasControlChars(data.email) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email) ||
    typeof data.sub !== "string" ||
    !/^[A-Za-z0-9_-]{1,255}$/.test(data.sub)
  )
    throw fault("GOOGLE_VERIFIED_EMAIL_REQUIRED", 502);
  return { email: data.email, subject: data.sub };
}

// Fixed Google endpoint; never follow redirects or disclose response bodies.
export async function identifyGoogleAccount(
  tokens: { accessToken?: unknown } | null | undefined,
  { fetchImpl = fetchWithProxy, timeoutMs = 8000, signal }: IdentifyGoogleAccountOptions = {},
): Promise<GoogleIdentity> {
  if (
    typeof tokens?.accessToken !== "string" ||
    !tokens.accessToken ||
    /[\r\n]/.test(tokens.accessToken)
  )
    throw fault("GOOGLE_IDENTITY_UNAVAILABLE", 502);
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const boundedSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    const response = await fetchImpl(
      "https://www.googleapis.com/oauth2/v3/userinfo",
      {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
        redirect: "error",
        signal: boundedSignal,
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw fault("GOOGLE_IDENTITY_UNAVAILABLE", 502);
    }
    const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
    if (!reader) throw fault("GOOGLE_IDENTITY_UNAVAILABLE", 502);
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > 32768) {
          await reader.cancel();
          throw fault("GOOGLE_IDENTITY_UNAVAILABLE", 502);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return validateIdentity(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (error) {
    if (error instanceof Error && (error as { code?: unknown }).code === "GOOGLE_VERIFIED_EMAIL_REQUIRED") throw error;
    throw fault("GOOGLE_IDENTITY_UNAVAILABLE", 502);
  }
}

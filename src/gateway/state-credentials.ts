// Admin password records and API key digests/masking (input: raw secret; output: salted record or masked preview).
import crypto from 'node:crypto';
import { fault } from './oauth-client-defaults.ts';


export interface PasswordRecord {
  salt: string;
  hash: string;
}

export function passwordRecord(password: unknown): PasswordRecord {
  if (
    typeof password !== "string" ||
    password.length < 12 ||
    password.length > 256
  )
    throw fault("ADMIN_PASSWORD_MIN_12_CHARS");
  const salt = crypto.randomBytes(24).toString("hex");
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString("hex") };
}
export const digest = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
export const equal = (a: unknown, b: unknown): boolean =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.length === b.length &&
  crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function maskKey(secret: unknown): string | null {
  if (typeof secret !== "string" || !secret) return null;
  return secret.length >= 12
    ? `${secret.slice(0, 6)}••••••${secret.slice(-4)}`
    : "••••••••";
}

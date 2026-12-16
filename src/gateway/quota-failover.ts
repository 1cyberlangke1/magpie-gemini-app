// Verified native BardModeDowngradeReason values, not inferred from model identity.
export const QUOTA_DOWNGRADE_REASONS = Object.freeze({
  2: 'QUOTA_EXHAUSTED',
  3: 'FAST_FLASH_QUOTA_EXHAUSTED',
  6: 'GXU_QUOTA_EXHAUSTED',
  8: 'GXU_BUDGET_LOW',
});
/** 输入：降级原因码；输出：配额错误码或 null；行为：非已验证原因不猜测。 */
export function quotaDowngradeCode(reason: unknown): string | null {
  if (!Number.isSafeInteger(reason) || typeof reason !== 'number' || !Object.hasOwn(QUOTA_DOWNGRADE_REASONS, reason)) return null;
  return reason === 8 ? 'NATIVE_QUOTA_INSUFFICIENT' : 'NATIVE_QUOTA_EXHAUSTED';
}
/** 输入：未知错误值；输出：是否显式配额失败；行为：仅认 status/code 同时匹配。 */
export function isExplicitQuotaFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { status?: unknown; code?: unknown };
  return candidate.status === 429 && (candidate.code === 'NATIVE_QUOTA_EXHAUSTED' || candidate.code === 'NATIVE_QUOTA_INSUFFICIENT');
}
/** 输入：未知错误值；输出：是否暂态配额降级；行为：仅认 429+INSUFFICIENT。 */
export function isTransientQuotaDowngrade(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { status?: unknown; code?: unknown };
  return candidate.status === 429 && candidate.code === 'NATIVE_QUOTA_INSUFFICIENT';
}

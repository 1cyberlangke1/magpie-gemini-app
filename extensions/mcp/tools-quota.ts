import { MODEL_SPECS } from '../../src/openai-contract.ts';
import { sortQuotaUsageRows as sortQuotaUsageRowsImpl } from '../../src/gateway/quota.ts';
import { isModelExcludedForTier } from '../../src/gateway/subscription.ts';

// 输入：配额行；输出：展示层消费视图；预期：百分比可缺失并显示 N/A。
export interface QuotaUsageRow {
  label?: string | null | undefined;
  providerPercent?: number | null | undefined;
  providerTimestamp?: string | null | undefined;
  [key: string]: unknown;
}
export interface DecodedUsageInfo {
  usageRows?: QuotaUsageRow[] | null | undefined;
  [key: string]: unknown;
}

// 输入：上游实现；输出：本地类型视图；预期：运行时函数不变，仅收紧签名并隔离 src 类型演进。
const sortQuotaUsageRows = sortQuotaUsageRowsImpl as (rows: QuotaUsageRow[]) => QuotaUsageRow[];
const isModelExcludedForTierTyped = isModelExcludedForTier as (model: string, tier: unknown) => boolean;

// 输入：MODEL_SPECS；输出：允许直接选择的模型列表；预期：与原 tools.ts 的冻结列表一致。
export const ALLOWED_DIRECT_MODELS = Object.freeze(Object.keys(MODEL_SPECS));

export const SUBSCRIPTION_LABELS: Record<string, string> = Object.freeze({
  free: 'Free',
  plus: 'AI Plus',
  pro: 'AI Pro',
  ultra: 'AI Ultra',
  ultra_neon: 'Ultra/Neon',
});

// 输入：用量与订阅信息；输出：可读配额文本；预期：无用量行时仅显示订阅头或空提示。
export function formatQuotaDisplay(
  usageInfo: DecodedUsageInfo | null | undefined,
  subscriptionInfo: { tier?: string | undefined } | null | undefined,
): string {
  const tier = subscriptionInfo?.tier;
  const label = tier && tier !== 'unknown' ? SUBSCRIPTION_LABELS[tier] || tier : null;
  const header = label
    ? tier === 'free'
      ? `Gemini Subscription: ${label} (available model: gemini-auto)`
      : `Gemini Subscription: ${label}`
    : null;
  if (!usageInfo?.usageRows?.length) {
    const emptyMsg = 'No active quota limits reported for this account.';
    return header ? `${header}\n${emptyMsg}` : emptyMsg;
  }
  const lines = sortQuotaUsageRows(usageInfo.usageRows).map((row) => {
    const pct: unknown = row.providerPercent;
    if (typeof pct !== 'number' || !Number.isFinite(pct)) {
      const reset = row.providerTimestamp ? ` (resets: ${row.providerTimestamp})` : '';
      return `• ${row.label || 'Usage'}: N/A${reset}`;
    }
    const used = Math.round(pct);
    const remaining = Math.max(0, Math.min(100, 100 - used));
    const reset = row.providerTimestamp ? ` (resets: ${row.providerTimestamp})` : '';
    return `• ${row.label || 'Usage'}: ${String(remaining)}% remaining (${String(used)}% used)${reset}`;
  });
  const body = `Gemini Quota:\n${lines.join('\n')}`;
  return header ? `${header}\n${body}` : body;
}

// 输入：层级与订阅来源；输出：该层级可用模型；预期：仅官方 GetUserStatus 层级被确认。
export function eligibleModelsForTier(tier: string | null | undefined, subscriptionRpc: string | null | undefined): string[] {
  const confirmed = subscriptionRpc === 'GetUserStatus' ? tier : 'unknown';
  if (confirmed === 'free') return ['gemini-auto'];
  if (confirmed === 'unknown') return [];
  return ALLOWED_DIRECT_MODELS.filter((model) => !isModelExcludedForTierTyped(model, confirmed));
}

// 输入：层级与订阅来源；输出：auto 解析模型或 null；预期：未确认层级不猜测。
export function autoResolvedModelForTier(tier: string | null | undefined, subscriptionRpc: string | null | undefined): string | null {
  const confirmed = subscriptionRpc === 'GetUserStatus' ? tier : 'unknown';
  if (confirmed === 'unknown') return null;
  if (confirmed === 'free') return 'gemini-auto';
  return isModelExcludedForTierTyped('gemini-neon', confirmed) ? 'gemini-hydrogen' : 'gemini-neon';
}

// 输入：用量信息；输出：结构化配额行（最多 32）；预期：无百分比时 used/remaining 为 null。
export function toStructuredQuotaRows(usageInfo: DecodedUsageInfo | null | undefined): Array<{
  label: string;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetText: string | null;
  valueText: string | null;
}> {
  if (!Array.isArray(usageInfo?.usageRows)) return [];
  return sortQuotaUsageRows(usageInfo.usageRows).slice(0, 32).map((row) => {
    const pct: unknown = row.providerPercent;
    const hasPct = typeof pct === 'number' && Number.isFinite(pct);
    const usedPercent = hasPct ? Math.max(0, Math.min(100, Math.round(pct))) : null;
    const remainingPercent = usedPercent === null ? null : Math.max(0, Math.min(100, 100 - usedPercent));
    return {
      label: typeof row.label === 'string' && row.label ? row.label : 'Usage window',
      remainingPercent,
      usedPercent,
      resetText: typeof row.providerTimestamp === 'string' && row.providerTimestamp ? row.providerTimestamp : null,
      valueText: remainingPercent === null ? 'N/A' : null,
    };
  });
}

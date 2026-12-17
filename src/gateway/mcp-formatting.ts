// Human-readable MCP formatting helpers (input: citations / pool snapshots; output: Markdown/text).

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function formatScalar(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return 'unknown';
}

export function formatMcpCitationsMarkdown(annotations: unknown): string {
  if (!Array.isArray(annotations) || !annotations.length) return '';
  const items: unknown[] = annotations;
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of items) {
    const itemRecord = asRecord(item);
    if (!itemRecord) continue;
    const rawCitation = itemRecord.url_citation;
    const citation = asRecord(rawCitation !== undefined && rawCitation !== null ? rawCitation : itemRecord);
    const url = trimmedString(citation?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = trimmedString(citation?.title) || url;
    lines.push(`- [${title}](${url})`);
  }
  return lines.length ? `\n\n### Sources\n${lines.join('\n')}` : '';
}

export interface GatewayOverviewData {
  availability?: { eligibleAccounts?: unknown; verifiedAccounts?: unknown } | null | undefined;
  version?: unknown;
  ready?: unknown;
  [key: string]: unknown;
}

export interface QuotaSummaryAccount {
  subscription?: { tier?: unknown } | null | undefined;
  quota?: { remainingPercent?: unknown; usageRows?: unknown; budgets?: unknown; source?: unknown } | null | undefined;
  [key: string]: unknown;
}

export function formatGatewayPoolQuotaSummary({ overviewData, accountsList = [] }: { overviewData?: GatewayOverviewData | null | undefined; accountsList?: QuotaSummaryAccount[] | undefined } = {}): string {
  const avail = overviewData?.availability || {};
  const tierCounts = new Map<string, number>();
  let remainingKnown = 0;
  let remainingSum = 0;
  let snapshotCount = 0;
  let usageRowsAccountCount = 0;
  for (const acc of accountsList) {
    const rawTier = acc.subscription?.tier;
    const tier = typeof rawTier === 'string' && rawTier ? rawTier : 'unknown';
    tierCounts.set(tier, (tierCounts.get(tier) || 0) + 1);
    const q = acc.quota;
    const pct = q?.remainingPercent;
    const hasRows = Array.isArray(q?.usageRows) && q.usageRows.length > 0;
    const hasBudgets = Array.isArray(q?.budgets) && q.budgets.length > 0;
    const hasOfficialSnapshot = Boolean(q && (typeof pct === 'number' || hasRows || hasBudgets || q.source === 'official'));
    if (hasOfficialSnapshot) snapshotCount++;
    if (hasRows || hasBudgets) usageRowsAccountCount++;
    if (typeof pct === 'number' && Number.isFinite(pct)) {
      remainingKnown++;
      remainingSum += pct;
    }
  }
  const version = overviewData?.version ? formatScalar(overviewData.version) : 'unknown';
  const eligible = formatScalar(avail.eligibleAccounts ?? 0);
  const verified = formatScalar(avail.verifiedAccounts ?? 0);
  const lines = [
    `Gemini App2API Pool Status (v${version})`,
    `- Ready: ${overviewData?.ready ? 'yes' : 'no'}`,
    `- Eligible accounts: ${eligible} / ${String(accountsList.length)} total (${verified} verified)`,
  ];
  if (tierCounts.size) {
    const tiers = [...tierCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, n]) => `${k}: ${String(n)}`)
      .join(', ');
    lines.push(`- Subscription tiers: ${tiers}`);
  }
  if (remainingKnown > 0) {
    lines.push(`- Saved remaining quota (avg across ${String(remainingKnown)} account(s)): ${String(Math.round(remainingSum / remainingKnown))}%`);
  } else if (snapshotCount > 0) {
    lines.push(
      `- Saved quota snapshots: ${String(snapshotCount)} account(s) recorded${usageRowsAccountCount ? ` (${String(usageRowsAccountCount)} with detailed usage windows/budgets, not reducible to a single percentage; inspect in /admin Accounts)` : ''}`,
    );
  } else {
    lines.push('- Saved quota snapshots: none recorded yet (refresh in /admin Accounts to fetch live Google usage)');
  }
  return lines.join('\n');
}

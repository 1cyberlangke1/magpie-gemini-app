// Human-readable MCP formatting helpers (input: citations / pool snapshots; output: Markdown/text).

export function formatMcpCitationsMarkdown(annotations: unknown): string {
  if (!Array.isArray(annotations) || !annotations.length) return '';
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of annotations) {
    const citation = item?.url_citation ?? item;
    const url = typeof citation?.url === 'string' ? citation.url.trim() : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = typeof citation?.title === 'string' && citation.title.trim() ? citation.title.trim() : url;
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
    const rawTier = acc?.subscription?.tier;
    const tier = typeof rawTier === 'string' && rawTier ? rawTier : 'unknown';
    tierCounts.set(tier, (tierCounts.get(tier) || 0) + 1);
    const q = acc?.quota;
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
  const lines = [
    `Gemini App2API Pool Status (v${overviewData?.version || 'unknown'})`,
    `- Ready: ${overviewData?.ready ? 'yes' : 'no'}`,
    `- Eligible accounts: ${avail.eligibleAccounts ?? 0} / ${accountsList.length} total (${avail.verifiedAccounts ?? 0} verified)`,
  ];
  if (tierCounts.size) {
    const tiers = [...tierCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, n]) => `${k}: ${n}`)
      .join(', ');
    lines.push(`- Subscription tiers: ${tiers}`);
  }
  if (remainingKnown > 0) {
    lines.push(`- Saved remaining quota (avg across ${remainingKnown} account(s)): ${Math.round(remainingSum / remainingKnown)}%`);
  } else if (snapshotCount > 0) {
    lines.push(
      `- Saved quota snapshots: ${snapshotCount} account(s) recorded${usageRowsAccountCount ? ` (${usageRowsAccountCount} with detailed usage windows/budgets, not reducible to a single percentage; inspect in /admin Accounts)` : ''}`,
    );
  } else {
    lines.push('- Saved quota snapshots: none recorded yet (refresh in /admin Accounts to fetch live Google usage)');
  }
  return lines.join('\n');
}

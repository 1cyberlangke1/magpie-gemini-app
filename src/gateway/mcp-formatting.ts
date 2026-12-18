// Human-readable MCP formatting helpers (input: citations / pool snapshots; output: Markdown/text).

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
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

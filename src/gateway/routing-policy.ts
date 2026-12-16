import { fault } from './state.ts';

// null = the ordinary product default; [] = explicitly deny all model routing.
// IDs remain private configuration, not a positional A/B label or model evidence.
export function normalizeRoutingAccountIds(value: unknown = null): readonly string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 128) throw fault('INVALID_ROUTING_ACCOUNT_IDS', 400);
  const ids: readonly unknown[] = value;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || seen.has(id)) {
      throw fault('INVALID_ROUTING_ACCOUNT_IDS', 400);
    }
    seen.add(id);
    result.push(id);
  }
  return Object.freeze(result);
}

export function parseRoutingAccountIds(value: unknown): readonly string[] | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || Buffer.byteLength(value) > 16 * 1024)
    throw fault('INVALID_ROUTING_ACCOUNT_IDS', 400);
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw fault('INVALID_ROUTING_ACCOUNT_IDS', 400); }
  // An explicitly supplied null/blank must not silently disable a restriction.
  if (!Array.isArray(parsed)) throw fault('INVALID_ROUTING_ACCOUNT_IDS', 400);
  return normalizeRoutingAccountIds(parsed);
}

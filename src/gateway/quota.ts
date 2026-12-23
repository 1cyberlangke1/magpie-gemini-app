import { callUnaryGrpc, ROBIN_ORIGIN } from './unary-grpc-transport.ts';
import type { UnaryGrpcCallOptions, UnaryGrpcError, UnaryGrpcEvidence, UnaryGrpcResult } from './unary-grpc-transport.ts';
import { decodeBoundedVarint, findUniqueField, parse } from "../../native-wire/protobuf.ts";
import { canonicalModel } from "../openai-models.ts";

const MAX = 1024 * 1024;
const text = new TextDecoder("utf-8", { fatal: true });
/** 输入：无；输出：永不返回（抛错）；行为：配额元数据错误统一码。 */
function fail(): never { throw Object.assign(new Error("INVALID_QUOTA_METADATA"), { code: "INVALID_QUOTA_METADATA" }); }
type ProtoFieldList = ReturnType<typeof parse>;
function fields(bytes: unknown, limit: number = MAX): ProtoFieldList {
  if (!Buffer.isBuffer(bytes) || bytes.length > limit) fail();
  try { return parse(bytes); } catch { fail(); }
}
const one = (list: ProtoFieldList, n: number, wire: number): ProtoFieldList[number] | null =>
  findUniqueField(list, n, () => fail(), wire) ?? null;
function integer(f: ProtoFieldList[number] | null, max: number = Number.MAX_SAFE_INTEGER): number | null {
  if (!f) return null;
  try { return decodeBoundedVarint(f.payload, max); } catch { fail(); }
}
export interface QuotaBudget {
  sourcePath: string;
  available: number | null;
  max: number | null;
  remainingPercent: number | null;
  providerPercent: number | null;
  unit: number | null;
  refillAt: string | null;
  scope: string;
}
export interface QuotaRefill {
  sourcePath: string;
  refillAt: string | null;
  action?: number;
  featureMode?: number;
}
export interface QuotaHelpItem { label: string; description: string }
export type QuotaUsageRow = {
  label: string;
  providerPercent: number | null;
  percentMeaning: string;
  providerTimestamp: string | null;
  timestampMeaning: string;
  groupType: number | null;
  sourcePath: string;
  helpTitle: string;
  helpItems: QuotaHelpItem[];
}
export interface SafeQuotaUsageRow extends Omit<QuotaUsageRow, "sourcePath"> { sourcePath: string | null }
export interface SafeQuota {
  source: string;
  status: string;
  updatedAt: string | null;
  budgetsUpdatedAt: string | null;
  refillsUpdatedAt: string | null;
  usageUpdatedAt: string | null;
  lastAttemptAt: string | null;
  errorCode: string | null;
  budgets: QuotaBudget[];
  refills: QuotaRefill[];
  usageRows: SafeQuotaUsageRow[];
  provider: string;
  remainingPercent: number | null;
  observedModel?: string;
}
export interface PassiveQuotaObservation {
  source: string;
  status: string;
  updatedAt: string | null;
  budgetsUpdatedAt?: string | null;
  refillsUpdatedAt?: string | null;
  usageUpdatedAt?: string | null;
  lastAttemptAt: string | null;
  errorCode: string | null;
  budgets: QuotaBudget[];
  refills: QuotaRefill[];
  usageRows: SafeQuotaUsageRow[];
  provider: string;
  remainingPercent?: number | null;
  observedModel?: string;
}
function timestamp(bytes: Buffer): string | null {
  const fs = fields(bytes, 128), s = integer(one(fs, 1, 0), 253402300799), nanos = integer(one(fs, 2, 0), 999999999);
  if (s === null) return null;
  const ms = s * 1000 + Math.floor((nanos ?? 0) / 1e6);
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function ratio(available: number | null, max: number | null): number | null {
  return available !== null && max !== null && max > 0 && available >= 0 && available <= max
    ? Math.round((available / max) * 10000) / 100 : null;
}
function budget(bytes: Buffer, sourcePath: string): QuotaBudget {
  const fs = fields(bytes, 4096);
  one(fs, 1, 2); // opaque quota context; its identity and scope are unknown
  const unit = integer(one(fs, 2, 0), 0x7fffffff);
  const providerPercent = integer(one(fs, 4, 0), 100);
  const refillField = one(fs, 5, 2);
  const availableField = one(fs, 7, 5), maxField = one(fs, 8, 5);
  const float = (f: ProtoFieldList[number] | null): number | null => {
    if (!f) return null;
    const n = f.payload.readFloatLE(0);
    if (!Number.isFinite(n) || n < 0) fail();
    return n;
  };
  const available = float(availableField), max = float(maxField);
  return { sourcePath, available, max, remainingPercent: ratio(available, max), providerPercent, unit, refillAt: refillField ? timestamp(refillField.payload) : null, scope: "unknown" };
}
function boundedArray<T>(list: T[], max: number): T[] { if (list.length > max) fail(); return list; }

function labelText(field: ProtoFieldList[number] | null, maxBytes: number = 2048): string {
  if (!field) return "";
  if (field.payload.length > maxBytes) fail();
  return text.decode(field.payload);
}

/** GetUsageInfo has repeated root.3 groups and repeated GxuPool row.2.
 * GxuPool wire 1 = windowRefreshesAt; wire 2 = pctUsed (fraction).
 * See docs/ACCOUNT_LIFECYCLE.md. A window refresh is not a full-refill guarantee. */
/** 输入：GetUsageInfo 载荷；输出：用量行；行为：结构非法统一抛错。 */
export function decodeUsageInfo(payload: unknown): { usageRows: QuotaUsageRow[] } {
  try {
    const root = fields(payload), groups = boundedArray(root.filter(f => f.number === 3), 16), usageRows: QuotaUsageRow[] = [];
    groups.forEach((group, groupIndex) => {
      if (group.wire !== 2) fail();
      const gf = fields(group.payload, 64 * 1024), groupType = integer(one(gf, 1, 0), 0x7fffffff);
      const rows = boundedArray(gf.filter(f => f.number === 2), 32);
      rows.forEach((row, rowIndex) => {
        if (row.wire !== 2) fail();
        const rf = fields(row.payload, 16 * 1024), percent = one(rf, 2, 5), label = one(rf, 3, 2), time = one(rf, 1, 2), help = one(rf, 4, 2);
        const value = percent?.payload.readFloatLE(0);
        if (percent && (value === undefined || !Number.isFinite(value) || value < 0 || value > 1)) fail();
        const hf = help ? fields(help.payload, 8192) : [];
        const helpItems = boundedArray(hf.filter(f => f.number === 2), 16).map(item => {
          if (item.wire !== 2) fail();
          const itemFields = fields(item.payload, 4096);
          return { label: labelText(one(itemFields, 1, 2), 512), description: labelText(one(itemFields, 2, 2)) };
        });
        const entry: QuotaUsageRow = { label: labelText(label, 512), providerPercent: percent && value !== undefined ? value * 100 : null,
          percentMeaning: "used", providerTimestamp: time ? timestamp(time.payload) : null, timestampMeaning: "window_refresh",
          groupType, sourcePath: `getUsageInfo.3[${String(groupIndex)}].2[${String(rowIndex)}]`,
          helpTitle: labelText(one(hf, 1, 2), 512), helpItems };
        if (entry.label || entry.providerPercent !== null) usageRows.push(entry);
      });
    });
    boundedArray(usageRows, 32);
    return { usageRows: sortQuotaUsageRows(usageRows) };
  } catch { return fail(); }
}

/** Optional in-generation metadata. Invalid quota metadata is isolated from the turn. */
/** 输入：被动帧字节/模型/预解析字段；输出：配额观察或 null；行为：非法隔离为 error 状态不外抛。 */
export function decodePassiveQuota(clientBytes: unknown, observedModel: unknown, preParsedFields: unknown = null): PassiveQuotaObservation | null {
  try {
    if (!Buffer.isBuffer(clientBytes) || clientBytes.length > MAX) fail();
    const fs: ProtoFieldList = Array.isArray(preParsedFields) ? preParsedFields as ProtoFieldList : fields(clientBytes);
    let f20: ProtoFieldList[number] | null = null, f29: ProtoFieldList[number] | null = null, f33: ProtoFieldList[number] | null = null;
    for (let i = 0; i < fs.length; i++) {
      const f = fs[i] as ProtoFieldList[number];
      if (f.number === 20) { if (f20 || f.wire !== 2) fail(); f20 = f; }
      else if (f.number === 29) { if (f29 || f.wire !== 2) fail(); f29 = f; }
      else if (f.number === 33) { if (f33 || f.wire !== 2) fail(); f33 = f; }
    }
    if (!f20 && !f29 && !f33) return null;
    const budgets: QuotaBudget[] = [], refills: QuotaRefill[] = [];
    if (f20) {
      const root = fields(f20.payload, 64 * 1024), rows = boundedArray(root.filter((x) => x.number === 1), 32);
      rows.forEach((r, i) => { if (r.wire !== 2) fail(); budgets.push(budget(r.payload, `clientGenerateResponse.20.1[${String(i)}]`)); });
    }
    if (f29) {
      const root = fields(f29.payload, 64 * 1024), rows = boundedArray(root.filter((x) => x.number === 2), 32);
      rows.forEach((r, i) => {
        if (r.wire !== 2) fail();
        const rf = fields(r.payload, 2048), time = one(rf, 1, 2), action = integer(one(rf, 2, 0), 0x7fffffff);
        if (time) { const at = timestamp(time.payload); if (at) refills.push({ sourcePath: `clientGenerateResponse.29.2[${String(i)}]`, refillAt: at, ...(action === null ? {} : { action }) }); }
      });
    }
    if (f33) {
      const root = fields(f33.payload, 64 * 1024), time = one(root, 6, 2);
      if (time) { const at = timestamp(time.payload); if (at) refills.push({ sourcePath: "clientGenerateResponse.33.6", refillAt: at }); }
      for (const dis of root.filter((x) => x.number === 4)) {
        if (dis.wire !== 2) fail();
        const df = fields(dis.payload, 2048), mode = integer(one(df, 1, 0), 0x7fffffff), tf = one(df, 2, 2);
        if (tf) { const at = timestamp(tf.payload); if (at) refills.push({ sourcePath: "clientGenerateResponse.33.4.2", refillAt: at, ...(mode === null ? {} : { featureMode: mode }) }); }
      }
    }
    boundedArray(budgets, 32); boundedArray(refills, 32);
    if (!budgets.length && !refills.length) return null;
    const observedAt = new Date().toISOString();
    return { source: "official", status: "ok", updatedAt: observedAt, budgetsUpdatedAt: budgets.length ? observedAt : null, refillsUpdatedAt: refills.length ? observedAt : null, usageUpdatedAt: null, lastAttemptAt: null, errorCode: null, budgets, refills, usageRows: [], provider: "google-robin", ...(typeof observedModel === "string" && observedModel ? { observedModel: canonicalModel(observedModel) } : {}) };
  } catch { return { source: "unknown", status: "error", updatedAt: null, lastAttemptAt: null, errorCode: "INVALID_QUOTA_METADATA", budgets: [], refills: [], usageRows: [], provider: "google-robin" }; }
}

function quotaUsageRowRank(row: { label?: unknown } | null | undefined): number {
  const label = typeof row?.label === "string"
    ? row.label.normalize("NFKC").trim().toLowerCase().replace(/[\s_-]+/g, " ")
    : "";
  if (label === "current usage") return 0;
  if (label === "weekly limit") return 1;
  return 2;
}

/** Deterministically order Google GetUsageInfo usageRows:
 * Current usage first, Weekly limit second, any other rows in original relative order.
 */
function sortQuotaUsageRows<T extends { label?: unknown }>(rows: readonly T[]): T[] {
  if (rows.length <= 1) return [...rows];
  return rows
    .map((row, index) => ({ row, index, rank: quotaUsageRowRank(row) }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .map((entry) => entry.row);
}

const EMPTY_SAFE_QUOTA: SafeQuota = {
  source: "unknown", status: "unqueried", updatedAt: null, budgetsUpdatedAt: null,
  refillsUpdatedAt: null, usageUpdatedAt: null, lastAttemptAt: null, errorCode: null,
  budgets: [], refills: [], usageRows: [], provider: "google-robin", remainingPercent: null,
};
/** 输入：先前与新观察；输出：合并后 SafeQuota；行为：新观察非官方 ok 时保留先前。 */
export function mergeQuotaObservation(previous: SafeQuota | null | undefined, observation: PassiveQuotaObservation | null | undefined): SafeQuota {
  const prior = previous ?? EMPTY_SAFE_QUOTA;
  if (!observation || observation.source !== "official" || observation.status !== "ok") return prior;
  const budgets = observation.budgets.length ? observation.budgets : prior.budgets;
  const refills = observation.refills.length ? observation.refills : prior.refills;
  return {
    ...prior,
    source: "official",
    status: "ok",
    updatedAt: observation.updatedAt ?? prior.updatedAt,
    budgets,
    budgetsUpdatedAt: observation.budgets.length ? (observation.budgetsUpdatedAt ?? observation.updatedAt) : prior.budgetsUpdatedAt,
    refills,
    refillsUpdatedAt: observation.refills.length ? (observation.refillsUpdatedAt ?? observation.updatedAt) : prior.refillsUpdatedAt,
    remainingPercent: budgets.length === 1 ? (budgets[0]?.remainingPercent ?? null) : null,
  };
}

export const QUOTA_ORIGIN = ROBIN_ORIGIN;
export const QUOTA_RPC = '/assistant.mobile.robin.RobinService/GetUsageInfo';

/** 输入：错误码与状态；输出：带 quotaEvidence 槽位的错误；行为：证据在结算时回填。 */
export interface QuotaFailure extends UnaryGrpcError {
  quotaEvidence?: UnaryGrpcEvidence;
}
export type QuotaUsageResult = UnaryGrpcResult;
export type FetchGoogleUsageInfoOptions = UnaryGrpcCallOptions;

export function formatQuotaAuthRejectedGuidance(loginCommand: string = '/connect'): string {
  return `Google rejected the quota lookup (QUOTA_AUTH_REJECTED). Google Workspace or managed accounts may not expose consumer quota windows, so chat may still work; if sign-in expired or chat also fails, run \`${loginCommand}\` to sign in again.`;
}

export function formatQuotaResetDisplay(rawTimestamp: unknown, nowMs: number = Date.now()): string {
  if (typeof rawTimestamp !== 'string' || !rawTimestamp.trim()) return '';
  const raw = rawTimestamp.trim();
  const ms = /^\d{4}-\d{2}-\d{2}T/.test(raw) ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(ms)) return ` (resets: ${raw})`;
  let localText: string;
  try {
    localText = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
  } catch {
    localText = raw;
  }
  const diffMs = ms - nowMs;
  if (diffMs <= 0) return ` (reset time passed, ${localText})`;
  if (diffMs < 60_000) return ` (resetting soon, ${localText})`;
  const totalMins = Math.ceil(diffMs / 60_000);
  const d = Math.floor(totalMins / 1440);
  const h = Math.floor((totalMins % 1440) / 60);
  const m = totalMins % 60;
  const countdown = d >= 1
    ? (h > 0 ? `in ${String(d)}d ${String(h)}h` : `in ${String(d)}d`)
    : h >= 1
      ? (m > 0 ? `in ${String(h)}h ${String(m)}m` : `in ${String(h)}h`)
      : `in ${String(m)}m`;
  return ` (resets ${countdown}, ${localText})`;
}

export interface QuotaResetRowLike {
  label?: string | null | undefined;
  providerPercent?: number | null | undefined;
  providerTimestamp?: string | null | undefined;
}

export interface QuotaRefillLike {
  refillAt?: string | null | undefined;
}

export interface QuotaResetInfoLike {
  usageRows?: readonly QuotaResetRowLike[] | null | undefined;
  budgets?: readonly QuotaRefillLike[] | null | undefined;
  refills?: readonly QuotaRefillLike[] | null | undefined;
}

export function extractEarliestQuotaReset(
  quotaInfo: QuotaResetInfoLike | null | undefined,
  nowMs: number = Date.now(),
): { resetAtMs: number; resetAtIso: string } | null {
  if (!quotaInfo || typeof quotaInfo !== 'object') return null;
  const parseFuture = (raw: unknown): { resetAtMs: number; resetAtIso: string } | null => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) && ms > nowMs ? { resetAtMs: ms, resetAtIso: new Date(ms).toISOString() } : null;
  };
  const inputRows: readonly QuotaResetRowLike[] = quotaInfo.usageRows ?? [];
  const rows = sortQuotaUsageRows(inputRows);
  const exhausted = rows.filter(
    (r) => typeof r.providerPercent === 'number' && Number.isFinite(r.providerPercent) && r.providerPercent >= 100,
  );
  for (const list of [exhausted, rows]) {
    let earliest: { resetAtMs: number; resetAtIso: string } | null = null;
    for (const r of list) {
      const parsed = parseFuture(r.providerTimestamp);
      if (parsed && (!earliest || parsed.resetAtMs < earliest.resetAtMs)) earliest = parsed;
    }
    if (earliest) return earliest;
  }
  let earliest: { resetAtMs: number; resetAtIso: string } | null = null;
  const budgets: readonly QuotaRefillLike[] = quotaInfo.budgets ?? [];
  for (const b of budgets) {
    const parsed = parseFuture(b.refillAt);
    if (parsed && (!earliest || parsed.resetAtMs < earliest.resetAtMs)) earliest = parsed;
  }
  const refills: readonly QuotaRefillLike[] = quotaInfo.refills ?? [];
  for (const r of refills) {
    const parsed = parseFuture(r.refillAt);
    if (parsed && (!earliest || parsed.resetAtMs < earliest.resetAtMs)) earliest = parsed;
  }
  return earliest;
}

export function fetchGoogleUsageInfo(
  accessToken: string,
  { signal, timeoutMs = 10000, connect }: FetchGoogleUsageInfoOptions = {},
): Promise<QuotaUsageResult> {
  return callUnaryGrpc<QuotaFailure>({
    origin: QUOTA_ORIGIN,
    rpcPath: QUOTA_RPC,
    accessToken,
    errorPrefix: 'QUOTA',
    signal,
    timeoutMs,
    connect,
    attachEvidence: (error, evidence) => { error.quotaEvidence = evidence; },
  });
}

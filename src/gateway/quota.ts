import { parse } from "../../native-wire/protobuf.ts";

const MAX = 1024 * 1024;
const text = new TextDecoder("utf-8", { fatal: true });
/** 输入：无；输出：永不返回（抛错）；行为：配额元数据错误统一码。 */
const fail = (): never => { throw Object.assign(new Error("INVALID_QUOTA_METADATA"), { code: "INVALID_QUOTA_METADATA" }); };
type ProtoFieldList = ReturnType<typeof parse>;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function fields(bytes: unknown, limit: number = MAX): ProtoFieldList {
  if (!Buffer.isBuffer(bytes) || bytes.length > limit) fail();
  try { return parse(bytes as Buffer); } catch { return fail(); }
}
function one(list: ProtoFieldList, n: number, wire: number): ProtoFieldList[number] | null {
  const found = list.filter((f) => f.number === n);
  if (found.length > 1 || found.some((f) => f.wire !== wire)) fail();
  return found[0] ?? null;
}
function integer(f: ProtoFieldList[number] | null, max: number = Number.MAX_SAFE_INTEGER): number | null {
  if (!f) return null;
  let n = 0n;
  for (let i = 0; i < f.payload.length; i++) { const byte = f.payload[i] as number; n |= BigInt(byte & 127) << BigInt(i * 7); }
  const lastByte = f.payload.at(-1);
  if (!f.payload.length || f.payload.length > 10 || (lastByte !== undefined && (lastByte & 128)) || n > BigInt(max)) fail();
  return Number(n);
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
  const fs = fields(bytes, 128), s = integer(one(fs, 1, 0)), nanos = integer(one(fs, 2, 0), 999999999);
  if ((s !== null && s > 253402300799) || (nanos !== null && nanos > 999999999)) fail();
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
function refill(bytes: Buffer, sourcePath: string, extra: { action?: number } = {}): QuotaRefill | null {
  const fs = fields(bytes, 2048), tf = one(fs, 1, 2);
  const out = { sourcePath, refillAt: tf ? timestamp(tf.payload) : null, ...extra };
  return out.refillAt ? out : null;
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
    return { usageRows };
  } catch { return fail(); }
}

/** Optional in-generation metadata. Invalid quota metadata is isolated from the turn. */
/** 输入：被动帧字节/模型/预解析字段；输出：配额观察或 null；行为：非法隔离为 error 状态不外抛。 */
export function decodePassiveQuota(clientBytes: unknown, observedModel: unknown, preParsedFields: unknown = null): PassiveQuotaObservation | null {
  try {
    if (!Buffer.isBuffer(clientBytes) || clientBytes.length > MAX) fail();
    const fs: ProtoFieldList = Array.isArray(preParsedFields) ? preParsedFields as ProtoFieldList : fields(clientBytes);
    if (!fs.some((x) => x.number === 20 || x.number === 29 || x.number === 33)) return null;
    const budgets: QuotaBudget[] = [], refills: QuotaRefill[] = [];
    for (const n of [20, 29, 33]) one(fs, n, 2);
    for (const f of fs.filter((x) => x.number === 20)) {
      if (f.wire !== 2) fail();
      const root = fields(f.payload, 64 * 1024), rows = boundedArray(root.filter((x) => x.number === 1), 32);
      rows.forEach((r, i) => { if (r.wire !== 2) fail(); budgets.push(budget(r.payload, `clientGenerateResponse.20.1[${String(i)}]`)); });
    }
    for (const f of fs.filter((x) => x.number === 29)) {
      if (f.wire !== 2) fail();
      const root = fields(f.payload, 64 * 1024), rows = boundedArray(root.filter((x) => x.number === 2), 32);
      rows.forEach((r, i) => {
        if (r.wire !== 2) fail();
        const rf = fields(r.payload, 2048), time = one(rf, 1, 2), action = integer(one(rf, 2, 0), 0x7fffffff);
        if (time) { const entry = refill(r.payload, `clientGenerateResponse.29.2[${String(i)}]`, action === null ? {} : { action }); if (entry) refills.push(entry); }
      });
    }
    for (const f of fs.filter((x) => x.number === 33)) {
      if (f.wire !== 2) fail();
      const root = fields(f.payload, 64 * 1024), time = one(root, 6, 2);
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
    return { source: "official", status: "ok", updatedAt: observedAt, budgetsUpdatedAt: budgets.length ? observedAt : null, refillsUpdatedAt: refills.length ? observedAt : null, usageUpdatedAt: null, lastAttemptAt: null, errorCode: null, budgets, refills, usageRows: [], provider: "google-robin", ...(observedModel ? { observedModel: observedModel as string } : {}) };
  } catch { return { source: "unknown", status: "error", updatedAt: null, lastAttemptAt: null, errorCode: "INVALID_QUOTA_METADATA", budgets: [], refills: [], usageRows: [], provider: "google-robin" }; }
}

const SAFE_ERRORS = new Set(["INVALID_QUOTA_METADATA", "QUOTA_REFRESH_FAILED", "QUOTA_REFRESH_THROTTLED", "QUOTA_AUTH_REJECTED", "QUOTA_RATE_LIMITED", "QUOTA_TIMEOUT", "QUOTA_CANCELLED", "QUOTA_CONNECTION_FAILED", "QUOTA_STREAM_FAILED", "QUOTA_STREAM_RESET", "QUOTA_STREAM_CLOSED_EARLY", "QUOTA_HTTP_REJECTED", "QUOTA_UPSTREAM_REJECTED", "QUOTA_PRECONDITION_REQUIRED", "QUOTA_INVALID_RESPONSE", "QUOTA_INVALID_STATUS", "QUOTA_RESPONSE_TOO_LARGE", "QUOTA_INCOMPLETE_RESPONSE", "QUOTA_CREDENTIAL_REQUIRED", "ACCOUNT_DISABLED", "ACCOUNT_LOGIN_REQUIRED", "NATIVE_PERMISSION_OR_AUTH", "OAUTH_REFRESH_FAILED"]);
/** 输入：任意配额观察；输出：SafeQuota 摘要；行为：逐字段白名单清洗。 */
export function safeQuota(input: unknown): SafeQuota {
  const empty: SafeQuota = { source: "unknown", status: "unqueried", updatedAt: null, budgetsUpdatedAt: null, refillsUpdatedAt: null, usageUpdatedAt: null, lastAttemptAt: null, errorCode: null, budgets: [], refills: [], usageRows: [], provider: "google-robin", remainingPercent: null };
  if (!isRecord(input)) return empty;
  const value: Record<string, unknown> = input;
  const safeTime = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const ms = Date.parse(v);
    return Number.isFinite(ms) && new Date(ms).toISOString() === v ? v : null;
  };
  const safePath = (v: unknown): string | null => typeof v === "string" && /^clientGenerateResponse\.(?:20\.1|29\.2|33\.6|33\.4\.2)(?:\[\d{1,2}\])?$/.test(v) ? v : null;
  const budgets: QuotaBudget[] = Array.isArray(value.budgets) ? (value.budgets as unknown[]).slice(0, 32).map((b: unknown): QuotaBudget | null => {
    if (!isRecord(b)) return null;
    const sourcePath = safePath(b.sourcePath);
    if (!sourcePath) return null;
    const availableRaw = b.available;
    const available = typeof availableRaw === "number" && Number.isFinite(availableRaw) && availableRaw >= 0 ? availableRaw : null;
    const maxRaw = b.max;
    const max = typeof maxRaw === "number" && Number.isFinite(maxRaw) && maxRaw >= 0 ? maxRaw : null;
    const remainingPercent = ratio(available, max);
    const providerPercentRaw = b.providerPercent;
    const unitRaw = b.unit;
    return { sourcePath, available, max, remainingPercent, providerPercent: typeof providerPercentRaw === "number" && Number.isSafeInteger(providerPercentRaw) && providerPercentRaw >= 0 && providerPercentRaw <= 100 ? providerPercentRaw : null, unit: typeof unitRaw === "number" && Number.isSafeInteger(unitRaw) && unitRaw >= 0 ? unitRaw : null, refillAt: safeTime(b.refillAt), scope: "unknown" };
  }).filter((b): b is QuotaBudget => b !== null) : [];
  const refills: QuotaRefill[] = Array.isArray(value.refills) ? (value.refills as unknown[]).slice(0, 32).map((r: unknown): QuotaRefill | null => {
    if (!isRecord(r)) return null;
    const sourcePath = safePath(r.sourcePath);
    const refillAt = safeTime(r.refillAt);
    if (!sourcePath || !refillAt) return null;
    const actionRaw = r.action;
    const featureModeRaw = r.featureMode;
    return { sourcePath, refillAt, ...(typeof actionRaw === "number" && Number.isSafeInteger(actionRaw) && actionRaw >= 0 ? { action: actionRaw } : {}), ...(typeof featureModeRaw === "number" && Number.isSafeInteger(featureModeRaw) && featureModeRaw >= 0 ? { featureMode: featureModeRaw } : {}) };
  }).filter((r): r is QuotaRefill => r !== null) : [];
  // Upgrade legacy cache semantics only with verified message-specific provenance.
  const officialUsage = value.source === "official" && value.provider === "google-robin";
  const usagePath = (v: unknown): string | null => typeof v === "string" && /^getUsageInfo\.3\[(?:[0-9]|1[0-5])\]\.2\[(?:[0-9]|[12][0-9]|3[01])\]$/.test(v) ? v : null;
  const usageRows: SafeQuotaUsageRow[] = Array.isArray(value.usageRows) ? (value.usageRows as unknown[]).slice(0, 32).filter((r: unknown): r is Record<string, unknown> => isRecord(r) && typeof r.label === "string").map((r): SafeQuotaUsageRow => {
    const labelValue = r.label;
    const providerPercentRaw = r.providerPercent;
    const rowPath = officialUsage ? usagePath(r.sourcePath) : null;
    const groupTypeRaw = r.groupType;
    return {
      label: typeof labelValue === "string" ? labelValue.slice(0, 512) : "", providerPercent: typeof providerPercentRaw === "number" && Number.isFinite(providerPercentRaw) && providerPercentRaw >= 0 && providerPercentRaw <= 100 ? providerPercentRaw : null,
      percentMeaning: officialUsage && rowPath ? "used" : "unspecified",
      providerTimestamp: safeTime(r.providerTimestamp), timestampMeaning: officialUsage && rowPath ? "window_refresh" : "unspecified", groupType: typeof groupTypeRaw === "number" && Number.isSafeInteger(groupTypeRaw) && groupTypeRaw >= 0 ? groupTypeRaw : null,
      sourcePath: rowPath,
      helpTitle: typeof r.helpTitle === "string" ? r.helpTitle.slice(0, 512) : "",
      helpItems: Array.isArray(r.helpItems) ? (r.helpItems as unknown[]).slice(0, 16).filter((h: unknown): h is Record<string, unknown> => isRecord(h) && typeof h.label === "string" && typeof h.description === "string").map(h => ({ label: (h.label as string).slice(0, 512), description: (h.description as string).slice(0, 2048) })) : [],
    };
  }) : [];
  const times = { budgetsUpdatedAt: safeTime(value.budgetsUpdatedAt) || (budgets.length ? safeTime(value.updatedAt) : null), refillsUpdatedAt: safeTime(value.refillsUpdatedAt) || (refills.length ? safeTime(value.updatedAt) : null), usageUpdatedAt: safeTime(value.usageUpdatedAt) || (usageRows.length ? safeTime(value.updatedAt) : null) };
  const statusValue = value.status;
  const errorCodeValue = value.errorCode;
  const observedModelValue = value.observedModel;
  return { source: value.source === "official" && value.provider === "google-robin" ? "official" : "unknown", status: typeof statusValue === "string" && ["ok", "missing", "error", "unqueried"].includes(statusValue) ? statusValue : "unknown", updatedAt: safeTime(value.updatedAt), ...times, lastAttemptAt: safeTime(value.lastAttemptAt), errorCode: typeof errorCodeValue === "string" && (SAFE_ERRORS.has(errorCodeValue) || errorCodeValue === "INVALID_QUOTA_METADATA") ? errorCodeValue : null, budgets, refills, usageRows, provider: "google-robin", remainingPercent: budgets.length === 1 ? (budgets[0]?.remainingPercent ?? null) : null, ...(typeof observedModelValue === "string" && ["gemini-neon", "gemini-carbon", "gemini-argon", "gemini-argon-thinking", "gemini-hydrogen", "gemini-flash", "gemini-flash-lite", "gemini-3.1-pro-preview", "gemini-3.1-flash-preview"].includes(observedModelValue) ? { observedModel: observedModelValue } : {}) };
}
/** 输入：任意错误；输出：白名单配额错误码；行为：未知归一为刷新失败。 */
export function quotaFailureCode(error: unknown): string {
  if (!isRecord(error)) return "QUOTA_REFRESH_FAILED";
  const code = error.code;
  return typeof code === "string" && SAFE_ERRORS.has(code) ? code : "QUOTA_REFRESH_FAILED";
}

/** 输入：任意用量行；输出：排序 rank；行为：仅认 label 精确归一化结果。 */
export function quotaUsageRowRank(row: unknown): number {
  const labelValue = isRecord(row) ? row.label : undefined;
  const label = typeof labelValue === "string"
    ? labelValue.normalize("NFKC").trim().toLowerCase().replace(/[\s_-]+/g, " ")
    : "";
  if (label === "current usage") return 0;
  if (label === "weekly limit") return 1;
  return 2;
}

/** Deterministically order Google GetUsageInfo usageRows:
 * Current usage first, Weekly limit second, any other rows in original relative order.
 */
/** 输入：用量行数组；输出：稳定排序后的新数组；行为：非数组返回空数组。 */
export function sortQuotaUsageRows<T>(rows: T[]): T[] {
  if (!Array.isArray(rows) || rows.length <= 1) return Array.isArray(rows) ? [...rows] : [];
  return rows
    .map((row, index) => ({ row, index, rank: quotaUsageRowRank(row) }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .map((entry) => entry.row);
}

/** 输入：先前与新观察；输出：合并后 SafeQuota；行为：新观察非官方 ok 时保留先前。 */
export function mergeQuotaObservation(previous: unknown, observation: unknown): SafeQuota {
  const prior = safeQuota(previous), next = safeQuota(observation);
  if (next.source !== "official" || next.status !== "ok") return prior;
  return safeQuota({ ...prior, ...next,
    budgets: next.budgets.length ? next.budgets : prior.budgets,
    budgetsUpdatedAt: next.budgets.length ? next.budgetsUpdatedAt : prior.budgetsUpdatedAt,
    refills: next.refills.length ? next.refills : prior.refills,
    refillsUpdatedAt: next.refills.length ? next.refillsUpdatedAt : prior.refillsUpdatedAt,
    usageRows: next.usageRows.length ? next.usageRows : prior.usageRows,
    usageUpdatedAt: next.usageRows.length ? next.usageUpdatedAt : prior.usageUpdatedAt,
    lastAttemptAt: prior.lastAttemptAt,
  });
}

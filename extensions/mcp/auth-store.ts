import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { bestEffort } from '../../src/best-effort.ts';
import { hasControlChars } from '../../src/text-guards.ts';

// 输入：已存储凭据；输出：manager 与工具层消费视图；预期：terms 收据字段仅在有效时出现。
export interface StoredCredential {
  type: 'oauth';
  refresh: string;
  access: string;
  expires: number;
  subscriptionTier: string;
  subscriptionRpc?: 'GetUserStatus' | undefined;
  accountEmail?: string | undefined;
  loginId?: string | undefined;
  termsAcceptedAt?: string | undefined;
  termsVersion?: number | undefined;
  updatedAt: string | null;
  readOnlyExternal: boolean;
  [key: string]: unknown;
}

// 输入：待写入凭据；输出：格式化落盘视图；预期：缺失字段由格式化函数补默认。
export interface CredentialToWrite {
  refresh: string;
  access?: string | undefined;
  expires?: number | undefined;
  subscriptionTier?: string | undefined;
  subscriptionRpc?: string | undefined;
  accountEmail?: string | null | undefined;
  loginId?: string | null | undefined;
  termsAcceptedAt?: string | null | undefined;
  termsVersion?: number | null | undefined;
  readOnlyExternal?: boolean | undefined;
  [key: string]: unknown;
}

// 输入：terms 收据原始值；输出：规范化收据；预期：非法时间/版本字段被丢弃。
export interface TermsReceipt {
  termsAcceptedAt?: string | undefined;
  termsVersion?: number | undefined;
}

// 输入：已验证文件身份；输出：乐观并发校验视图；预期：不存在时 dev/ino/loginId 为 null。
export interface ManagedFileIdentity {
  existed: boolean;
  dev: number | null;
  ino: number | null;
  loginId: string | null;
  refresh: string | null;
}

// 输入：存储读写选项；输出：owner 与路径环境名视图；预期：默认 owner 为 mcp-gemini-app。
export interface AuthStoreOwnerOpts {
  expectedOwner?: string | undefined;
  authPathEnv?: string | undefined;
}

export const DEFAULT_MCP_HOME_DIRNAME = '.gemini-app2api-mcp';
export const DEFAULT_AUTH_FILENAME = 'auth.json';

// 输入：环境与路径选项；输出：auth.json 路径；预期：显式路径优先，其次 home 覆盖。
export function resolveAuthFilePath(
  env: NodeJS.ProcessEnv | null | undefined = process.env,
  {
    authPathEnv = 'GEMINI_MCP_AUTH_PATH',
    homeEnv = 'GEMINI_MCP_HOME',
    defaultHomeDirname = DEFAULT_MCP_HOME_DIRNAME,
  }: {
    authPathEnv?: string | undefined;
    homeEnv?: string | undefined;
    defaultHomeDirname?: string | undefined;
  } = {},
): string {
  const explicitRaw: string | undefined = env?.[authPathEnv];
  const explicit = typeof explicitRaw === 'string' ? explicitRaw.trim() : '';
  if (explicit) return path.resolve(explicit);
  const homeRaw: string | undefined = env?.[homeEnv];
  const homeOverride = typeof homeRaw === 'string' ? homeRaw.trim() : '';
  const dir = homeOverride ? path.resolve(homeOverride) : path.join(os.homedir(), defaultHomeDirname);
  return path.join(dir, DEFAULT_AUTH_FILENAME);
}

// 输入：目标路径；输出：lstat 结果或 undefined；预期：符号链接抛 UNSAFE_AUTH_PATH。
function assertNotSymlink(targetPath: string): fs.Stats | undefined {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat && stat.isSymbolicLink()) {
    throw Object.assign(new Error(`Refusing symlinked credential path: ${targetPath}`), {
      code: 'UNSAFE_AUTH_PATH',
    });
  }
  return stat;
}

export const MCP_AUTH_OWNER = 'mcp-gemini-app';
const EMAIL_DOMAIN_RE = /^[^\s@]+\.[^\s@]+$/;

// 输入：任意值；输出：规范化邮箱或 null；预期：格式非法时返回 null。
export function normalizeAccountEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254 || hasControlChars(trimmed)) return null;
  const at = trimmed.indexOf('@');
  if (at <= 0 || trimmed.indexOf('@', at + 1) !== -1) return null;
  if (!EMAIL_DOMAIN_RE.test(trimmed.slice(at + 1))) return null;
  if (/\s/.test(trimmed)) return null;
  return trimmed;
}

// 输入：任意凭据条目；输出：规范化 terms 收据；预期：非法时间/版本被丢弃。
export function normalizeTermsReceipt(entry: Record<string, unknown> | null | undefined): TermsReceipt {
  const rawAt = typeof entry?.termsAcceptedAt === 'string' ? entry.termsAcceptedAt.trim() : '';
  const acceptedAt = rawAt && Number.isFinite(Date.parse(rawAt)) ? rawAt : null;
  const rawVer: unknown = entry?.termsVersion;
  const version = Number.isSafeInteger(rawVer) && (rawVer as number) > 0 && (rawVer as number) <= 0x7fffffff ? (rawVer as number) : null;
  return {
    ...(acceptedAt ? { termsAcceptedAt: acceptedAt } : {}),
    ...(version !== null ? { termsVersion: version } : {}),
  };
}

const MCP_LEGACY_MANAGED_KEYS = new Set([
  'version',
  'type',
  'refresh',
  'access',
  'expires',
  'subscriptionTier',
  'updatedAt',
]);
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 2_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

// 输入：毫秒数；输出：无；预期：同步睡眠，Atomics 不可用时忙等兜底。
function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* bounded fallback */ }
  }
}

// 输入：任意 pid 值；输出：进程存活与否；预期：EPERM 视为存活。
function isPidAlive(pid: unknown): boolean {
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown } | null)?.code === 'EPERM';
  }
}

// 输入：任意已解析 JSON 与期望 owner；输出：是否本服务托管格式；预期：外来格式一律 false。
export function isManagedMcpAuthPayload(raw: unknown, expectedOwner: string = MCP_AUTH_OWNER): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  if (rec.type !== 'oauth' || rec.version !== 1) return false;
  if (typeof rec.refresh !== 'string' || !rec.refresh.trim()) return false;
  if (Object.hasOwn(rec, 'gemini-app')) return false;
  if (Object.hasOwn(rec, 'owner')) {
    return rec.owner === expectedOwner;
  }
  if (expectedOwner !== MCP_AUTH_OWNER) return false;
  // Backwards-compatible check ONLY for legacy pre-owner MCP files: reject if ANY foreign key is present.
  return Object.keys(raw).every((k) => MCP_LEGACY_MANAGED_KEYS.has(k));
}

// 输入：路径与期望 stat；输出：无；预期：仅当 inode 一致时删除。
export function unlinkIfSameInode(filePath: string, expectedStat: fs.Stats | null | undefined): void {
  if (!expectedStat) return;
  try {
    const current = fs.lstatSync(filePath);
    if (current.dev === expectedStat.dev && current.ino === expectedStat.ino) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Already removed or inaccessible.
  }
}

// 输入：锁路径；输出：是否回收死锁；预期：经 .reclaim 互斥避免误删新锁。
export function tryReclaimDeadLock(lockPath: string): boolean {
  // Serialize stale-lock reclamation via an exclusive .reclaim mutex so two processes
  // detecting the same dead lock can never race to unlink a newly acquired lock.
  const reclaimPath = `${lockPath}.reclaim`;
  let reclaimFd: number;
  let reclaimStat: fs.Stats;
  try {
    reclaimFd = fs.openSync(reclaimPath, 'wx', 0o600);
    reclaimStat = fs.fstatSync(reclaimFd);
  } catch {
    return false;
  }
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile() || Date.now() - st.mtimeMs <= LOCK_STALE_MS) {
      return false;
    }
    const content = fs.readFileSync(lockPath, 'utf8').trim();
    const holderPid = Number.parseInt(content.split(':')[0] ?? '', 10);
    if (!Number.isSafeInteger(holderPid) || holderPid <= 0 || isPidAlive(holderPid)) {
      return false;
    }
    unlinkIfSameInode(lockPath, st);
    return true;
  } catch {
    return false;
  } finally {
    unlinkIfSameInode(reclaimPath, reclaimStat);
    bestEffort(() => { fs.closeSync(reclaimFd); });
  }
}

// 输入：auth 路径、临界区与建目录选项；输出：临界区返回值；预期：跨进程文件锁且超时抛错。
export function withAuthFileLock<T>(authPath: string, fn: () => T, { createParentDir = false }: { createParentDir?: boolean | undefined } = {}): T {
  const dir = path.dirname(authPath);
  const existingDir = assertNotSymlink(dir);
  if (!existingDir) {
    if (!createParentDir) return fn();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    bestEffort(() => { fs.chmodSync(dir, 0o700); });
  }
  const lockPath = `${authPath}.lock`;
  const token = `${String(process.pid)}:${crypto.randomBytes(12).toString('hex')}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let lockFd: number | null = null;
  let lockStat: fs.Stats | null = null;
  while (lockFd === null) {
    try {
      lockFd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(lockFd, `${token}\n`);
      lockStat = fs.fstatSync(lockFd);
    } catch (err) {
      if (lockFd !== null) {
        const openedFd = lockFd;
        bestEffort(() => { fs.closeSync(openedFd); });
        lockFd = null;
      }
      if ((err as { code?: unknown } | null)?.code !== 'EEXIST') throw err;
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isFile() && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          if (tryReclaimDeadLock(lockPath)) {
            continue;
          }
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`Timed out waiting for auth file lock: ${lockPath}`), {
          code: 'AUTH_LOCK_TIMEOUT',
        });
      }
      sleepSyncMs(15);
    }
  }
  try {
    return fn();
  } finally {
    unlinkIfSameInode(lockPath, lockStat);
    bestEffort(() => { fs.closeSync(lockFd); });
  }
}

// 输入：路径、拒绝码与动作词；输出：现有 stat 或 null；预期：非托管文件拒绝继续。
export function assertWritableManagedAuthFile(
  authPath: string,
  code: string,
  actionVerb: string,
  { expectedOwner = MCP_AUTH_OWNER, authPathEnv = 'GEMINI_MCP_AUTH_PATH' }: AuthStoreOwnerOpts = {},
): fs.Stats | null {
  const existingStat = assertNotSymlink(authPath);
  if (!existingStat) return null;
  if (!existingStat.isFile()) {
    throw Object.assign(new Error(`Credential path is not a regular file: ${authPath}`), {
      code: 'UNSAFE_AUTH_PATH',
    });
  }
  let existingRaw: unknown;
  try {
    existingRaw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  } catch {
    existingRaw = null;
  }
  if (!isManagedMcpAuthPayload(existingRaw, expectedOwner)) {
    throw Object.assign(
      new Error(
        `Refusing to ${actionVerb} unmanaged or external credential file: ${authPath}. Use a dedicated ${authPathEnv}.`,
      ),
      { code },
    );
  }
  return existingStat;
}

// 输入：auth 路径与 owner 选项；输出：StoredCredential 或 null；预期：无效/缺失文件返回 null。
export function readStoredCredential(
  authPath: string,
  { expectedOwner = MCP_AUTH_OWNER }: { expectedOwner?: string | undefined } = {},
): StoredCredential | null {
  const stat = assertNotSymlink(authPath);
  if (!stat) return null;
  if (!stat.isFile()) {
    throw Object.assign(new Error(`Credential path is not a regular file: ${authPath}`), {
      code: 'UNSAFE_AUTH_PATH',
    });
  }
  let rawUnknown: unknown;
  try {
    rawUnknown = JSON.parse(fs.readFileSync(authPath, 'utf8')) as unknown;
  } catch {
    return null;
  }
  if (!rawUnknown || typeof rawUnknown !== 'object' || Array.isArray(rawUnknown)) return null;
  const raw = rawUnknown as Record<string, unknown>;
  const managed = isManagedMcpAuthPayload(raw, expectedOwner);
  const entryUnknown: unknown = !managed && raw['gemini-app'] && typeof raw['gemini-app'] === 'object' ? raw['gemini-app'] : raw;
  if (!entryUnknown || typeof entryUnknown !== 'object') return null;
  const entry = entryUnknown as Record<string, unknown>;
  if (typeof entry.refresh !== 'string' || !entry.refresh.trim()) return null;
  const accountEmail = normalizeAccountEmail(entry.accountEmail);
  const termsReceipt = normalizeTermsReceipt(entry);
  const loginId = typeof entry.loginId === 'string' && entry.loginId.trim() ? entry.loginId.trim() : null;
  return {
    type: 'oauth',
    refresh: entry.refresh.trim(),
    access: typeof entry.access === 'string' ? entry.access : '',
    expires: typeof entry.expires === 'number' && Number.isFinite(entry.expires) ? entry.expires : 0,
    subscriptionTier: typeof entry.subscriptionTier === 'string' && entry.subscriptionTier ? entry.subscriptionTier : 'unknown',
    ...(entry.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
    ...(accountEmail ? { accountEmail } : {}),
    ...(loginId ? { loginId } : {}),
    ...termsReceipt,
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
    readOnlyExternal: !managed,
  };
}

// 输入：路径与 owner 选项；输出：文件身份视图；预期：不存在时 existed=false。
export function readManagedFileIdentity(authPath: string, ownerOpts: AuthStoreOwnerOpts = {}): ManagedFileIdentity {
  const stat = assertWritableManagedAuthFile(authPath, 'UNSAFE_AUTH_OVERWRITE', 'inspect', ownerOpts);
  if (!stat) {
    return { existed: false, dev: null, ino: null, loginId: null, refresh: null };
  }
  const stored = readStoredCredential(authPath, ownerOpts);
  return {
    existed: true,
    dev: stat.dev,
    ino: stat.ino,
    loginId: stored?.loginId ?? null,
    refresh: stored?.refresh ?? null,
  };
}

// 输入：路径、现有 stat 与期望身份；输出：无；预期：身份不符时抛账号变更错误。
export function assertExpectedManagedFileIdentity(
  authPath: string,
  existingStat: fs.Stats | null | undefined,
  expectedIdentity: ManagedFileIdentity | null | undefined,
  ownerOpts: AuthStoreOwnerOpts = {},
): void {
  if (!expectedIdentity) return;
  if (!expectedIdentity.existed) {
    if (existingStat) {
      throw Object.assign(new Error('Google Gemini account changed while sign-in was pending; review the active account.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
      });
    }
    return;
  }
  if (!existingStat) {
    throw Object.assign(new Error('Google Gemini session was signed out before the operation completed.'), {
      code: 'OAUTH_LOGGED_OUT',
    });
  }
  const current = readStoredCredential(authPath, ownerOpts);
  if (
    existingStat.dev !== expectedIdentity.dev ||
    existingStat.ino !== expectedIdentity.ino ||
    (expectedIdentity.loginId && current?.loginId !== expectedIdentity.loginId)
  ) {
    throw Object.assign(new Error('Google Gemini account changed before the operation completed.'), {
      code: 'OAUTH_ACCOUNT_CHANGED',
    });
  }
}

// 输入：待写凭据与 owner；输出：格式化 JSON 文本；预期：含 owner/version 与条款收据。
export function formatManagedAuthPayload(credential: CredentialToWrite, owner: string = MCP_AUTH_OWNER): string {
  const accountEmail = normalizeAccountEmail(credential.accountEmail);
  const termsReceipt = normalizeTermsReceipt(credential);
  const loginId = typeof credential.loginId === 'string' && credential.loginId.trim() ? credential.loginId.trim() : null;
  return JSON.stringify(
    {
      owner,
      version: 1,
      type: 'oauth',
      refresh: credential.refresh,
      access: credential.access,
      expires: credential.expires,
      subscriptionTier: credential.subscriptionTier || 'unknown',
      ...(credential.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
      ...(accountEmail ? { accountEmail } : {}),
      ...(loginId ? { loginId } : {}),
      ...termsReceipt,
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  ) + '\n';
}

// 输入：路径、凭据与期望身份；输出：无；预期：调用方须已持文件锁。
export function writeStoredCredentialUnlocked(
  authPath: string,
  credential: CredentialToWrite,
  { expectedOwner = MCP_AUTH_OWNER, authPathEnv = 'GEMINI_MCP_AUTH_PATH', expectedIdentity = null }: {
    expectedOwner?: string | undefined;
    authPathEnv?: string | undefined;
    expectedIdentity?: ManagedFileIdentity | null | undefined;
  } = {},
): void {
  const existingStat = assertWritableManagedAuthFile(authPath, 'UNSAFE_AUTH_OVERWRITE', 'overwrite', { expectedOwner, authPathEnv });
  if (expectedIdentity) {
    assertExpectedManagedFileIdentity(authPath, existingStat, expectedIdentity, { expectedOwner, authPathEnv });
  }
  const dir = path.dirname(authPath);
  const existingDir = assertNotSymlink(dir);
  if (!existingDir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX modes.
    }
  }
  const tempPath = `${authPath}.tmp-${String(process.pid)}-${String(Date.now())}`;
  fs.writeFileSync(tempPath, formatManagedAuthPayload(credential, expectedOwner), { mode: 0o600 });
  try {
    fs.chmodSync(tempPath, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems.
  }
  fs.renameSync(tempPath, authPath);
}

// Inode-pinned update for token refreshes: receives a pre-opened fd (opened BEFORE the
// upstream refresh request) and verifies that authPath still points to that exact (dev, ino)
// before writing solely through the pinned fd. A concurrent logout (unlink) can never be
// resurrected, and a concurrent login (rename to a new inode, even with the same refresh token)
// can never be overwritten at any point during or after the refresh wait.
// 输入：fd 固定读取的原始凭据视图；输出：buildNext 消费视图；预期：refresh 必为字符串。
export interface RawCredentialRecord {
  refresh: string;
  access?: unknown;
  expires?: unknown;
  subscriptionTier?: unknown;
  subscriptionRpc?: unknown;
  accountEmail?: unknown;
  loginId?: unknown;
  termsAcceptedAt?: unknown;
  termsVersion?: unknown;
  [key: string]: unknown;
}

// 输入：路径、已固定 fd/stat、期望 refresh 与构建函数；输出：新凭据；预期：文件被替换时拒绝写入。
export function updatePinnedCredentialInPlace<T extends CredentialToWrite>(
  authPath: string,
  pinnedFd: number,
  pinnedStat: fs.Stats,
  expectedRefresh: string,
  buildNext: (currentRaw: RawCredentialRecord) => T,
  { expectedOwner = MCP_AUTH_OWNER }: { expectedOwner?: string | undefined } = {},
): T {
  let currentPathStat: fs.Stats;
  try {
    currentPathStat = fs.lstatSync(authPath);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
      throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
        code: 'OAUTH_LOGGED_OUT',
      });
    }
    throw err;
  }
  if (
    !currentPathStat.isFile() ||
    currentPathStat.dev !== pinnedStat.dev ||
    currentPathStat.ino !== pinnedStat.ino
  ) {
    throw Object.assign(new Error('Google Gemini credential file was replaced during token refresh; retry request.'), {
      code: 'OAUTH_ACCOUNT_CHANGED',
    });
  }
  const stat = fs.fstatSync(pinnedFd);
  if (!stat.isFile()) {
    throw Object.assign(new Error(`Credential path is not a regular file: ${authPath}`), {
      code: 'UNSAFE_AUTH_PATH',
    });
  }
  if (stat.size > 1024 * 1024) {
    throw Object.assign(new Error(`Credential file exceeds maximum size: ${authPath}`), {
      code: 'UNSAFE_AUTH_OVERWRITE',
    });
  }
  const readBuf = Buffer.alloc(stat.size);
  let offset = 0;
  while (offset < stat.size) {
    const n = fs.readSync(pinnedFd, readBuf, offset, stat.size - offset, offset);
    if (n === 0) break;
    offset += n;
  }
  let raw: RawCredentialRecord | null;
  try {
    raw = JSON.parse(readBuf.subarray(0, offset).toString('utf8')) as RawCredentialRecord;
  } catch {
    raw = null;
  }
  if (!isManagedMcpAuthPayload(raw, expectedOwner)) {
    throw Object.assign(
      new Error(`Refusing to overwrite unmanaged or external credential file: ${authPath}`),
      { code: 'UNSAFE_AUTH_OVERWRITE' },
    );
  }
  if ((raw as RawCredentialRecord).refresh.trim() !== expectedRefresh) {
    throw Object.assign(new Error('Google Gemini account changed during token refresh; retry request.'), {
      code: 'OAUTH_ACCOUNT_CHANGED',
    });
  }
  const next = buildNext(raw as RawCredentialRecord);
  const outBuf = Buffer.from(formatManagedAuthPayload(next, expectedOwner), 'utf8');
  fs.writeSync(pinnedFd, outBuf, 0, outBuf.length, 0);
  fs.ftruncateSync(pinnedFd, outBuf.length);
  bestEffort(() => { fs.fsyncSync(pinnedFd); });
  return next;
}

// 输入：路径、凭据与期望身份；输出：无；预期：持锁后原子替换落盘。
export function writeStoredCredential(
  authPath: string,
  credential: CredentialToWrite,
  { expectedOwner = MCP_AUTH_OWNER, authPathEnv = 'GEMINI_MCP_AUTH_PATH', expectedIdentity = null }: {
    expectedOwner?: string | undefined;
    authPathEnv?: string | undefined;
    expectedIdentity?: ManagedFileIdentity | null | undefined;
  } = {},
): void {
  withAuthFileLock(
    authPath,
    () => { writeStoredCredentialUnlocked(authPath, credential, { expectedOwner, authPathEnv, expectedIdentity }); },
    { createParentDir: true },
  );
}

// 输入：路径与期望身份；输出：是否删除；预期：非托管文件拒绝删除。
export function clearStoredCredential(
  authPath: string,
  { expectedOwner = MCP_AUTH_OWNER, authPathEnv = 'GEMINI_MCP_AUTH_PATH', expectedIdentity = null }: {
    expectedOwner?: string | undefined;
    authPathEnv?: string | undefined;
    expectedIdentity?: ManagedFileIdentity | null | undefined;
  } = {},
): boolean {
  return withAuthFileLock(authPath, () => {
    const stat = assertWritableManagedAuthFile(authPath, 'REFUSE_DELETE_EXTERNAL_AUTH', 'delete', {
      expectedOwner,
      authPathEnv,
    });
    if (!stat) return false;
    if (expectedIdentity) {
      assertExpectedManagedFileIdentity(authPath, stat, expectedIdentity, { expectedOwner, authPathEnv });
    }
    fs.unlinkSync(authPath);
    return true;
  });
}

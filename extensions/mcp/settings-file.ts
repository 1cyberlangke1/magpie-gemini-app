import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { bestEffort } from '../../src/best-effort.ts';

// 输入：设置文件 JSON 视图；输出：settings.ts 持久层消费类型；预期：version 为 1 且 profiles 为普通对象。
// 输入：设置文件 JSON；输出：已验证的顶层视图；预期：version 为 1 且 profiles 为普通对象。
export interface SettingsFileData {
  version: number;
  profiles: Record<string, unknown>;
  [key: string]: unknown;
}

export type SettingsReadResult =
  | { kind: 'missing'; exists: false; data: null; corrupt: false; rawText: null }
  | { kind: 'non_regular' | 'too_large' | 'io_error' | 'corrupt_json'; exists: true; data: null; corrupt: true; rawText: string | null; error: string }
  | { kind: 'unsupported_version'; exists: true; data: null; corrupt: true; rawText: string; version: number; error: string }
  | { kind: 'ok'; exists: true; data: SettingsFileData; corrupt: false; rawText: string | null };

// 输入：锁与文件大小常量；输出：持久层内部视图；预期：与原 settings.ts 数值一致。
const MAX_SETTINGS_BYTES = 64 * 1024;
const LOCK_TIMEOUT_MS = 3_000;
const LOCK_RETRY_MIN_MS = 5;
const LOCK_RETRY_MAX_MS = 35;
const LOCK_STALE_MS = 15_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

// 输入：任意值；输出：是否为普通对象；预期：数组与类实例返回 false。
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// 输入：毫秒数；输出：无；预期：同步睡眠供锁重试使用。
function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

// 输入：任意 pid 值；输出：进程是否存活；预期：EPERM 视为存活、非法 pid 返回 false。
function isProcessAlive(pid: unknown): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown } | null)?.code === 'EPERM';
  }
}

// 输入：锁文件路径；输出：是否清除了过期/死进程锁；预期：新鲜锁不触碰。
function tryClearStaleLock(lockPath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs >= LOCK_STALE_MS) {
    try { fs.unlinkSync(lockPath); return true; } catch { return false; }
  }
  if (ageMs >= 2_000) {
    try {
      const content = fs.readFileSync(lockPath, 'utf8').trim();
      const pid = Number.parseInt(content.split(':')[0] ?? '', 10);
      if (Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)) {
        fs.unlinkSync(lockPath);
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

// 输入：设置文件路径与临界区函数；输出：临界区返回值；预期：超时或 IO 错误抛错且始终释放锁。
export function withSettingsLock<T>(filePath: string, fn: () => T): T {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, flags, 0o600);
      try {
        fs.writeFileSync(fd, `${String(process.pid)}:${String(Date.now())}\n`, 'utf8');
      } finally {
        bestEffort(() => { fs.closeSync(fd); });
      }
      acquired = true;
    } catch (err) {
      const errView = err as { code?: unknown; message?: unknown } | null;
      if (errView?.code !== 'EEXIST') {
        const message = typeof errView?.message === 'string' && errView.message ? errView.message : 'unknown error';
        throw Object.assign(new Error(`Failed to acquire settings lock: ${message}`), {
          code: 'SETTINGS_WRITE_FAILED',
          cause: err,
        });
      }
      if (tryClearStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Timed out waiting for settings file lock.'), {
          code: 'SETTINGS_LOCK_TIMEOUT',
        });
      }
      const delay = Math.min(LOCK_RETRY_MAX_MS, LOCK_RETRY_MIN_MS + attempt * 3);
      attempt += 1;
      sleepSync(delay);
    }
  }

  try {
    return fn();
  } finally {
    bestEffort(() => { fs.unlinkSync(lockPath); });
  }
}

// 输入：设置文件路径；输出：有界读取结果；预期：缺失/损坏/超限分别以 kind 区分而不抛错。
export function readSettingsFileBounded(filePath: string): SettingsReadResult {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  if (process.platform === 'win32') {
    const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) {
      return {
        kind: 'non_regular',
        exists: true,
        data: null,
        corrupt: true,
        rawText: null,
        error: 'Settings path is a symlink',
      };
    }
  }
  let fd: number;
  const errMessage = (err: unknown, fallback: string): string => {
    const message = (err as { message?: unknown } | null)?.message;
    return (typeof message === 'string' && message) || fallback;
  };
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    const errCode = (err as { code?: unknown } | null)?.code;
    if (errCode === 'ENOENT') {
      return { kind: 'missing', exists: false, data: null, corrupt: false, rawText: null };
    }
    if (errCode === 'ELOOP') {
      return {
        kind: 'non_regular',
        exists: true,
        data: null,
        corrupt: true,
        rawText: null,
        error: 'Settings path is a symlink',
      };
    }
    return {
      kind: 'io_error',
      exists: true,
      data: null,
      corrupt: true,
      rawText: null,
      error: errMessage(err, 'Unable to open settings file'),
    };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return {
        kind: 'non_regular',
        exists: true,
        data: null,
        corrupt: true,
        rawText: null,
        error: 'Settings path is not a regular file',
      };
    }
    if (stat.size > MAX_SETTINGS_BYTES) {
      return {
        kind: 'too_large',
        exists: true,
        data: null,
        corrupt: true,
        rawText: null,
        error: 'Settings file exceeds size limit',
      };
    }
    const raw = fs.readFileSync(fd, 'utf8');
    if (!raw.trim()) {
      return {
        kind: 'corrupt_json',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        error: 'Settings file is empty',
      };
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      return {
        kind: 'corrupt_json',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        error: errMessage(err, 'Corrupt settings JSON'),
      };
    }
    if (!isPlainObject(parsed)) {
      return {
        kind: 'corrupt_json',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        error: 'Invalid settings file format',
      };
    }
    if (typeof parsed.version === 'number' && parsed.version !== 1) {
      return {
        kind: 'unsupported_version',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        version: parsed.version,
        error: `Unsupported settings version (${String(parsed.version)})`,
      };
    }
    if (parsed.version !== 1 || !isPlainObject(parsed.profiles)) {
      return {
        kind: 'corrupt_json',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        error: 'Invalid settings file format',
      };
    }
    return { kind: 'ok', exists: true, data: parsed as SettingsFileData, corrupt: false, rawText: raw };
  } catch (err) {
    return {
      kind: 'io_error',
      exists: true,
      data: null,
      corrupt: true,
      rawText: null,
      error: errMessage(err, 'Unable to read settings file'),
    };
  } finally {
    bestEffort(() => {
      fs.closeSync(fd);
    });
  }
}

// 输入：目标路径与内容；输出：无；预期：同目录临时文件原子替换且拒绝符号链接目标。
function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existingStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existingStat && existingStat.isSymbolicLink()) {
    throw Object.assign(new Error('Refusing to overwrite symlinked settings file.'), {
      code: 'SETTINGS_WRITE_FAILED',
    });
  }
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${String(process.pid)}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
    bestEffort(() => {
      fs.chmodSync(filePath, 0o600);
    });
  } catch (err) {
    if (fd !== undefined) {
      const openedFd = fd;
      bestEffort(() => { fs.closeSync(openedFd); });
    }
    bestEffort(() => { fs.unlinkSync(tmpPath); });
    const message = err instanceof Error ? err.message : 'unknown error';
    throw Object.assign(new Error(`Failed to save settings: ${message}`), {
      code: 'SETTINGS_WRITE_FAILED',
      cause: err,
    });
  }
}

// 输入：设置文件路径与 payload；输出：无；预期：格式化后原子落盘。
export function writeSettingsFileAtomic(filePath: string, payload: unknown): void {
  writeFileAtomic(filePath, JSON.stringify(payload, null, 2) + '\n');
}

// 输入：原路径与原始文本；输出：备份路径；预期：备份内容与原文一致（非字符串按空处理）。
export function backupCorruptSettingsFile(filePath: string, rawText: unknown): string {
  const stamp = `${String(Date.now())}-${crypto.randomBytes(3).toString('hex')}`;
  const backupPath = `${filePath}.corrupt.${stamp}.bak`;
  writeFileAtomic(backupPath, typeof rawText === 'string' ? rawText : '');
  return backupPath;
}

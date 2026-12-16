import fs from "node:fs";
import path from "node:path";
import { bestEffort } from '../src/best-effort.ts';

// Private deployment file primitives: verified reads, atomic JSON writes and lock snapshots.
// 输入：私有根目录与同步暂停函数；输出：文件存储接口；预期：不安全文件/路径抛带 code 的错误。
export function failWithCode(code: string): never {
  throw Object.assign(new Error(code), { code });
}

export const sleep = (ms: number): Promise<void> => new Promise<void>((resolve: () => void) => setTimeout(resolve, ms));

export function errorField(error: unknown, key: string): unknown {
  return typeof error === 'object' && error !== null ? (error as Record<string, unknown>)[key] : undefined;
}

export interface VerifiedSnapshot {
  stat: fs.Stats;
  bytes: string;
}

export interface ReadVerifiedOptions {
  readBytes?: boolean | undefined;
  allowMissing?: boolean | undefined;
  retryMissing?: boolean | undefined;
}

export interface PrivateFileStore {
  exists: (file: string) => boolean;
  safeAncestors: (file: string) => void;
  readVerified: (file: string, opts?: ReadVerifiedOptions) => VerifiedSnapshot | null;
  safeFile: (file: string, opts?: ReadVerifiedOptions) => void;
  atomicJSON: (file: string, value: unknown) => void;
  readJSON: (file: string, opts?: ReadVerifiedOptions) => unknown;
  readJSONIfExists: (file: string, opts?: ReadVerifiedOptions) => unknown;
  dead: (pid: number) => boolean;
  snapshot: (file: string, opts?: ReadVerifiedOptions) => VerifiedSnapshot;
  snapshotIfExists: (file: string, opts?: ReadVerifiedOptions) => VerifiedSnapshot | null;
  unchanged: (file: string, prior: VerifiedSnapshot) => void;
}

export interface PrivateFileStoreOptions {
  privateRoot: string;
  pauseSync: (ms: number) => void;
}

export function assertSourcePath(root: string, source: unknown): string {
  const parent: string = path.join(root, "artifacts/internal-server");
  if (
    typeof source !== "string" ||
    path.dirname(source) !== parent ||
    !/^source-[A-Za-z0-9_-]+$/.test(path.basename(source))
  )
    failWithCode("SOURCE_SCOPE_GUARD");
  return source;
}

export function createPrivateFileStore({ privateRoot, pauseSync }: PrivateFileStoreOptions): PrivateFileStore {
  const IS_WIN32 = process.platform === "win32";
  const READ_FLAGS =
    fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW || 0);
  const exists = (file: string): boolean => { try { fs.lstatSync(file); return true; } catch (e) { if (errorField(e, 'code') === "ENOENT") return false; throw e; } };
  function safeAncestors(file: string): void {
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      const s = fs.lstatSync(dir);
      if (!s.isDirectory() || s.isSymbolicLink()) failWithCode("UNSAFE_PRIVATE_PATH");
      if ((dir === privateRoot || dir.startsWith(privateRoot + path.sep)) &&
          ((!IS_WIN32 && (s.mode & 0o077) !== 0) || (typeof process.getuid === "function" && s.uid !== process.getuid())))
        failWithCode("UNSAFE_PRIVATE_PATH");
      if (path.dirname(dir) === dir) break;
    }
  }
  function readVerified(
    file: string,
    { readBytes = true, allowMissing = false, retryMissing = false }: ReadVerifiedOptions = {},
  ): VerifiedSnapshot | null {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        safeAncestors(file);
      } catch (e) {
        if (errorField(e, 'code') === "ENOENT") {
          if (retryMissing && attempt < 3) { pauseSync(5); continue; }
          if (allowMissing) return null;
        }
        throw e;
      }
      let fd: number;
      try {
        if (IS_WIN32) {
          const linkStat = fs.lstatSync(file, { throwIfNoEntry: false });
          if (linkStat?.isSymbolicLink()) failWithCode("UNSAFE_PRIVATE_FILE");
        }
        fd = fs.openSync(file, READ_FLAGS);
      } catch (e) {
        if (errorField(e, 'code') === "ELOOP") failWithCode("UNSAFE_PRIVATE_FILE");
        if (errorField(e, 'code') === "ENOENT") {
          if (retryMissing && attempt < 3) { pauseSync(5); continue; }
          if (allowMissing) return null;
        }
        throw e;
      }
      try {
        const stat = fs.fstatSync(fd);
        if (
          !stat.isFile() ||
          (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
          (!IS_WIN32 && (stat.mode & 0o077) !== 0) ||
          stat.nlink > 1
        ) {
          failWithCode("UNSAFE_PRIVATE_FILE");
        }
        // An atomic rename replacement between open and fstat drops the old inode link count to 0.
        if (stat.nlink !== 1) {
          if (attempt < 3) { pauseSync(5); continue; }
          failWithCode("UNSAFE_PRIVATE_FILE");
        }
        const bytes: string | undefined = readBytes ? fs.readFileSync(fd, "utf8") : undefined;
        return { stat, bytes: bytes as string };
      } finally {
        fs.closeSync(fd);
      }
    }
    return failWithCode("UNSAFE_PRIVATE_FILE");
  }
  function safeFile(file: string, opts?: ReadVerifiedOptions): void {
    readVerified(file, { readBytes: false, ...opts });
  }

  function atomicJSON(file: string, value: unknown): void {
    safeFile(file, { allowMissing: true });
    const temp = `${file}.${String(process.pid)}.${Math.random().toString(16).slice(2)}.tmp`;
    let renamed = false;
    const fd = fs.openSync(
      temp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, JSON.stringify(value));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, file);
      renamed = true;
    } finally {
      if (!renamed) {
        bestEffort(() => { fs.unlinkSync(temp); });
      }
    }
  }
  function readJSON(file: string, opts?: ReadVerifiedOptions): unknown { return JSON.parse((readVerified(file, opts) as VerifiedSnapshot).bytes); }
  function readJSONIfExists(file: string, opts?: ReadVerifiedOptions): unknown {
    const snap: VerifiedSnapshot | null = readVerified(file, { allowMissing: true, ...opts });
    return snap ? JSON.parse(snap.bytes) : null;
  }
  function dead(pid: number): boolean {
    try { process.kill(pid, 0); return false; }
    catch (e) { if (errorField(e, 'code') === "ESRCH") return true; throw e; }
  }
  function snapshot(file: string, opts?: ReadVerifiedOptions): VerifiedSnapshot {
    return readVerified(file, opts) as VerifiedSnapshot;
  }
  function snapshotIfExists(file: string, opts?: ReadVerifiedOptions): VerifiedSnapshot | null {
    return readVerified(file, { allowMissing: true, ...opts });
  }
  function unchanged(file: string, prior: VerifiedSnapshot): void {
    const next = snapshot(file);
    if (next.stat.ino !== prior.stat.ino || next.stat.dev !== prior.stat.dev ||
        next.stat.ctimeMs !== prior.stat.ctimeMs || next.bytes !== prior.bytes)
      failWithCode("LOCK_IDENTITY_CHANGED");
  }
  return { exists, safeAncestors, readVerified, safeFile, atomicJSON, readJSON, readJSONIfExists, dead, snapshot, snapshotIfExists, unchanged };
}

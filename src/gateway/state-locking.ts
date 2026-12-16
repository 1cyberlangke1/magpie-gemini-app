// State directory safety and OS-level locking (input: directory/fd; output: lock status or fault).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fault } from './oauth-client-defaults.ts';
import { bestEffort } from '../best-effort.ts';


export function errorCodeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as Record<string, unknown>).code : undefined;
}

export function stateCommittedOf(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return Boolean((error as Record<string, unknown>).stateCommitted);
}

export const IS_WIN32 = process.platform === "win32";
// Node exposes UV_FS_O_EXLOCK at runtime on win32 builds, but @types/node does
// not model it on fs.constants; read it through a narrow structural view.
export const UV_FS_O_EXLOCK = (fs.constants as Record<string, number | undefined>).UV_FS_O_EXLOCK ?? 0x10000000;
const WIN32_PAUSE_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
function pauseSync(ms: number): void {
  if (WIN32_PAUSE_BUF && ms > 0) Atomics.wait(WIN32_PAUSE_BUF, 0, 0, ms);
}

export interface SpawnResultLike {
  error?: Error | undefined;
  status: number | null;
  stdout?: string | null | undefined;
}

export type SpawnSyncImpl = (
  command: string,
  args: string[],
  options: { encoding: string; timeout: number; windowsHide: boolean },
) => SpawnResultLike;

export interface Win32AclResult {
  applied: boolean;
  sid?: string | undefined;
}

export function restrictWin32DirectoryAcl(directory: string, { spawn = spawnSync as SpawnSyncImpl, env = process.env }: { spawn?: SpawnSyncImpl | undefined; env?: NodeJS.ProcessEnv | null | undefined } = {}): Win32AclResult {
  try {
    const sysRoot = env?.SystemRoot || env?.WINDIR || "C:\\Windows";
    const whoamiExe = path.win32.join(sysRoot, "System32", "whoami.exe");
    const icaclsExe = path.win32.join(sysRoot, "System32", "icacls.exe");
    const whoami = spawn(whoamiExe, ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (whoami.error || whoami.status !== 0) return { applied: false };
    const line = (whoami.stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
    const match = line.match(/,(?:"?)(S-1-[0-9]+(?:-[0-9]+)+)(?:"?)\s*$/);
    if (!match || match[1] === undefined) return { applied: false };
    const sid = match[1];
    const icacls = spawn(
      icaclsExe,
      [
        directory,
        "/inheritance:r",
        "/grant:r",
        "*S-1-5-18:(OI)(CI)F",
        "*S-1-5-32-544:(OI)(CI)F",
        `*${sid}:(OI)(CI)F`,
      ],
      { encoding: "utf8", timeout: 5000, windowsHide: true },
    );
    return { applied: !icacls.error && icacls.status === 0, sid };
  } catch {
    return { applied: false };
  }
}
export interface Win32FsConstantsLike {
  O_RDWR?: number | undefined;
  O_CREAT?: number | undefined;
  O_RDONLY?: number | undefined;
  UV_FS_O_EXLOCK?: number | undefined;
}

export interface Win32StatLike {
  isSymbolicLink(): boolean;
  isFile(): boolean;
  nlink: number;
}

export interface Win32FsImpl {
  constants?: Win32FsConstantsLike | undefined;
  lstatSync(file: string): Win32StatLike;
  openSync(file: string, flags: number, mode?: number): number;
  fstatSync(fd: number): Win32StatLike;
  closeSync(fd: number): void;
  renameSync(from: string, to: string): void;
}

export type Win32KernelLockResult =
  | { status: 'acquired'; fd: number }
  | { status: 'contended' | 'denied' | 'failed' | 'unsupported' };

export function tryAcquireWin32KernelLock(directory: string, { fsImpl = fs }: { fsImpl?: Win32FsImpl | undefined } = {}): Win32KernelLockResult {
  const lockFile = path.join(directory, ".state.lock");
  try {
    const existing = fsImpl.lstatSync(lockFile);
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
      throw fault("UNSAFE_STATE_PERMISSIONS", 503);
    }
  } catch (error) {
    if (errorCodeOf(error) === "UNSAFE_STATE_PERMISSIONS") throw error;
    if (errorCodeOf(error) !== "ENOENT") {
      if (errorCodeOf(error) === "EBUSY") return { status: "contended" };
      if (errorCodeOf(error) === "EACCES" || errorCodeOf(error) === "EPERM") return { status: "denied" };
      return { status: "failed" };
    }
  }
  const exlockFlag = fsImpl.constants?.UV_FS_O_EXLOCK ?? UV_FS_O_EXLOCK;
  const openFlags =
    (fsImpl.constants?.O_RDWR ?? fs.constants.O_RDWR) |
    (fsImpl.constants?.O_CREAT ?? fs.constants.O_CREAT) |
    exlockFlag;
  let fd;
  try {
    fd = fsImpl.openSync(lockFile, openFlags, 0o600);
  } catch (error) {
    if (errorCodeOf(error) === "EBUSY") return { status: "contended" };
    if (errorCodeOf(error) === "EACCES" || errorCodeOf(error) === "EPERM") return { status: "denied" };
    return { status: "failed" };
  }
  try {
    const st = fsImpl.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) {
      throw fault("UNSAFE_STATE_PERMISSIONS", 503);
    }
    // Fail-closed self-probe: verify OS kernel exclusivity (CreateFileW dwShareMode = 0)
    // is genuinely enforced by confirming a second open fails specifically with EBUSY
    // (ERROR_SHARING_VIOLATION). Never certify on EACCES/EPERM/EAGAIN.
    let probeFd: number | undefined;
    let probeBlocked = false;
    try {
      probeFd = fsImpl.openSync(lockFile, fsImpl.constants?.O_RDONLY ?? fs.constants.O_RDONLY);
    } catch (error) {
      if (errorCodeOf(error) === "EBUSY") {
        probeBlocked = true;
      }
    } finally {
      if (probeFd !== undefined) {
        const openProbeFd = probeFd;
        bestEffort(() => { fsImpl.closeSync(openProbeFd); });
      }
    }
    if (!probeBlocked) {
      bestEffort(() => { fsImpl.closeSync(fd); });
      return { status: "unsupported" };
    }
    return { status: "acquired", fd };
  } catch (error) {
    bestEffort(() => { fsImpl.closeSync(fd); });
    throw error;
  }
}
export function renameWithWin32Retry(temp: string, target: string, { fsImpl = fs, sleep = pauseSync, attempts = 4, delayMs = 15 }: { fsImpl?: Win32FsImpl | undefined; sleep?: ((ms: number) => void) | undefined; attempts?: number | undefined; delayMs?: number | undefined } = {}): void {
  for (let i = 0; i < attempts; i++) {
    try {
      fsImpl.renameSync(temp, target);
      return;
    } catch (error) {
      const transient = ["EPERM", "EACCES", "EBUSY"].includes(errorCodeOf(error) as string);
      if (!transient || i + 1 >= attempts) throw error;
      sleep(delayMs);
    }
  }
}
export function checkFile(file: string, directory = false): void {
  const st = fs.lstatSync(file);
  if (
    st.isSymbolicLink() ||
    (directory ? !st.isDirectory() : !st.isFile()) ||
    (!directory && st.nlink !== 1) ||
    (typeof process.getuid === "function" && st.uid !== process.getuid()) ||
    (!IS_WIN32 && (st.mode & 0o077))
  )
    throw fault("UNSAFE_STATE_PERMISSIONS", 503);
}
export interface FlockHelper {
  command?: unknown;
  args?: string[] | undefined;
}

export type DirFlockStatus = 'acquired' | 'contended' | 'unsupported' | 'failed';

export function tryAcquireDirFlock(dirFd: number, customHelper: FlockHelper | null = null): DirFlockStatus {
  let result;
  if (customHelper !== null) {
    if (typeof customHelper.command !== "string") {
      return "unsupported";
    }
    result = spawnSync(customHelper.command, customHelper.args ?? [], {
      stdio: ["ignore", "ignore", "ignore", dirFd],
      timeout: 5000,
    });
  } else if (process.platform === "linux") {
    result = spawnSync("/usr/bin/flock", ["-n", "-E", "75", "3"], {
      stdio: ["ignore", "ignore", "ignore", dirFd],
      timeout: 5000,
    });
    if (errorCodeOf(result.error) === "ENOENT") {
      result = spawnSync("/bin/flock", ["-n", "-E", "75", "3"], {
        stdio: ["ignore", "ignore", "ignore", dirFd],
        timeout: 5000,
      });
    }
  } else if (process.platform === "darwin") {
    result = spawnSync(
      "/usr/bin/perl",
      [
        "-e",
        "use Fcntl qw(:flock); use Errno qw(EWOULDBLOCK EAGAIN); open my $fh, q(<&=), 3 or exit 2; flock($fh, LOCK_EX | LOCK_NB) and exit 0; exit(($! == EWOULDBLOCK || $! == EAGAIN) ? 75 : 3);",
      ],
      { stdio: ["ignore", "ignore", "ignore", dirFd], timeout: 5000 },
    );
  } else {
    return "unsupported";
  }
  if (errorCodeOf(result.error) === "ENOENT") return "unsupported";
  if (!result.error && !result.signal && result.status === 0) return "acquired";
  if (!result.error && !result.signal && result.status === 75) return "contended";
  return "failed";
}
function isLiveLegacyPidOwner(pid: number, stat: { dev: number; ino: number }, file: string): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (errorCodeOf(error) === "ESRCH" || errorCodeOf(error) === "EPERM") return false;
    return true;
  }
  if (process.platform === "linux") {
    try {
      const pstat = fs.statSync(`/proc/${String(pid)}`);
      if (
        typeof process.getuid === "function" &&
        pstat.uid !== process.getuid()
      ) {
        return false;
      }
      const statText = fs.readFileSync(`/proc/${String(pid)}/stat`, "utf8");
      const rparen = statText.lastIndexOf(")");
      const stateChar =
        rparen >= 0 ? statText.slice(rparen + 2, rparen + 3) : "";
      if (stateChar === "Z" || stateChar === "X") return false;
    } catch (error) {
      if (errorCodeOf(error) === "ENOENT" || errorCodeOf(error) === "ESRCH") return false;
      return true;
    }
    try {
      const fds = fs.readdirSync(`/proc/${String(pid)}/fd`);
      for (const entry of fds) {
        try {
          const fdStat = fs.statSync(`/proc/${String(pid)}/fd/${entry}`);
          if (fdStat.dev === stat.dev && fdStat.ino === stat.ino) return true;
        } catch { continue; }
      }
    } catch (error) {
      if (errorCodeOf(error) === "ENOENT" || errorCodeOf(error) === "ESRCH") return false;
      return true;
    }
    try {
      const cmdline = fs.readFileSync(`/proc/${String(pid)}/cmdline`, "utf8");
      if (!cmdline) return false;
      return cmdline
        .split("\0")
        .filter(Boolean)
        .some((arg) => /(?:^|\/)gemini-gateway$|gateway-server\.mjs/.test(arg));
    } catch (error) {
      if (errorCodeOf(error) === "ENOENT" || errorCodeOf(error) === "ESRCH") return false;
      return true;
    }
  }
  if (process.platform === "darwin") {
    const lsof = spawnSync(
      "/usr/sbin/lsof",
      ["-n", "-P", "-w", "-a", "-p", String(pid), "--", file],
      { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
    );
    if (!lsof.error && lsof.status === 0 && lsof.stdout.trim().length > 0) {
      return true;
    }
    const ps = spawnSync(
      "/bin/ps",
      ["-p", String(pid), "-o", "uid=,stat=,command="],
      { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
    );
    if (ps.error || ps.signal) return true;
    const trimmed = ps.stdout.trim();
    if (!trimmed) return false;
    const match = trimmed.match(/^(\d+)\s+(\S+)\s*(.*)$/);
    if (!match) return true;
    const uidStr = match[1] ?? "";
    const stateStr = match[2] ?? "";
    const command = match[3] ?? "";
    if (
      typeof process.getuid === "function" &&
      Number(uidStr) !== process.getuid()
    ) {
      return false;
    }
    if (
      /[ZX]/.test(stateStr) ||
      !command ||
      /^(?:\([^)]+\)|<defunct>|<exiting>)$/.test(command.trim())
    ) {
      return false;
    }
    return /(?:^|\/)gemini-gateway\b|gateway-server\.mjs/.test(command);
  }
  return true;
}
export function verifyAndClearStalePidFile(file: string): void {
  const readFlags =
    fs.constants.O_RDONLY |
    fs.constants.O_NOFOLLOW |
    fs.constants.O_NONBLOCK;
  let staleFd: number;
  try {
    staleFd = fs.openSync(file, readFlags);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return;
    throw fault("STATE_IN_USE", 503);
  }
  try {
    const stat = fs.fstatSync(staleFd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
      (stat.mode & 0o077) ||
      stat.size === 0 ||
      stat.size > 64
    ) {
      throw fault("STATE_IN_USE", 503);
    }
    const raw = fs.readFileSync(staleFd, "utf8").trim();
    if (!/^[1-9][0-9]{0,9}$/.test(raw)) {
      throw fault("STATE_IN_USE", 503);
    }
    const pid = Number(raw);
    if (!Number.isSafeInteger(pid)) {
      throw fault("STATE_IN_USE", 503);
    }
    if (pid !== process.pid && isLiveLegacyPidOwner(pid, stat, file)) {
      throw fault("STATE_IN_USE", 503);
    }
  } finally {
    fs.closeSync(staleFd);
  }
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") throw fault("STATE_IN_USE", 503);
  }
}

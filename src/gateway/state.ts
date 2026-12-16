import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { DEFAULT_OAUTH_PROFILE, fault } from './oauth-client-defaults.ts';
import { currentStoredSettings, defaults, validateSettings } from './state-settings.ts';
import { passwordRecord, digest, equal, maskKey } from './state-credentials.ts';
import { normalizeOAuthProfile, resolveDefaultOAuthProfile } from './state-profile.ts';
import {
  IS_WIN32,
  checkFile,
  errorCodeOf,
  restrictWin32DirectoryAcl,
  renameWithWin32Retry,
  stateCommittedOf,
  tryAcquireDirFlock,
  tryAcquireWin32KernelLock,
  verifyAndClearStalePidFile,
} from './state-locking.ts';
import type { GatewaySettings } from './state-settings.ts';
import type { PasswordRecord } from './state-credentials.ts';
import type { OAuthProfile, OAuthProfileLike } from './state-profile.ts';
import type { FlockHelper } from './state-locking.ts';
import { bestEffort } from '../best-effort.ts';

export { DEFAULT_OAUTH_PROFILE, fault };
export {
  defaults,
  validateSettings,
  parseNativeYoutubeEnv,
  parsePrefixCacheEnv,
  parseQueueWaitMsEnv,
  parseQueueMaxPendingEnv,
  parseDowngradeBackoffRetriesEnv,
} from './state-settings.ts';
export type { GatewaySettings } from './state-settings.ts';
export {
  IS_WIN32,
  UV_FS_O_EXLOCK,
  restrictWin32DirectoryAcl,
  tryAcquireWin32KernelLock,
  renameWithWin32Retry,
} from './state-locking.ts';
export type { OAuthProfile, OAuthProfileLike, PasswordRecord };
export type {
  FlockHelper,
  DirFlockStatus,
  Win32AclResult,
  Win32KernelLockResult,
  Win32FsImpl,
  SpawnSyncImpl,
} from './state-locking.ts';

export interface ApiKeyRecord {
  id: string;
  label: string;
  key?: string | undefined;
  hash: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface StoredAccountRecord {
  id: string;
  label?: string | undefined;
  enabled?: boolean | undefined;
  status?: string | undefined;
  refreshToken?: string | undefined;
  googleSubject?: string | undefined;
  createdAt?: number | undefined;
  quota?: unknown;
  subscription?: unknown;
  terms?: unknown;
  lastError?: unknown;
  providerStates?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}

export interface StateData {
  version: number;
  admin: PasswordRecord | null;
  settings: Record<string, unknown>;
  accounts: StoredAccountRecord[];
  keys: ApiKeyRecord[];
  profile: OAuthProfile | null;
}

export interface StateStoreOptions {
  directory?: string | undefined;
  adminPassword?: string | undefined;
  defaultProfile?: OAuthProfileLike | null | undefined;
  nativeYoutubeDefault?: boolean | undefined;
  prefixCacheDefault?: boolean | undefined;
  queueWaitMsDefault?: number | undefined;
  queueMaxPendingDefault?: number | undefined;
  downgradeBackoffRetriesDefault?: number | undefined;
  createIfMissing?: boolean | undefined;
  flockHelper?: FlockHelper | null | undefined;
}

export class StateStore {
  readonly directory: string;
  readonly file: string;
  readonly runtimeAdminRequired: boolean;
  readonly flockHelper: FlockHelper | null;
  readonly nativeYoutubeDefault: boolean | undefined;
  readonly prefixCacheDefault: boolean | undefined;
  readonly queueWaitMsDefault: number | undefined;
  readonly queueMaxPendingDefault: number | undefined;
  readonly downgradeBackoffRetriesDefault: number | undefined;
  readonly _fallbackProfile: OAuthProfile | null;
  readonly runtimeAdmin: PasswordRecord | null;
  // Assigned by _loadFromDisk() or _initialData() during construction.
  data!: StateData;
  lockFd: number | undefined;
  pidLockIdentity: { dev: number; ino: number } | null;
  locked: boolean;
  closed: boolean;

  constructor({
    directory = process.env.GATEWAY_DATA_DIR ||
      path.join(os.homedir(), ".gemini-app2api"),
    adminPassword = process.env.GATEWAY_ADMIN_PASSWORD,
    defaultProfile = DEFAULT_OAUTH_PROFILE,
    nativeYoutubeDefault,
    prefixCacheDefault,
    queueWaitMsDefault,
    queueMaxPendingDefault,
    downgradeBackoffRetriesDefault,
    createIfMissing = true,
    flockHelper = null,
  }: StateStoreOptions = {}) {
    if (nativeYoutubeDefault !== undefined && typeof nativeYoutubeDefault !== "boolean") {
      throw fault("INVALID_NATIVE_YOUTUBE");
    }
    if (prefixCacheDefault !== undefined && typeof prefixCacheDefault !== "boolean") {
      throw fault("INVALID_PREFIX_CACHE");
    }
    if (queueWaitMsDefault !== undefined && (!Number.isSafeInteger(queueWaitMsDefault) || (queueWaitMsDefault !== 0 && (queueWaitMsDefault < 100 || queueWaitMsDefault > 90000)))) {
      throw fault("INVALID_QUEUE_WAIT_MS");
    }
    if (queueMaxPendingDefault !== undefined && (!Number.isSafeInteger(queueMaxPendingDefault) || queueMaxPendingDefault < 1 || queueMaxPendingDefault > 32)) {
      throw fault("INVALID_QUEUE_MAX_PENDING");
    }
    if (downgradeBackoffRetriesDefault !== undefined && (!Number.isSafeInteger(downgradeBackoffRetriesDefault) || downgradeBackoffRetriesDefault < 0 || downgradeBackoffRetriesDefault > 2)) {
      throw fault("INVALID_DOWNGRADE_BACKOFF_RETRIES");
    }
    this.nativeYoutubeDefault = nativeYoutubeDefault;
    this.prefixCacheDefault = prefixCacheDefault;
    this.queueWaitMsDefault = queueWaitMsDefault;
    this.queueMaxPendingDefault = queueMaxPendingDefault;
    this.downgradeBackoffRetriesDefault = downgradeBackoffRetriesDefault;
    const fallbackProfile = resolveDefaultOAuthProfile(defaultProfile);
    this._fallbackProfile = fallbackProfile;
    this.directory = path.resolve(directory);
    const configuredPassword = adminPassword === "" ? undefined : adminPassword;
    if (typeof configuredPassword === "string" && !configuredPassword.trim()) throw fault("ADMIN_PASSWORD_MIN_12_CHARS");
    this.runtimeAdmin = configuredPassword === undefined
      ? null
      : passwordRecord(configuredPassword);
    this.runtimeAdminRequired = !!this.runtimeAdmin;
    this.file = path.join(this.directory, "state.json");
    this._checkAncestors();
    if (createIfMissing) {
      this._ensureDirectory();
    } else if (fs.existsSync(this.directory)) {
      checkFile(this.directory, true);
    }
    this.flockHelper = flockHelper;
    this.lockFd = undefined;
    this.pidLockIdentity = null;
    this.locked = false;
    this.closed = false;
    if (fs.existsSync(this.file)) {
      this._loadFromDisk();
    } else {
      this.data = this._initialData();
      if (createIfMissing) this.save();
    }
  }
  _checkAncestors(): void {
    // Reject symlink ancestors rather than following an untrusted state path.
    let ancestor = this.directory;
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (fs.existsSync(ancestor)) {
      for (let p = ancestor; ; p = path.dirname(p)) {
        if (fs.lstatSync(p).isSymbolicLink())
          throw fault("UNSAFE_STATE_PATH", 503);
        if (path.dirname(p) === p) break;
      }
    }
  }
  _ensureDirectory(): void {
    this._checkAncestors();
    const existedBefore = fs.existsSync(this.directory);
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!existedBefore && IS_WIN32) restrictWin32DirectoryAcl(this.directory);
    checkFile(this.directory, true);
  }
  _initialData(): StateData {
    // Leave env-defaulted settings unset in fresh state so startup env vars
    // act as live defaults until explicitly saved via Admin UI or CLI.
    const initialSettings: Record<string, unknown> = { ...defaults };
    delete initialSettings.nativeYoutubeEnabled;
    delete initialSettings.prefixCacheEnabled;
    delete initialSettings.queueWaitMs;
    delete initialSettings.queueMaxPending;
    delete initialSettings.downgradeBackoffRetries;
    return {
      version: 1,
      admin: this.runtimeAdmin,
      settings: initialSettings,
      accounts: [],
      keys: [],
      profile: this._fallbackProfile ? structuredClone(this._fallbackProfile) : null,
    };
  }
  _loadFromDisk(): void {
    checkFile(this.file);
    const size = fs.statSync(this.file).size;
    if (size > 4 * 1024 * 1024) throw fault("INVALID_STATE", 503);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      throw fault("INVALID_STATE", 503);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw fault("INVALID_STATE", 503);
    const loaded = parsed as StateData;
    if (
      loaded.version !== 1 ||
      !Array.isArray(loaded.accounts) ||
      !Array.isArray(loaded.keys) ||
      (loaded.admin !== null && (!loaded.admin.hash || !loaded.admin.salt))
    )
      throw fault("INVALID_STATE", 503);
    validateSettings(currentStoredSettings(loaded.settings));
    if (
      loaded.profile === null &&
      loaded.accounts.length === 0 &&
      this._fallbackProfile
    ) {
      loaded.profile = structuredClone(this._fallbackProfile);
    }
    this.data = loaded;
  }
  reload(): StateData {
    if (fs.existsSync(this.file)) {
      this._loadFromDisk();
    } else {
      this.data = this._initialData();
    }
    return this.data;
  }
  ensureInitialized(): void {
    if (!fs.existsSync(this.file)) {
      this.save();
    }
  }
  lock(): void {
    if (this.locked) throw fault("STATE_IN_USE", 503);
    if (!fs.existsSync(this.directory)) this._ensureDirectory();
    if (IS_WIN32) {
      checkFile(this.directory, true);
      const acquired = tryAcquireWin32KernelLock(this.directory);
      if (acquired.status === "contended") throw fault("STATE_IN_USE", 503);
      if (acquired.status === "denied") throw fault("UNSAFE_STATE_PERMISSIONS", 503);
      if (acquired.status !== "acquired") throw fault("STATE_LOCK_UNAVAILABLE", 503);
      let lockFd: number | undefined = acquired.fd;
      try {
        const pidFile = path.join(this.directory, "runtime.lock");
        // Validate any stale diagnostic PID marker under the held kernel lock before
        // reclaiming it; never O_TRUNC an unknown, malformed, symlinked, or hardlinked file.
        try {
          const existingPid = fs.lstatSync(pidFile);
          if (
            existingPid.isSymbolicLink() ||
            !existingPid.isFile() ||
            existingPid.nlink !== 1 ||
            existingPid.size === 0 ||
            existingPid.size > 64
          ) {
            throw fault("STATE_IN_USE", 503);
          }
          const raw = fs.readFileSync(pidFile, "utf8").trim();
          if (!/^[1-9][0-9]{0,9}$/.test(raw)) throw fault("STATE_IN_USE", 503);
          fs.unlinkSync(pidFile);
        } catch (error) {
          if (errorCodeOf(error) === "STATE_IN_USE") throw error;
          if (errorCodeOf(error) !== "ENOENT") throw fault("STATE_IN_USE", 503);
        }
        let pidFd: number | undefined;
        let identity: { dev: number; ino: number } | undefined;
        let createdPidFile = false;
        try {
          pidFd = fs.openSync(
            pidFile,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            0o600,
          );
          createdPidFile = true;
          fs.writeFileSync(pidFd, String(process.pid));
          fs.fsyncSync(pidFd);
          const pidStat = fs.fstatSync(pidFd);
          identity = { dev: pidStat.dev, ino: pidStat.ino };
        } catch {
          if (createdPidFile) {
            bestEffort(() => { fs.unlinkSync(pidFile); });
          }
          throw fault("STATE_IN_USE", 503);
        } finally {
          if (pidFd !== undefined) {
            const openPidFd = pidFd;
            bestEffort(() => { fs.closeSync(openPidFd); });
          }
        }
        this.lockFd = lockFd;
        lockFd = undefined;
        this.pidLockIdentity = identity;
        this.locked = true;
        this.closed = false;
      } finally {
        if (lockFd !== undefined) {
          const openLockFd = lockFd;
          bestEffort(() => { fs.closeSync(openLockFd); });
        }
      }
      return;
    }
    let openedDirFd: number;
    try {
      openedDirFd = fs.openSync(
        this.directory,
        fs.constants.O_RDONLY |
          fs.constants.O_DIRECTORY |
          fs.constants.O_NOFOLLOW,
      );
    } catch (error) {
      if (
        errorCodeOf(error) === "ELOOP" ||
        errorCodeOf(error) === "ENOTDIR" ||
        errorCodeOf(error) === "EFTYPE"
      ) {
        throw fault("UNSAFE_STATE_PERMISSIONS", 503);
      }
      throw fault("STATE_IN_USE", 503);
    }
    let dirFd: number | undefined = openedDirFd;
    try {
      const dirStat = fs.fstatSync(openedDirFd);
      if (
        !dirStat.isDirectory() ||
        (typeof process.getuid === "function" &&
          dirStat.uid !== process.getuid()) ||
        (dirStat.mode & 0o077)
      ) {
        throw fault("UNSAFE_STATE_PERMISSIONS", 503);
      }
      const flockStatus = tryAcquireDirFlock(openedDirFd, this.flockHelper);
      if (flockStatus === "contended") {
        throw fault("STATE_IN_USE", 503);
      }
      if (flockStatus !== "acquired") {
        throw fault("STATE_LOCK_UNAVAILABLE", 503);
      }
      const file = path.join(this.directory, "runtime.lock");
      verifyAndClearStalePidFile(file);
      const createFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        fs.constants.O_NOFOLLOW;
      let pidFd: number | undefined;
      let identity: { dev: number; ino: number } | undefined;
      let createdPidFile = false;
      try {
        pidFd = fs.openSync(file, createFlags, 0o600);
        createdPidFile = true;
        fs.fchmodSync(pidFd, 0o600);
        fs.writeFileSync(pidFd, String(process.pid));
        fs.fsyncSync(pidFd);
        const pidStat = fs.fstatSync(pidFd);
        identity = { dev: pidStat.dev, ino: pidStat.ino };
      } catch {
        if (createdPidFile) {
          bestEffort(() => { fs.unlinkSync(file); });
        }
        throw fault("STATE_IN_USE", 503);
      } finally {
        if (pidFd !== undefined) {
          const openPidFd = pidFd;
          bestEffort(() => { fs.closeSync(openPidFd); });
        }
      }
      bestEffort(() => { fs.fsyncSync(openedDirFd); });
      this.lockFd = openedDirFd;
      dirFd = undefined;
      this.pidLockIdentity = identity;
      this.locked = true;
      this.closed = false;
    } finally {
      if (dirFd !== undefined) {
        const openDirFd = dirFd;
        bestEffort(() => { fs.closeSync(openDirFd); });
      }
    }
  }
  unlock(): void {
    this.closed = true;
    if (!this.locked) return;
    const dirFd = this.lockFd;
    const expected = this.pidLockIdentity;
    const file = path.join(this.directory, "runtime.lock");
    this.lockFd = undefined;
    this.pidLockIdentity = null;
    this.locked = false;
    try {
      let cur;
      try {
        cur = fs.lstatSync(file);
      } catch (error) {
        if (errorCodeOf(error) !== "ENOENT") throw error;
      }
      if (
        cur &&
        !cur.isSymbolicLink() &&
        cur.isFile() &&
        expected &&
        (cur.dev === expected.dev || (IS_WIN32 && (cur.dev === 0 || expected.dev === 0))) &&
        cur.ino === expected.ino
      ) {
        try {
          fs.unlinkSync(file);
        } catch (error) {
          if (errorCodeOf(error) !== "ENOENT") throw error;
        }
      }
    } finally {
      if (dirFd !== undefined) {
        fs.closeSync(dirFd);
      }
      if (IS_WIN32) {
        bestEffort(() => { fs.unlinkSync(path.join(this.directory, ".state.lock")); });
      }
    }
  }
  save(): void {
    if (this.closed) throw fault("STATE_CLOSED", 503);
    checkFile(this.directory, true);
    if (fs.existsSync(this.file)) checkFile(this.file);
    const temp = path.join(
      this.directory,
      `.state-${crypto.randomBytes(12).toString("hex")}.tmp`,
    );
    let fd: number | undefined;
    let committed = false;
    try {
      fd = fs.openSync(temp, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify(this.data));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      if (IS_WIN32) {
        renameWithWin32Retry(temp, this.file);
        committed = true;
      } else {
        fs.renameSync(temp, this.file);
        committed = true;
        const dir = fs.openSync(this.directory, "r");
        try {
          fs.fsyncSync(dir);
        } finally {
          fs.closeSync(dir);
        }
      }
    } catch (err) {
      if (committed && err && typeof err === "object") {
        (err as Record<string, unknown>).stateCommitted = true;
      }
      throw err;
    } finally {
      if (fd !== undefined) {
        const openFd = fd;
        bestEffort(() => { fs.closeSync(openFd); });
      }
      bestEffort(() => {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
      });
    }
  }
  verifyRuntimePassword(value: unknown): boolean {
    if (!this.runtimeAdmin || typeof value !== "string" || value.length > 256)
      return false;
    return equal(
      crypto.scryptSync(value, this.runtimeAdmin.salt, 64).toString("hex"),
      this.runtimeAdmin.hash,
    );
  }
  verifyPassword(value: unknown): boolean {
    if (!this.data.admin || typeof value !== "string" || value.length > 256)
      return false;
    return equal(
      crypto.scryptSync(value, this.data.admin.salt, 64).toString("hex"),
      this.data.admin.hash,
    );
  }
  setPassword(value: unknown): void {
    this.data.admin = passwordRecord(value);
    this.save();
  }
  settings(): GatewaySettings {
    const mergedDefaults = {
      ...defaults,
      ...(this.nativeYoutubeDefault !== undefined ? { nativeYoutubeEnabled: this.nativeYoutubeDefault } : {}),
      ...(this.prefixCacheDefault !== undefined ? { prefixCacheEnabled: this.prefixCacheDefault } : {}),
      ...(this.queueWaitMsDefault !== undefined ? { queueWaitMs: this.queueWaitMsDefault } : {}),
      ...(this.queueMaxPendingDefault !== undefined ? { queueMaxPending: this.queueMaxPendingDefault } : {}),
      ...(this.downgradeBackoffRetriesDefault !== undefined ? { downgradeBackoffRetries: this.downgradeBackoffRetriesDefault } : {}),
    };
    return { ...mergedDefaults, ...currentStoredSettings(this.data.settings) };
  }
  nativeYoutubeSource(): 'state' | 'env' | 'default' {
    if (Object.hasOwn(this.data.settings, "nativeYoutubeEnabled")) return "state";
    if (this.nativeYoutubeDefault !== undefined) return "env";
    return "default";
  }
  clearNativeYoutubeOverride(): GatewaySettings {
    if (Object.hasOwn(this.data.settings, "nativeYoutubeEnabled")) {
      const prev = { ...this.data.settings };
      delete this.data.settings.nativeYoutubeEnabled;
      try {
        this.save();
      } catch (err) {
        if (!stateCommittedOf(err)) this.data.settings = prev;
        throw err;
      }
    }
    return this.settings();
  }
  updateSettings(value: unknown): GatewaySettings {
    const validated = validateSettings(value, { partial: true });
    const prev = { ...this.data.settings };
    this.data.settings = { ...this.data.settings, ...validated };
    try {
      this.save();
    } catch (err) {
      if (!stateCommittedOf(err)) this.data.settings = prev;
      throw err;
    }
    return this.settings();
  }
  createKey(label: unknown): { id: string; label: string; key: string; preview: string | null; copyable: boolean } {
    if (typeof label !== "string" || !label.trim() || label.length > 80)
      throw fault("INVALID_KEY_LABEL");
    if (this.data.keys.length >= 256) throw fault("KEY_LIMIT", 409);
    const key = "gsk_" + crypto.randomBytes(32).toString("base64url");
    const record = {
      id: "key_" + crypto.randomBytes(10).toString("hex"),
      label: label.trim(),
      key,
      hash: digest(key),
      createdAt: Date.now(),
      lastUsedAt: null,
      revokedAt: null,
    };
    this.data.keys.push(record);
    this.save();
    return {
      id: record.id,
      label: record.label,
      key,
      preview: maskKey(key),
      copyable: true,
    };
  }
  listKeys(): Array<Omit<ApiKeyRecord, 'hash' | 'key'> & { copyable: boolean; preview: string | null }> {
    return this.data.keys
      .filter((entry) => !entry.revokedAt)
      .map((entry) => {
        const secret = entry.key;
        const rest: Omit<ApiKeyRecord, 'hash' | 'key'> = {
          id: entry.id,
          label: entry.label,
          createdAt: entry.createdAt,
          lastUsedAt: entry.lastUsedAt,
          revokedAt: entry.revokedAt,
        };
        return {
          ...rest,
          copyable: typeof secret === "string" && secret.length > 0,
          preview: maskKey(secret),
        };
      });
  }
  revealKey(id: string): { id: string; label: string; key: string } {
    const r = this.data.keys.find((k) => k.id === id && !k.revokedAt);
    if (!r) throw fault("KEY_NOT_FOUND", 404);
    if (typeof r.key !== "string" || !r.key)
      throw fault("KEY_SECRET_UNAVAILABLE", 409);
    return { id: r.id, label: r.label, key: r.key };
  }
  authenticate(key: unknown): { id: string } | null {
    if (typeof key !== "string" || key.length > 256) return null;
    const hash = digest(key),
      record = this.data.keys.find((v) => !v.revokedAt && equal(hash, v.hash));
    if (!record) return null;
    record.lastUsedAt = Date.now();
    return { id: record.id };
  }
  revokeKey(id: string): void {
    const r = this.data.keys.find((k) => k.id === id);
    if (!r) throw fault("KEY_NOT_FOUND", 404);
    r.revokedAt ??= Date.now();
    delete r.key;
    this.save();
  }
  importProfile(input: unknown): void {
    const next = normalizeOAuthProfile(input);
    if (this.data.accounts.length)
      throw fault("PROFILE_CHANGE_REQUIRES_EMPTY_ACCOUNTS", 409);
    this.data.profile = next;
    this.save();
  }
}

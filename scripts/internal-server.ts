#!/usr/bin/env node
// Controls an explicitly provisioned local deployment, never initializes accounts.
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { normalizeRoutingAccountIds } from '../src/gateway/routing-policy.ts';
import { createPrivateFileStore, failWithCode as fail, sleep, errorField, assertSourcePath, type VerifiedSnapshot } from "./internal-private-files.ts";
import { bestEffort } from '../src/best-effort.ts';
import type { ChildProcess } from "node:child_process";
export const COMMANDS: readonly string[] = Object.freeze([
  "start",
  "stop",
  "restart",
  "deploy",
  "status",
  "rollback",
  "supervise",
]);

export interface DeploymentControl {
  base: string;
  directory: string;
  source: string;
  runtimeSha256: string;
  sourceCommit?: string | undefined;
  serverPid?: number | null | undefined;
  callbackPort?: number | undefined;
  quotaFailover?: boolean | undefined;
  emptyResponseFailover?: boolean | undefined;
  automaticRecovery?: boolean | undefined;
  routingAccountIds?: unknown;
  previousSource?: string | undefined;
  previousRuntimeSha256?: string | undefined;
  previousSourceCommit?: string | undefined;
  [key: string]: unknown;
}

export interface DeploymentStatusNotRunning {
  running: false;
  base: string;
  sourceCommit: string | undefined;
}

export interface DeploymentStatusRunning {
  running: true;
  base: string;
  sourceCommit: string | undefined;
  runtimeSha256: string;
  healthStatus: number;
  readyStatus: number;
  liveFailoverDisabled: boolean;
  generalFailoverDisabled: boolean;
  quotaFailoverEnabled: boolean;
  emptyResponseFailoverEnabled: boolean;
  automaticRecoveryEnabled: boolean;
  loopbackOnly: true;
}

export type DeploymentStatus = DeploymentStatusNotRunning | DeploymentStatusRunning;

export interface StopResult {
  stopped: boolean;
  normalShutdown?: boolean | undefined;
  alreadyStopped?: boolean | undefined;
}

export interface SuperviseResult {
  stopped: boolean;
  errorCode?: string | undefined;
}

export interface LocalController {
  start: () => Promise<DeploymentStatus & { started: true }>;
  stop: (localOnly?: boolean) => Promise<StopResult>;
  restart: () => Promise<DeploymentStatus & { started: true }>;
  deploy: () => Promise<DeploymentStatus & { started?: true | undefined; deployed: true; unchanged?: boolean | undefined }>;
  status: () => Promise<DeploymentStatus>;
  rollback: () => Promise<DeploymentStatus & { started: true }>;
  supervise: () => Promise<SuperviseResult>;
  verifyDeployment: () => Promise<{ running: boolean; supervised: boolean }>;
  withDeploymentLock?: ((fn: () => Promise<unknown>) => Promise<unknown>) | undefined;
}

export interface LocalControllerOptions {
  root?: string | undefined;
  wakeSupervisor?: (() => Promise<void>) | undefined;
}

interface ServiceIntent {
  enabled: boolean;
  revision: string;
  [key: string]: unknown;
}

interface DeploymentHealth {
  liveValidation?: boolean | undefined;
  generalFailoverDisabled?: boolean | undefined;
  quotaFailoverEnabled?: boolean | undefined;
  emptyResponseFailoverEnabled?: boolean | undefined;
  automaticRecoveryEnabled?: boolean | undefined;
}

export function createLocalController({
  root = path.resolve(import.meta.dirname, ".."),
  wakeSupervisor,
}: LocalControllerOptions = {}): LocalController {
  root = path.resolve(root);
  const privateRoot = path.join(root, ".gemini-app2api/internal");
  const controlPath = path.join(privateRoot, "control.private.json");
  const supervisorPath = path.join(privateRoot, "supervisor.private.lock");
  const intentPath = path.join(privateRoot, "service-intent.private.json");
  const registrationPath = path.join(privateRoot, "service-registration.private.json");
  const ackPath = path.join(privateRoot, "supervisor-ack.private.json");
  let supervising = false;
  const waitBuf = typeof SharedArrayBuffer === "function"
    ? new Int32Array(new SharedArrayBuffer(4))
    : null;
  const pauseSync = (ms: number): void => {
    if (waitBuf) Atomics.wait(waitBuf, 0, 0, ms);
  };
  const { exists, readVerified, safeFile, atomicJSON, readJSONIfExists, dead, snapshotIfExists, unchanged } = createPrivateFileStore({ privateRoot, pauseSync });

  function loadControl(): DeploymentControl {
    let snap: VerifiedSnapshot | null;
    try {
      snap = readVerified(controlPath, { retryMissing: true });
    } catch (e) {
      if (errorField(e, 'code') === "ENOENT") fail("INTERNAL_DEPLOYMENT_REQUIRED");
      throw e;
    }
    if (!snap) fail("INTERNAL_DEPLOYMENT_REQUIRED");
    let c: DeploymentControl;
    try {
      c = JSON.parse(snap.bytes) as DeploymentControl;
    } catch {
      fail("INVALID_DEPLOYMENT_CONTROL");
    }
    let url: URL;
    try {
      url = new URL(c.base);
    } catch {
      fail("LOOPBACK_REQUIRED");
    }
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      fail("LOOPBACK_REQUIRED");
    if (c.directory !== path.join(privateRoot, "state"))
      fail("STATE_SCOPE_GUARD");
    assertSourcePath(root, c.source);
    if (!/^[a-f0-9]{64}$/.test(c.runtimeSha256))
      fail("INVALID_PINNED_HASH");
    if (
      c.callbackPort !== undefined &&
      (!Number.isInteger(c.callbackPort) ||
        c.callbackPort < 1 ||
        c.callbackPort > 65535)
    )
      fail("INVALID_CALLBACK_PORT");
    if (Object.hasOwn(c, 'quotaFailover') && typeof c.quotaFailover !== 'boolean') fail('INVALID_QUOTA_FAILOVER');
    if (Object.hasOwn(c, 'emptyResponseFailover') && typeof c.emptyResponseFailover !== 'boolean') fail('INVALID_EMPTY_RESPONSE_FAILOVER');
    if (Object.hasOwn(c, 'automaticRecovery') && typeof c.automaticRecovery !== 'boolean') fail('INVALID_AUTOMATIC_RECOVERY');
    if (Object.hasOwn(c, 'routingAccountIds')) {
      if (!Array.isArray(c.routingAccountIds)) fail('INVALID_ROUTING_ACCOUNT_IDS');
      normalizeRoutingAccountIds(c.routingAccountIds);
    }
    return c;
  }
  const saveControl = (c: DeploymentControl): void => { atomicJSON(controlPath, c); };
  async function recoverDeadLock(c: DeploymentControl): Promise<void> {
    const lock = path.join(c.directory, "runtime.lock");
    const prior = snapshotIfExists(lock);
    if (!prior) return;
    const pid = Number(prior.bytes.trim());
    if (!Number.isSafeInteger(pid) || pid < 2 || pid !== c.serverPid) fail("OWNERSHIP_GUARD");
    if (!dead(pid)) return;
    await verifySource(c);
    const current = loadControl();
    if (current.serverPid !== pid || current.source !== c.source || current.runtimeSha256 !== c.runtimeSha256)
      fail("OWNERSHIP_GUARD");
    try {
      unchanged(lock, prior);
      if (!dead(pid)) fail("PROCESS_GUARD");
      fs.unlinkSync(lock);
    } catch (e) {
      if (errorField(e, 'code') !== "ENOENT") throw e;
    }
  }
  function supervisorActive(): boolean {
    let prior: VerifiedSnapshot | null = snapshotIfExists(supervisorPath);
    if (!prior) return false;
    for (let n = 0; n < 5 && prior.bytes === ""; n++) {
      pauseSync(5);
      prior = snapshotIfExists(supervisorPath);
      if (!prior) return false;
    }
    const pid: unknown = (JSON.parse(prior.bytes) as { pid?: unknown }).pid;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 2) fail("SUPERVISOR_OWNERSHIP_GUARD");
    if (!dead(pid)) return true;
    try {
      unchanged(supervisorPath, prior);
      if (!dead(pid)) fail("SUPERVISOR_OWNERSHIP_GUARD");
      fs.unlinkSync(supervisorPath);
    } catch (e) {
      if (errorField(e, 'code') !== "ENOENT") throw e;
    }
    return false;
  }
  function managed(): boolean {
    if (supervising) return false;
    safeFile(registrationPath, { allowMissing: true });
    return supervisorActive() || exists(registrationPath);
  }
  function intent(): ServiceIntent {
    const snap: VerifiedSnapshot | null = snapshotIfExists(intentPath);
    if (!snap) return { enabled: true, revision: "initial" };
    let value: unknown;
    try {
      value = JSON.parse(snap.bytes);
    } catch {
      fail("INVALID_SERVICE_INTENT");
    }
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      typeof (value as { enabled?: unknown }).enabled !== "boolean" ||
      typeof (value as { revision?: unknown }).revision !== "string"
    ) {
      fail("INVALID_SERVICE_INTENT");
    }
    return value as ServiceIntent;
  }
  async function request(enabled: boolean): Promise<void> {
    const value = { enabled, revision: `${String(process.pid)}-${String(Date.now())}-${String(Math.random())}` };
    atomicJSON(intentPath, value);
    if (!supervisorActive()) {
      if (!enabled) return;
      if (wakeSupervisor) await wakeSupervisor();
      else {
        const { createService } = await import("./internal-service.ts");
        createService({ root }).wake();
      }
    }
    for (let n = 0; n < 200; n++) {
      const ack = readJSONIfExists(ackPath) as { revision?: unknown; error?: unknown } | null;
      if (ack && ack.revision === value.revision) {
        if (ack.error) fail(ack.error as string);
        return;
      }
      if (!enabled && !supervisorActive()) {
        const finalAck = readJSONIfExists(ackPath) as { revision?: unknown; error?: unknown } | null;
        if (finalAck && finalAck.revision === value.revision && finalAck.error) fail(finalAck.error as string);
        return;
      }
      await sleep(100);
    }
    fail("SUPERVISOR_REQUEST_TIMEOUT");
  }
  function ownedPid(c: DeploymentControl): number | null {
    const lock = path.join(c.directory, "runtime.lock");
    let snap: VerifiedSnapshot | null = snapshotIfExists(lock);
    if (!snap) return null;
    for (let n = 0; n < 3 && snap.bytes.trim() === ""; n++) {
      pauseSync(5);
      snap = snapshotIfExists(lock);
      if (!snap) return null;
    }
    const pid = Number(snap.bytes.trim());
    if (!Number.isSafeInteger(pid) || pid < 2 || pid !== c.serverPid)
      fail("OWNERSHIP_GUARD");
    let owned = false;
    const entry = path.join(c.source, "src/gateway-server.ts");
    try {
      if (process.platform === "linux") {
        const cmdline = fs.readFileSync(`/proc/${String(pid)}/cmdline`, "utf8");
        if (!cmdline) fail("STALE_LOCK_REQUIRES_INSPECTION");
        owned = cmdline.split("\0").includes(entry);
      } else {
        for (let attempt = 0; attempt < 6; attempt++) {
          const out = execFileSync(
            "ps",
            ["-p", String(pid), "-o", "stat=,command="],
            { encoding: "utf8" },
          ).trimStart();
          const space = out.search(/\s/);
          const stat = space === -1 ? out.trim() : out.slice(0, space);
          const command = space === -1 ? "" : out.slice(space).trimStart();
          owned = command.includes(entry);
          if (owned) break;
          // Exiting/zombie processes can drop user argv before state switches to E/Z or disappears.
          if (!out || /[EZ?]/.test(stat) || !command)
            fail("STALE_LOCK_REQUIRES_INSPECTION");
          if (/^(\([^)]+\)|<defunct>|<exiting>)$/.test(command.trim()) && attempt < 5) {
            pauseSync(5);
            continue;
          }
          break;
        }
      }
    } catch {
      fail("STALE_LOCK_REQUIRES_INSPECTION");
    }
    if (!owned) fail("PROCESS_GUARD");
    return pid;
  }
  async function verifySource(c: DeploymentControl): Promise<void> {
    assertSourcePath(root, c.source);
    const { runtimeHash } = await import(
      pathToFileURL(path.join(c.source, "scripts/live-acceptance.ts")).href
    ) as { runtimeHash: () => string };
    if (runtimeHash() !== c.runtimeSha256) fail("PINNED_SOURCE_MISMATCH");
    if (Object.hasOwn(c, 'routingAccountIds') && !exists(path.join(c.source, 'src/gateway/routing-policy.ts')))
      fail('ROUTING_POLICY_UNSUPPORTED_BY_SOURCE');
    if (c.quotaFailover === true && !exists(path.join(c.source, 'src/gateway/quota-failover.ts')))
      fail('QUOTA_FAILOVER_UNSUPPORTED_BY_SOURCE');
    if (c.emptyResponseFailover === true && !exists(path.join(c.source, 'src/gateway/output-recovery.ts')))
      fail('EMPTY_RESPONSE_FAILOVER_UNSUPPORTED_BY_SOURCE');
    if (c.automaticRecovery === true && !exists(path.join(c.source, 'src/gateway/automatic-recovery.ts')))
      fail('AUTOMATIC_RECOVERY_UNSUPPORTED_BY_SOURCE');
  }
  async function readOwnedState(onControl?: (control: DeploymentControl) => Promise<void>): Promise<{ c: DeploymentControl; pid: number | null }> {
    let c: DeploymentControl = loadControl();
    for (let attempt = 0; attempt < 30; attempt++) {
      if (onControl) {
        await onControl(c);
        const refreshed = loadControl();
        if (JSON.stringify(refreshed) !== JSON.stringify(c)) {
          c = refreshed;
          await onControl(c);
        }
      }
      try {
        return { c, pid: ownedPid(c) };
      } catch (e) {
        if (errorField(e, 'code') !== "OWNERSHIP_GUARD" || attempt === 29) throw e;
        if (attempt > 0) await sleep(10);
        c = loadControl();
      }
    }
    return fail("OWNERSHIP_GUARD");
  }
  async function status(): Promise<DeploymentStatus> {
    const { c, pid } = await readOwnedState();
    if (!pid)
      return { running: false, base: c.base, sourceCommit: c.sourceCommit };
    const response = await fetch(c.base + "/health", {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    const health: DeploymentHealth = await response.json() as DeploymentHealth;
    const ready = await fetch(c.base + "/ready", {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    return {
      running: true,
      base: c.base,
      sourceCommit: c.sourceCommit,
      runtimeSha256: c.runtimeSha256,
      healthStatus: response.status,
      readyStatus: ready.status,
      liveFailoverDisabled: health.liveValidation === true,
      generalFailoverDisabled: health.generalFailoverDisabled === true || health.liveValidation === true,
      quotaFailoverEnabled: health.quotaFailoverEnabled === true,
      emptyResponseFailoverEnabled: health.emptyResponseFailoverEnabled === true,
      automaticRecoveryEnabled: health.automaticRecoveryEnabled === true,
      loopbackOnly: true,
    };
  }
  async function stop(localOnly: boolean = false): Promise<StopResult> {
    if (!localOnly && managed()) {
      await request(false);
      if (!supervisorActive()) return stop(true);
      return { stopped: true, normalShutdown: true };
    }
    const c = loadControl();
    await recoverDeadLock(c);
    const pid = ownedPid(c);
    if (!pid) return { stopped: true, alreadyStopped: true };
    process.kill(pid, "SIGTERM");
    for (let n = 0; n < 150; n++) {
      if (!exists(path.join(c.directory, "runtime.lock")) &&
          (!supervising || !supervisedChild || supervisedChild.pid !== pid ||
           supervisedChild.exitCode !== null || supervisedChild.signalCode !== null)) {
        c.serverPid = null;
        saveControl(c);
        return { stopped: true, normalShutdown: true };
      }
      await sleep(100);
    }
    fail("NORMAL_SHUTDOWN_TIMEOUT");
  }
  function environmentFile(): string | null {
    const file: string | null = process.env.GATEWAY_ENV_FILE
      ? path.resolve(root, process.env.GATEWAY_ENV_FILE)
      : exists(path.join(root, ".env")) ? path.join(root, ".env") : null;
    if (file) {
      const snap = readVerified(file, { readBytes: false }) as VerifiedSnapshot;
      if (snap.stat.size > 65536) fail("UNSAFE_ENV_FILE");
    }
    return file;
  }
  async function start(): Promise<DeploymentStatus & { started: true }> {
    if (managed()) {
      let c: DeploymentControl;
      try {
        const state = await readOwnedState();
        c = state.c;
        if (state.pid) fail("ALREADY_RUNNING");
      } catch (e) {
        if (errorField(e, 'code') !== "STALE_LOCK_REQUIRES_INSPECTION") throw e;
        c = loadControl();
      }
      await verifySource(c);
      await request(true);
      return { ...await status(), started: true };
    }
    const c = loadControl();
    await recoverDeadLock(c);
    if (ownedPid(c)) fail("ALREADY_RUNNING");
    await verifySource(c);
    safeFile(path.join(c.directory, "state.json"));
    const envFile = environmentFile();
    const log = path.join(privateRoot, "server.private.log");
    safeFile(log, { allowMissing: true });
    const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
    let child: ChildProcess | undefined;
    let spawnError = false;
    const isSpawnError = (): boolean => spawnError;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 ||
          (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
          (typeof process.getuid === "function" && stat.uid !== process.getuid())) fail("UNSAFE_PRIVATE_FILE");
      child = spawn(
        process.execPath,
        [path.join(c.source, "src/gateway-server.ts")],
        {
          cwd: c.source,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            LANG: process.env.LANG || "C",
            GATEWAY_DATA_DIR: c.directory,
            GATEWAY_HOST: "127.0.0.1",
            PORT: new URL(c.base).port,
            GATEWAY_CALLBACK_HOST: "127.0.0.1",
            GATEWAY_CALLBACK_PORT: String(c.callbackPort ?? 18785),
            GATEWAY_LIVE_VALIDATION: "1",
            GATEWAY_QUOTA_FAILOVER: c.quotaFailover === true ? "1" : "0",
            GATEWAY_EMPTY_RESPONSE_FAILOVER: c.emptyResponseFailover === true ? "1" : "0",
            GATEWAY_AUTOMATIC_RECOVERY: c.automaticRecovery === true ? '1' : '0',
            ...(Object.hasOwn(c, 'routingAccountIds')
              ? { GATEWAY_ROUTING_ACCOUNT_IDS: JSON.stringify(c.routingAccountIds) }
              : {}),
            ...(Object.hasOwn(process.env, "GATEWAY_ADMIN_PASSWORD")
              ? { GATEWAY_ADMIN_PASSWORD: process.env.GATEWAY_ADMIN_PASSWORD }
              : {}),
            ...(envFile ? { GATEWAY_ENV_FILE: envFile } : {}),
          },
          detached: !supervising,
          stdio: ["ignore", fd, fd],
        },
      );
      child.once("error", () => {
        spawnError = true;
      });
      if (!supervising) child.unref();
    } finally {
      fs.closeSync(fd);
    }
    const spawnedChild: ChildProcess = child;
    if (spawnedChild.pid !== undefined && Number.isSafeInteger(spawnedChild.pid) && spawnedChild.pid >= 2) {
      c.serverPid = spawnedChild.pid;
      saveControl(c);
    }
    if (supervising) { supervisedChild = spawnedChild; supervisedControl = c; }
    for (let n = 0; n < 150; n++) {
      if (isSpawnError() || spawnedChild.exitCode !== null || spawnedChild.signalCode !== null) fail("SERVER_START_FAILED");
      let s: DeploymentStatus | null;
      try {
        s = await status();
      } catch {
        s = null;
      }
      if (s && s.running && s.healthStatus === 200 && s.generalFailoverDisabled &&
          (c.quotaFailover === true ? s.quotaFailoverEnabled : true) &&
          (c.emptyResponseFailover === true ? s.emptyResponseFailoverEnabled : true) &&
          (c.automaticRecovery === true ? s.automaticRecoveryEnabled : true) &&
          (c.quotaFailover === true || c.emptyResponseFailover === true || c.automaticRecovery === true || s.liveFailoverDisabled))
        return { ...s, started: true };
      await sleep(100);
    }
    fail("STARTUP_TIMEOUT");
  }
  async function restart(): Promise<DeploymentStatus & { started: true }> {
    await verifySource(loadControl());
    await stop();
    return start();
  }
  async function deploy(): Promise<DeploymentStatus & { started?: true | undefined; deployed: true; unchanged?: boolean | undefined }> {
    let c: DeploymentControl = loadControl();
    let commit: string = "local";
    try {
      const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (/^[0-9a-f]{7,40}$/i.test(head)) commit = head;
    } catch { commit = "local"; }
    const { runtimeHash } = await import(
      pathToFileURL(path.join(root, "scripts/live-acceptance.ts")).href
    ) as { runtimeHash: () => string };
    const hash: string = runtimeHash();
    const target = path.join(
      root,
      "artifacts/internal-server",
      `source-${commit}-${hash.slice(0, 12)}`,
    );
    if (!exists(target)) {
      execFileSync(
        process.execPath,
        [path.join(root, "scripts/export-release.ts"), target],
        { cwd: root, stdio: ["ignore", "ignore", "ignore"] },
      );
    }
    await verifySource({ ...c, source: target, runtimeSha256: hash });
    if (c.source === target && c.runtimeSha256 === hash && c.sourceCommit === commit) {
      const current = await status();
      if (current.running && current.healthStatus === 200)
        return { ...current, deployed: true, unchanged: true };
    }
    await stop();
    c = loadControl();
    const previous = {
      source: c.source,
      runtimeSha256: c.runtimeSha256,
      sourceCommit: c.sourceCommit,
    };
    Object.assign(c, {
      previousSource: previous.source,
      previousRuntimeSha256: previous.runtimeSha256,
      previousSourceCommit: previous.sourceCommit,
      source: target,
      runtimeSha256: hash,
      sourceCommit: commit,
    });
    saveControl(c);
    try {
      return { ...(await start()), deployed: true };
    } catch (error) {
      try {
        const revert = loadControl();
        Object.assign(revert, {
          source: previous.source,
          runtimeSha256: previous.runtimeSha256,
          sourceCommit: previous.sourceCommit || "previous-runtime",
        });
        saveControl(revert);
        await start();
      } catch {
        throw error;
      }
      throw error;
    }
  }
  async function rollback(): Promise<DeploymentStatus & { started: true }> {
    let c: DeploymentControl = loadControl();
    if (!c.previousSource || !c.previousRuntimeSha256)
      fail("ROLLBACK_SOURCE_UNAVAILABLE");
    // Verify rollback candidate before stopping the running service; never restore stale credentials.
    await verifySource({
      ...c,
      source: c.previousSource,
      runtimeSha256: c.previousRuntimeSha256,
    });
    await stop();
    c = loadControl();
    if (!c.previousSource || !c.previousRuntimeSha256)
      fail("ROLLBACK_SOURCE_UNAVAILABLE");
    const rollbackSource: string = c.previousSource;
    const rollbackRuntimeSha256: string = c.previousRuntimeSha256;
    const rollbackSourceCommit: string | undefined = c.previousSourceCommit;
    const current = {
      source: c.source,
      runtimeSha256: c.runtimeSha256,
      sourceCommit: c.sourceCommit,
    };
    Object.assign(c, {
      source: rollbackSource,
      runtimeSha256: rollbackRuntimeSha256,
      sourceCommit: rollbackSourceCommit || "previous-runtime",
      previousSource: current.source,
      previousRuntimeSha256: current.runtimeSha256,
      previousSourceCommit: current.sourceCommit,
    });
    saveControl(c);
    return start();
  }
  let supervisedChild: ChildProcess | undefined;
  let supervisedControl: DeploymentControl | undefined;
  async function verifyDeployment(): Promise<{ running: boolean; supervised: boolean }> {
    let verifiedKey: string | null = null;
    const ensureVerified = async (c: DeploymentControl): Promise<void> => {
      const key = JSON.stringify([
        c.base,
        c.callbackPort,
        c.source,
        c.runtimeSha256,
        c.directory,
        c.routingAccountIds,
        c.quotaFailover,
        c.emptyResponseFailover,
        c.automaticRecovery,
      ]);
      if (key !== verifiedKey) {
        await verifySource(c);
        safeFile(path.join(c.directory, "state.json"));
        verifiedKey = key;
      }
    };
    const { pid } = await readOwnedState(ensureVerified);
    return { running: Boolean(pid), supervised: supervisorActive() };
  }
  async function supervise(): Promise<SuperviseResult> {
    loadControl();
    if (supervisorActive()) fail("SUPERVISOR_ALREADY_RUNNING");
    // An unregistered standalone start may already be between verification and spawn.
    if (!exists(registrationPath) && exists(path.join(privateRoot, "controller.private.lock")))
      fail("CONTROLLER_BUSY");
    const token = `${String(process.pid)}-${String(Math.random())}`;
    const lockFd = fs.openSync(
      supervisorPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fs.fchmodSync(lockFd, 0o600);
      fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, token }));
      fs.fsyncSync(lockFd);
    } catch (e) {
      bestEffort(() => { fs.closeSync(lockFd); });
      bestEffort(() => { fs.unlinkSync(supervisorPath); });
      throw e;
    }
    fs.closeSync(lockFd);
    supervising = true;
    let stopping = false, failures = 0;
    const isStopping = (): boolean => stopping;
    let lastRevision: string | undefined;
    const onSignal = (): void => { stopping = true; };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    try {
      // Never adopt an unrelated gateway: an installer must first stop it.
      await recoverDeadLock(loadControl());
      if (ownedPid(loadControl())) fail("UNMANAGED_SERVER_RUNNING");
      while (!isStopping()) {
        const desired = intent();
        try {
          if (!desired.enabled) {
            if (supervisedChild && supervisedChild.exitCode === null && supervisedChild.signalCode === null)
              await stop();
            await recoverDeadLock(loadControl());
            failures = 0;
          } else {
            if (!supervisedChild || supervisedChild.exitCode !== null || supervisedChild.signalCode !== null) {
              if (supervisedChild) {
                failures++;
                await sleep(Math.min(2000, 100 * 2 ** Math.min(failures, 5)));
                if (isStopping() || !intent().enabled) continue;
              }
              try { await start(); }
              catch (e) { if (errorField(e, 'code') === "SERVER_START_FAILED") continue; throw e; }
            }
          }
          if (lastRevision !== desired.revision) {
            atomicJSON(ackPath, { revision: desired.revision });
            lastRevision = desired.revision;
          }
        } catch (e) {
          const failureCode = errorField(e, 'code');
          atomicJSON(ackPath, { revision: desired.revision, error: typeof failureCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(failureCode) ? failureCode : "SUPERVISOR_FAILED" });
          throw e;
        }
        await sleep(100);
      }
    } catch (e) {
      // Configuration/ownership failures are terminal, successful exits for launchd.
      // Only an unexpected supervisor process crash should trigger launchd KeepAlive.
      const failureCode = errorField(e, 'code');
      return { stopped: true, errorCode: typeof failureCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(failureCode) ? failureCode : "SUPERVISOR_FAILED" };
    } finally {
      // Only this supervisor's validated direct child may be signalled.
      try {
        if (supervisedChild && supervisedChild.exitCode === null && supervisedChild.signalCode === null) {
          // Use the verified spawn snapshot, never an untrusted replacement control file.
          const child: ChildProcess = supervisedChild;
          const c: DeploymentControl = supervisedControl as DeploymentControl;
          if (ownedPid(c) !== child.pid) fail("OWNERSHIP_GUARD");
          process.kill(child.pid, "SIGTERM");
          for (let n = 0; n < 150; n++) {
            if (child.exitCode !== null || child.signalCode !== null) break;
            await sleep(100);
          }
          if (child.exitCode === null && child.signalCode === null) fail("NORMAL_SHUTDOWN_TIMEOUT");
          if (exists(path.join(c.directory, "runtime.lock"))) fail("NORMAL_SHUTDOWN_TIMEOUT");
          try {
            const current = loadControl();
            if (current.serverPid === c.serverPid) { current.serverPid = null; saveControl(current); }
          } catch { /* Never overwrite unsafe/replaced configuration during shutdown. */ }
        }
      } finally {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
        const lock = readJSONIfExists(supervisorPath) as { token?: unknown } | null;
        bestEffort(() => {
          if (lock?.token === token) {
            try {
              fs.unlinkSync(supervisorPath);
            } catch (e) {
              if (errorField(e, 'code') !== "ENOENT") throw e;
            }
          }
        });
        supervising = false;
      }
    }
    return { stopped: true };
  }
  // A single foreground command owns intent/control mutations at a time.
  const serialized = <T>(fn: () => Promise<T>): (() => Promise<T>) => async (): Promise<T> => {
    loadControl();
    const file = path.join(privateRoot, "controller.private.lock");
    for (let attempt = 0; attempt < 2; attempt++) {
      const prior = snapshotIfExists(file);
      if (prior) {
        let bytes = prior.bytes;
        if (bytes === "") {
          pauseSync(5);
          const retry = snapshotIfExists(file);
          if (!retry) continue;
          bytes = retry.bytes;
        }
        const pid = Number(bytes);
        if (!Number.isSafeInteger(pid) || pid < 2 || !dead(pid)) fail("CONTROLLER_BUSY");
        try {
          unchanged(file, prior);
          if (!dead(pid)) fail("CONTROLLER_BUSY");
          fs.unlinkSync(file);
        } catch (e) {
          if (errorField(e, 'code') === "ENOENT") continue;
          throw e;
        }
      }
      let fd: number;
      try {
        fd = fs.openSync(
          file,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
          0o600,
        );
      } catch (e) {
        if (errorField(e, 'code') === "EEXIST") fail("CONTROLLER_BUSY");
        throw e;
      }
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, String(process.pid));
      } catch (e) {
        bestEffort(() => { fs.closeSync(fd); });
        bestEffort(() => { fs.unlinkSync(file); });
        throw e;
      }
      try { return await fn(); }
      finally {
        bestEffort(() => { fs.closeSync(fd); });
        bestEffort(() => { fs.unlinkSync(file); });
      }
    }
    return fail("CONTROLLER_BUSY");
  };
  return { start: serialized(start), stop: serialized(stop), restart: serialized(restart),
    deploy: serialized(deploy), status, rollback: serialized(rollback), supervise, verifyDeployment,
    withDeploymentLock: (fn: () => Promise<unknown>): Promise<unknown> => serialized(fn)() };
}
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  try {
    const name: string = process.argv[2] ?? "status";
    if (!COMMANDS.includes(name) || process.argv.length > 3)
      fail("UNKNOWN_COMMAND");
    const controller: LocalController = createLocalController();
    const result: unknown = name === "start" ? await controller.start()
      : name === "stop" ? await controller.stop()
      : name === "restart" ? await controller.restart()
      : name === "deploy" ? await controller.deploy()
      : name === "rollback" ? await controller.rollback()
      : name === "supervise" ? await controller.supervise()
      : await controller.status();
    console.log(JSON.stringify(result));
  } catch (error) {
    const code: unknown = errorField(error, 'code');
    const errorCodeText = typeof code === "string" ? code : "";
    console.error(
      JSON.stringify({
        ok: false,
        errorCode: /^[A-Z0-9_]{1,80}$/.test(errorCodeText)
          ? errorCodeText
          : "LOCAL_CONTROL_FAILED",
      }),
    );
    process.exitCode = process.argv[2] === "supervise" && process.argv.length === 3 ? 0 : 1;
  }
}

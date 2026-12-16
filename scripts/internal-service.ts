#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createLocalController, type LocalController } from "./internal-server.ts";
import { hasNonWhitespaceControlChars } from '../src/text-guards.ts';

function fail(code: string): never { throw Object.assign(new Error(code), { code }); }
const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
const esc = (value: unknown): string => {
  if (hasNonWhitespaceControlChars(String(value))) fail("INVALID_SERVICE_PATH");
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
};
function errorField(error: unknown, key: string): unknown {
  return typeof error === 'object' && error !== null ? (error as Record<string, unknown>)[key] : undefined;
}
export interface InternalServiceOptions {
  root?: string | undefined;
  home?: string | undefined;
  platform?: string | undefined;
  node?: string | undefined;
  uid?: number | undefined;
  launchctl?: ((...args: string[]) => unknown) | undefined;
  controller?: LocalController | undefined;
}
export interface InternalService {
  install: () => Promise<{ installed: boolean; loaded: boolean; label: string; plistPath: string }>;
  uninstall: () => Promise<{ uninstalled: boolean; label: string }>;
  status: () => { installed: boolean; loaded: boolean; label: string; plistPath: string };
  wake: () => void;
  plist: () => string;
  plistPath: string;
  logPath: string;
  label: string;
  domain: string;
  target: string;
}
export function createService({
  root = path.resolve(import.meta.dirname, ".."), home = process.env.HOME,
  platform = process.platform, node = process.execPath,
  uid = typeof process.getuid === "function" ? process.getuid() : -1,
  launchctl = (...args: string[]): string => execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
  controller,
}: InternalServiceOptions = {}): InternalService {
  root = path.resolve(root);
  controller ??= createLocalController({ root });
  const localController: LocalController = controller;
  const label = `com.gemini-app2api.internal.${hash(root).slice(0, 32)}`;
  const plistPath = path.join(home ?? "", "Library/LaunchAgents", `${label}.plist`);
  const domain = `gui/${String(uid)}`, target = `${domain}/${label}`;
  const privateDir = path.join(root, ".gemini-app2api/internal");
  const registration = path.join(privateDir, "service-registration.private.json");
  // launchd opens stdio and changes cwd before Node runs; keep that setup out of protected project folders.
  const logDirectory = path.join(home ?? "", "Library/Logs/gemini-app2api", label);
  const log = path.join(logDirectory, "service.private.log");
  function check(): void {
    if (platform !== "darwin" || !home || !path.isAbsolute(home) || uid < 0)
      fail("MACOS_USER_SESSION_REQUIRED");
    if (!path.isAbsolute(node)) fail("ABSOLUTE_NODE_REQUIRED");
    if ([root, home, node].some((p) => /[\r\n]/.test(p))) fail("INVALID_SERVICE_PATH");
  }
  // Reject links throughout the path, and require user-owned non-writable service directories.
  function ancestors(dir: string, ownedRoot: string): void {
    for (let p = dir; ; p = path.dirname(p)) {
      const s = fs.lstatSync(p);
      if (!s.isDirectory() || s.isSymbolicLink()) fail("UNSAFE_SERVICE_PATH");
      if (p === ownedRoot || p.startsWith(ownedRoot + path.sep)) {
        if (s.uid !== uid || s.mode & 0o022) fail("UNSAFE_SERVICE_PATH");
      }
      if (p === path.dirname(p)) break;
    }
  }
  function safe(file: string): fs.Stats {
    ancestors(path.dirname(file), file.startsWith(privateDir + path.sep) ? root : home as string);
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.uid !== uid || s.mode & 0o077)
      fail("UNSAFE_SERVICE_FILE");
    return s;
  }
  function exists(file: string): boolean { try { fs.lstatSync(file); return true; } catch (e) { if (errorField(e, 'code') === "ENOENT") return false; throw e; } }
  function plist(): string {
    if (!path.isAbsolute(node)) fail("ABSOLUTE_NODE_REQUIRED");
    const args = [node, path.join(root, "scripts/internal-server.ts"), "supervise"];
    return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${esc(label)}</string><key>ProgramArguments</key><array>${args.map((a) => `<string>${esc(a)}</string>`).join("")}</array><key>WorkingDirectory</key><string>${esc(home)}</string><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>5</integer><key>Umask</key><integer>63</integer><key>StandardOutPath</key><string>${esc(log)}</string><key>StandardErrorPath</key><string>${esc(log)}</string></dict></plist>\n`;
  }
  const registrationBytes = (): string => JSON.stringify({ version: 1, root, node, label, plistPath, plistSha256: hash(plist()) });
  function owned(required = true): boolean {
    for (const [file, base] of [[plistPath, home as string], [registration, root]] as Array<[string, string]>) {
      let dir = path.dirname(file);
      while (!exists(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
      ancestors(dir, base);
    }
    const p = exists(plistPath), r = exists(registration);
    if (!p && !r && !required) return false;
    if (p) { safe(plistPath); if (fs.readFileSync(plistPath, "utf8") !== plist()) fail("SERVICE_OWNERSHIP_GUARD"); }
    if (r) { safe(registration); if (fs.readFileSync(registration, "utf8") !== registrationBytes()) fail("SERVICE_OWNERSHIP_GUARD"); }
    if (!p || !r) fail("SERVICE_OWNERSHIP_GUARD");
    return true;
  }
  function loaded(verify = true): boolean {
    let output: unknown;
    try { output = launchctl("print", target); }
    catch (e) { if (errorField(e, 'status') === 113 || errorField(e, 'code') === "SERVICE_NOT_LOADED") return false; throw e; }
    if (verify) {
      const text = typeof output === "string" ? output : "";
      const value = (key: string): string | undefined => text.match(new RegExp(`^\\s*${key} = (.+)$`, "m"))?.[1]?.trim();
      const args = text.match(/^\s*arguments = \{\r?\n([\s\S]*?)^\s*\}/m)?.[1]
        ?.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (value("path") !== plistPath || value("program") !== node ||
          JSON.stringify(args) !== JSON.stringify([node, path.join(root, "scripts/internal-server.ts"), "supervise"]))
        fail("LOADED_SERVICE_OWNERSHIP_GUARD");
    }
    return true;
  }
  function privateLayout(): void {
    ancestors(privateDir, root);
    if (fs.lstatSync(privateDir).mode & 0o077) fail("UNSAFE_SERVICE_PATH");
  }
  function ensureAgents(): void {
    ancestors(home as string, home as string);
    for (const dir of [path.join(home as string, "Library"), path.dirname(plistPath), path.join(home as string, "Library/Logs"), path.dirname(logDirectory), logDirectory]) {
      if (!exists(dir)) fs.mkdirSync(dir, { mode: 0o700 });
      ancestors(dir, home as string);
    }
    if (fs.lstatSync(logDirectory).mode & 0o077) fail("UNSAFE_SERVICE_PATH");
  }
  function createPrivate(file: string, bytes = ""): void {
    if (exists(file)) safe(file);
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const s = fs.fstatSync(fd);
      if (!s.isFile() || s.nlink !== 1 || s.uid !== uid || s.mode & 0o077) fail("UNSAFE_SERVICE_FILE");
      if (bytes) fs.writeFileSync(fd, bytes);
    } finally { fs.closeSync(fd); }
  }
  async function install(): Promise<{ installed: boolean; loaded: boolean; label: string; plistPath: string }> {
    check(); privateLayout();
    let active: boolean | undefined;
    const prepare = async (): Promise<void> => {
      const deployment = await localController.verifyDeployment();
      // Refuse rather than steal a running detached gateway. Stop it explicitly first.
      const existing = owned(false);
      if (deployment.running && (!existing || !deployment.supervised)) fail("STOP_EXISTING_GATEWAY_FIRST");
      ensureAgents();
      active = loaded(existing);
      if (active && !existing) fail("SERVICE_OWNERSHIP_GUARD");
      createPrivate(log);
      createPrivate(path.join(privateDir, "server.private.log"));
      if (!existing) {
        fs.writeFileSync(plistPath, plist(), { flag: "wx", mode: 0o600 });
        fs.writeFileSync(registration, registrationBytes(), { flag: "wx", mode: 0o600 });
      }
    };
    if (localController.withDeploymentLock) await localController.withDeploymentLock(prepare);
    else await prepare(); // Test doubles need not implement controller serialization.
    // No fallback bootout: a bootstrap error is never authority to replace a job.
    if (!active) launchctl("bootstrap", domain, plistPath);
    return { installed: true, loaded: true, label, plistPath };
  }
  async function uninstall(): Promise<{ uninstalled: boolean; label: string }> {
    check(); privateLayout();
    if (!owned(false)) return { uninstalled: true, label };
    loaded(); // Validate a loaded job before requesting any shutdown.
    await localController.stop();
    owned();
    if (loaded()) launchctl("bootout", target);
    owned();
    fs.unlinkSync(plistPath);
    fs.unlinkSync(registration);
    return { uninstalled: true, label };
  }
  function status(): { installed: boolean; loaded: boolean; label: string; plistPath: string } {
    check();
    const installed = owned(false);
    const active = loaded(installed);
    if (active && !installed) fail("SERVICE_OWNERSHIP_GUARD");
    return { installed, loaded: active, label, plistPath };
  }
  function wake(): void {
    check(); privateLayout(); owned();
    if (!loaded()) launchctl("bootstrap", domain, plistPath);
    else launchctl("kickstart", target);
  }
  return { install, uninstall, status, wake, plist, plistPath, logPath: log, label, domain, target };
}
export const SERVICE_COMMANDS: readonly string[] = Object.freeze(["install", "uninstall", "status"]);
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const action: string = process.argv[2] ?? "status";
    if (!SERVICE_COMMANDS.includes(action) || process.argv.length > 3) fail("UNKNOWN_COMMAND");
    const service = createService();
    const result: unknown = action === "install" ? await service.install() : action === "uninstall" ? await service.uninstall() : service.status();
    console.log(JSON.stringify(result));
  }
  catch (e) {
    const code: unknown = errorField(e, 'code');
    console.error(JSON.stringify({ ok: false, errorCode: typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : "LOCAL_SERVICE_FAILED" }));
    process.exitCode = 1;
  }
}

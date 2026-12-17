// Shared file validation helpers for package build scripts.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const root = path.resolve(import.meta.dirname, "..");

export function trackedFiles(base: string = root): Set<string> | null {
  if (!fs.lstatSync(path.join(base, ".git"), { throwIfNoEntry: false })) return null;
  const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: base,
    encoding: "utf8",
  });
  if (inside.status !== 0 || inside.stdout.trim() !== "true")
    throw Error("Git worktree check failed: " + base);
  const listed = spawnSync("git", ["ls-files", "-z"], {
    cwd: base,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (listed.status !== 0)
    throw Error("git ls-files failed: " + listed.stderr.trim());
  return new Set(listed.stdout.split("\0").filter(Boolean));
}

export function assertContainedRegularFile(
  baseDir: string,
  relPosix: string,
  errorPrefix: string = "Unsafe release file",
): fs.Stats {
  if (
    typeof relPosix !== "string" ||
    !relPosix ||
    relPosix.includes("\\") ||
    path.isAbsolute(relPosix)
  ) {
    throw Error(`${errorPrefix}: ${relPosix}`);
  }
  const segments: string[] = relPosix.split("/");
  if (
    segments.length === 0 ||
    segments.some((seg) => !seg || seg === "." || seg === "..")
  ) {
    throw Error(`${errorPrefix}: ${relPosix}`);
  }
  const realBase = fs.realpathSync(baseDir);
  let cursor = baseDir;
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = path.join(cursor, segments[i] as string);
    const dirStat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw Error(`${errorPrefix}: ${relPosix}`);
    }
  }
  const fullPath = path.join(cursor, segments[segments.length - 1] as string);
  const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw Error(`${errorPrefix}: ${relPosix}`);
  }
  const realFile = fs.realpathSync(fullPath);
  const expectedReal = path.join(realBase, ...segments);
  if (realFile !== expectedReal) {
    throw Error(`${errorPrefix}: ${relPosix}`);
  }
  return stat;
}

export interface ResolvedCanonicalTarget {
  resolved: string;
  canonical: string;
  existing: fs.Stats | null;
}

export function resolveCanonicalTarget(targetPath: string): ResolvedCanonicalTarget {
  const resolved = path.resolve(targetPath);
  const existing = fs.lstatSync(resolved, { throwIfNoEntry: false }) ?? null;
  if (existing?.isSymbolicLink()) {
    throw Error(`Refusing to target symlink output path: ${resolved}`);
  }
  let cursor = resolved;
  const tail: string[] = [];
  for (;;) {
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink() && !fs.existsSync(cursor)) {
        throw Error(`Refusing dangling symlink ancestor: ${cursor}`);
      }
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const baseStat = fs.lstatSync(cursor, { throwIfNoEntry: false });
  const realAncestor = baseStat ? fs.realpathSync(cursor) : cursor;
  const canonical =
    tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
  return { resolved, canonical, existing };
}

export function checkFiles(files: readonly string[], base: string = root): void {
  const tracked = trackedFiles(base);
  for (const name of files) {
    if (
      name.includes("..") ||
      path.isAbsolute(name) ||
      (name !== ".env.example" && /(?:^|\/)\.env(?:$|[^/]*)/.test(name)) ||
      /(?:^|\/)(?:config|research|node_modules|\.pi|\.venv|test-results|playwright-report|__pycache__|\.DS_Store|oauth-profile[^/]*)(?:\/|$)|\.private\.|\.(?:dylib|so|pem|key|tgz)$/.test(
        name,
      )
    )
      throw Error("Forbidden release path: " + name);
    if (tracked && !tracked.has(name))
      throw Error("Untracked release file: " + name);
    assertContainedRegularFile(base, name, "Unsafe release file");
    if (/\.(?:png|jpg)$/.test(name)) continue;
    const text = fs.readFileSync(path.join(base, name), "utf8");
    if (
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bya29\.[\w.-]{15,}|\b1\/\/[\w.-]{20,}|\bgsk_[A-Za-z0-9_-]{20,}|\/Users\/[^\s/]+\/|\/home\/[^\s/]+\/|\/Applications\/PI-Desktop[.]app/.test(
        text,
      ) ||
      (name !== "src/gateway/oauth-client-defaults.ts" &&
        /\bGOCSPX-[\w-]{10,}/.test(text))
    )
      throw Error("Potential secret/private path: " + name);
  }
}

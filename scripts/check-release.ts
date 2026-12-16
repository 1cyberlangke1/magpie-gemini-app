import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  root,
  releaseWalkDirs,
  trackedFiles,
  sourceFiles,
  checkFiles,
  checkPackageScripts,
} from "./release-files.ts";
const tracked = trackedFiles(root);
if (tracked) {
  const untracked = execFileSync(
    "git",
    [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ...releaseWalkDirs,
      "docs/assets",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  )
    .split("\0")
    .filter(Boolean);
  assert.equal(
    untracked.length,
    0,
    "untracked file in curated directory: " + untracked[0],
  );
}
const source = sourceFiles();
if (tracked)
  for (const name of source)
    assert(tracked.has(name), "untracked curated source: " + name);
checkFiles(source);
checkPackageScripts(
  (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> | undefined }).scripts,
  source,
);
interface NpmPackResult {
  files: Array<{ path: string }>;
  unpackedSize: number;
}
const packed = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  }),
)[0] as NpmPackResult;
const files: string[] = packed.files.map((item) => item.path),
  names = new Set<string>(files);
checkFiles(files);
const approved = new Set(source);
for (const name of files)
  assert(approved.has(name), "npm file outside curated source: " + name);
for (const name of [
  "src/gateway-server.ts",
  "src/gateway/app.ts",
  "src/admin-v2/index.html",
  "src/admin-v2/app.ts",
  "src/admin-v2/styles.css",
  "src/admin-v2/logo.png",
  "LICENSE",
])
  assert(names.has(name), "missing runtime asset: " + name);
for (const name of files.filter((n) => /\.m?js$/.test(n))) {
  const text = fs.readFileSync(path.join(root, name), "utf8");
  const imports = [
    ...text.matchAll(
      /^\s*(?:import|export)\s+(?:[^;'"`]*?\sfrom\s*)?['"]([^'"]+)['"]/gm,
    ),
    ...text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g),
  ].map((m): string => m[1] as string);
  for (const specifier of imports) {
    if (specifier.startsWith(".")) {
      const resolved = path.posix.normalize(
        path.posix.join(path.posix.dirname(name), specifier),
      );
      assert(
        names.has(resolved),
        "missing packaged import: " + name + " -> " + specifier,
      );
    } else
      assert(
        specifier.startsWith("node:") ||
          (name.startsWith("examples/") && specifier === "openai"),
        "unexpected runtime dependency: " + name + " -> " + specifier,
      );
  }
}
const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8")) as { packages: Record<string, { dev?: boolean | undefined }> };
for (const [name, entry] of Object.entries(lock.packages))
  if (name)
    assert(entry.dev === true, "unexpected production dependency: " + name);
console.log(
  JSON.stringify({
    verified: true,
    sourceFiles: source.length,
    npmFiles: files.length,
    unpackedBytes: packed.unpackedSize,
    runtimeDependencies: 0,
    privateHistoryIncluded: false,
    liveVerified: false,
  }),
);

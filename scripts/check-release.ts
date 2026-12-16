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
    "untracked file in curated directory: " + String(untracked[0]),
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
const rawPack: unknown = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  }),
);
const packResults: unknown[] = Array.isArray(rawPack) ? rawPack : [];
const firstPack: unknown = packResults[0];
if (typeof firstPack !== "object" || firstPack === null) throw new Error("Invalid npm pack output");
const packRecord = firstPack as Record<string, unknown>;
const rawPackFiles = packRecord.files;
if (!Array.isArray(rawPackFiles)) throw new Error("Invalid npm pack files");
const files: string[] = rawPackFiles.map((item: unknown): string => {
  if (typeof item !== "object" || item === null) throw new Error("Invalid npm pack file entry");
  const entry = item as Record<string, unknown>;
  if (typeof entry.path !== "string") throw new Error("Invalid npm pack file path");
  return entry.path;
});
const unpackedSize = typeof packRecord.unpackedSize === "number" ? packRecord.unpackedSize : 0;
const names = new Set<string>(files);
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
    unpackedBytes: unpackedSize,
    runtimeDependencies: 0,
    privateHistoryIncluded: false,
    liveVerified: false,
  }),
);

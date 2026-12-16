// Curated source manifest. Never walk the raw repository for publication.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { productTests } from "./offline-product-tests.ts";
export const root = path.resolve(import.meta.dirname, "..");
export const releaseWalkDirs = [
  "src/gateway",
  "extensions/mcp",
  "extensions/opencode",
  "test/browser",
  "test/sdk",
  "examples",
];
const fixed = [
  "package.json",
  "package-lock.json",
  "README.md",
  "README.en.md",
  "LICENSE",
  "DISCLAIMER.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md",
  ".gitignore",
  ".env.example",
  ".github/FUNDING.yml",
  ".github/workflows/ci.yml",
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  ".github/ISSUE_TEMPLATE/config.yml",
  "src/gateway-server.ts",
  "src/native-provider.ts",
  "src/tool-protocol.ts",
  "src/prompt-tool-schema.ts",
  "src/openai-contract.ts",
  "src/openai-usage.ts",
  "src/responses-tool-namespaces.ts",
  "src/image-input.ts",
  "src/image-url.ts",
  "src/image-media-validation.ts",
  "src/native-error-recovery.ts",
  "src/native-idle-deadline.ts",
  "src/native-image-attachments.ts",
  "src/native-response-frame.ts",
  "src/native-turn-executor.ts",
  "src/native-turn-types.ts",
  "src/openai-canonical-prompt.ts",
  "src/openai-canonical-types.ts",
  "src/openai-models.ts",
  "src/openai-request-validation.ts",
  "src/openai-response-writers.ts",
  "src/tool-protocol-errors.ts",
  "src/tool-protocol-json.ts",
  "src/tool-protocol-messages.ts",
  "src/tool-protocol-policy.ts",
  "src/tool-protocol-splitter.ts",
  "src/admin-v2/index.html",
  "src/admin-v2/app.ts",
  "src/admin-v2/styles.css",
  "src/admin-v2/logo.png",
  "native-wire/protobuf.ts",
  "native-wire/robin-current.ts",
  "native-wire/robin-video.ts",
  "native-wire/consumer-tool-codec.ts",
  "native-wire/oauth-loopback.ts",
  "native-wire/test/native-provider.test.ts",
  "native-wire/test/tool-protocol.test.ts",
  "native-wire/test/oauth-loopback.test.ts",
  "test/openai-contract.test.ts",
  "test/admin-v2-static.test.ts",
  "docs/API_SUPPORT.md",
  "docs/COMPLETION_CONTRACT.md",
  "docs/TEST_EXECUTION_SAFETY.md",
  "docs/ACCOUNT_LIFECYCLE.md",
  "docs/OPERATIONS.md",
  "docs/LOCKS_AND_LIMITS.md",
  "docs/DEPENDENCIES.md",
  "test/current-contract-runner-offline.ts",
  "test/historical-entry-gate-offline.ts",
  "docs/CURRENT_CONTRACT_TESTS.md",
  "scripts/run-current-contract.ts",
  "scripts/run-offline-product.ts",
  "scripts/run-parallel.ts",
  "scripts/offline-product-tests.ts",
  "scripts/verify-offline-product-runner.ts",
  "scripts/run-historical-tests.ts",
  "scripts/audit-dev-dependencies.ts",
  "scripts/offline-contract-network-guard.ts",
  "scripts/offline-client-fixture.ts",
  "scripts/verify-prompt-byte-limit.ts",
  "test/models-metadata-offline.ts",
  "test/responses-delivery-offline.ts",
  "test/responses-namespaces-offline.ts",
  "test/zero-output-terminal-offline.ts",
  "test/nonmonotonic-commit-boundary-offline.ts",
  "scripts/release-files.ts",
  "scripts/check-release.ts",
  "scripts/export-release.ts",
  "scripts/js-module-scanner.ts",
  "scripts/js-module-tokenizer.ts",
  "scripts/js-module-lexical.ts",
  "scripts/lib/package-builder.ts",
  "scripts/build-mcp-package.ts",
  "scripts/check-mcp-package.ts",
  "scripts/build-opencode-package.ts",
  "scripts/check-opencode-package.ts",
  "scripts/sdk-smoke.ts",
  "scripts/live-acceptance.ts",
  "scripts/caller-tools-acceptance.ts",
  "scripts/caller-workflow-acceptance.ts",
  "scripts/internal-server.ts",
  "scripts/internal-private-files.ts",
  "scripts/internal-service.ts",
];
export function trackedFiles(base: string = root): Set<string> | null {
  if (!fs.lstatSync(path.join(base, ".git"), { throwIfNoEntry: false }))
    return null;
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
    throw Error("git ls-files failed: " + (listed.stderr?.trim() || base));
  return new Set(listed.stdout.split("\0").filter(Boolean));
}
function walk(relative: string, base: string = root, tracked: Set<string> | null = null): string[] {
  const stat = fs.lstatSync(path.join(base, relative));
  if (stat.isSymbolicLink())
    throw Error("Release symlink prohibited: " + relative);
  if (!stat.isDirectory())
    return !tracked || tracked.has(relative) ? [relative] : [];
  return fs
    .readdirSync(path.join(base, relative))
    .filter(
      (n) =>
        ![
          "test-results",
          "playwright-report",
          "__pycache__",
          ".DS_Store",
          ".venv",
        ].includes(n),
    )
    .filter((n) => {
      if (!tracked) return true;
      const child = relative + "/" + n;
      if (tracked.has(child)) return true;
      const prefix = child + "/";
      for (const item of tracked) if (item.startsWith(prefix)) return true;
      return false;
    })
    .sort()
    .flatMap((n) => walk(relative + "/" + n, base, tracked));
}
export function sourceFiles(base: string = root): string[] {
  const tracked = trackedFiles(base);
  const files: string[] = [...fixed];
  for (const dir of releaseWalkDirs) files.push(...walk(dir, base, tracked));
  files.push(
    ...productTests,
    "test/gateway-fixture.ts",
    "test/gateway-pi-main-tools-fixture.ts",
  );
  files.push(
    ...fs
      .readdirSync(path.join(base, "docs/assets"))
      .filter((n) => /^(?:admin-v2-demo-[a-z-]+|mgga|pi-extension|openclaw-extension|extensions-overview)\.(?:png|jpg)$/.test(n))
      .map((n) => "docs/assets/" + n)
      .filter((n) => !tracked || tracked.has(n)),
  );
  const curated = [...new Set(files)].sort();
  if (tracked) {
    for (const name of curated)
      if (!tracked.has(name)) throw Error("Untracked release file: " + name);
  }
  return curated;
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
  while (true) {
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
      (name !== "src/gateway/state.ts" &&
        name !== "src/gateway/oauth-client-defaults.ts" &&
        /\bGOCSPX-[\w-]{10,}/.test(text))
    )
      throw Error("Potential secret/private path: " + name);
  }
}
export interface SourceDigestEntry {
  path: string;
  sha256: string;
}

export function sourceDigest(files: readonly string[]): SourceDigestEntry[] {
  return files.map((name: string): SourceDigestEntry => ({
    path: name,
    sha256: crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(root, name)))
      .digest("hex"),
  }));
}

export function checkPackageScripts(scripts: unknown, files: readonly string[]): void {
  const names = new Set<string>(files);
  const scriptsRecord = scripts as Readonly<Record<string, string>>;
  for (const [script, command] of Object.entries(scriptsRecord)) {
    const references =
      command.match(
        /\b(?:src|test|native-wire|scripts|examples|extensions|bin)\/[A-Za-z0-9_./*{}-]+/g,
      ) || [];
    for (const reference of references) {
      const pattern = new RegExp(
        "^" +
          reference
            .split("*")
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
            .join(".*") +
          "$",
      );
      if (
        !names.has(reference) &&
        ![...names].some((name) => pattern.test(name))
      )
        throw Error(
          "Unshipped npm script target: " + script + " -> " + reference,
        );
    }
  }
}

export interface DockerignoreRule {
  allow: boolean;
  matches: (name: string) => boolean;
}
export type DockerignoreMatcher = (name: string) => boolean;

export function compileDockerignore(dockerignore: string): DockerignoreMatcher {
  const rules = dockerignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  assert.equal(rules.shift(), "**", "Docker context must be default-deny");
  const compiled: DockerignoreRule[] = rules.map((rule: string): DockerignoreRule => {
    if (rule.startsWith("!")) {
      const pattern = rule.slice(1);
      assert(
        /^[A-Za-z0-9_./-]+(?:\*\*)?$/.test(pattern) &&
          (!pattern.includes("*") || pattern.endsWith("/**")),
        "Unsupported Docker allowlist rule",
      );
      return {
        allow: true,
        matches: (name: string): boolean =>
          pattern === name ||
          (pattern.endsWith("/**") && name.startsWith(pattern.slice(0, -2))),
      };
    }
    assert(
      /^\*\*\/[A-Za-z0-9_.*-]+$/.test(rule) && !rule.includes(".."),
      "Unsupported Docker denylist rule",
    );
    const leaf = new RegExp(
      "^" +
        rule
          .slice(3)
          .split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("[^/]*") +
        "$",
    );
    return {
      allow: false,
      matches: (name: string): boolean =>
        name
          .split("/")
          .filter(Boolean)
          .some((part) => leaf.test(part)),
    };
  });
  return (name) => {
    let state = false;
    for (const rule of compiled) if (rule.matches(name)) state = rule.allow;
    return state;
  };
}

// Deliberately validate our literal COPY/default-deny layout, not arbitrary Docker syntax.
// Fail closed if that layout changes; the real container smoke remains mandatory in CI.
export interface DockerRuntimeOptions {
  files?: readonly string[] | undefined;
  dockerfile?: string | undefined;
  dockerignore?: string | undefined;
}

export function checkDockerRuntime({
  files = sourceFiles(),
  dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8"),
  dockerignore = fs.readFileSync(path.join(root, ".dockerignore"), "utf8"),
}: DockerRuntimeOptions = {}): { files: number } {
  const approved = new Set<string>(files), copied = new Map<string, string>();
  const included = compileDockerignore(dockerignore);
  for (const forbidden of [
    "src/gateway/.DS_Store",
    "src/gateway/.env",
    "src/gateway/.env.local",
    "src/gateway/local.private.mjs",
  ])
    assert(!included(forbidden), "Docker context leaks untracked pattern: " + forbidden);
  const checkContext = (name: string): void => {
    assert(included(name), "Docker context excludes: " + name);
    for (let parent = path.posix.dirname(name); parent !== "."; parent = path.posix.dirname(parent))
      assert(included(parent + "/"), "Docker context excludes parent: " + parent);
  };
  for (const line of dockerfile.split(/\r?\n/).map(line => line.trim()).filter(line => /^COPY\s/i.test(line))) {
    const parts = line.split(/\s+/).slice(1), destination = parts.pop();
    while (parts[0]?.startsWith("--")) {
      const flag = parts.shift();
      assert(/^--chmod=(?:a\+rX|[0-7]{3,4})$/.test(flag as string), "Unsupported Docker COPY option: " + flag);
    }
    assert(parts.length && parts.every(name => /^[A-Za-z0-9_./-]+$/.test(name) && !name.startsWith("--") && !name.split("/").includes("..")), "Unsupported Docker COPY source");
    assert(destination && !path.posix.isAbsolute(destination) && !destination.split("/").includes("..") && /^[A-Za-z0-9_./-]+$/.test(destination), "Unsupported Docker COPY destination");
    assert(parts.length === 1 || (destination as string).endsWith("/"), "Docker multi-source COPY must target a directory");
    const destinationPath: string = destination as string;
    for (const source of parts) {
      const directory = source.endsWith("/");
      const matches: string[] = directory ? files.filter(name => name.startsWith(source)) : approved.has(source) ? [source] : [];
      assert(matches.length, "Docker COPY source outside curated release: " + source);
      for (const origin of matches) {
        checkContext(origin);
        const target: string = directory ? path.posix.join(destinationPath, origin.slice(source.length))
          : destinationPath.endsWith("/") ? path.posix.join(destinationPath, path.posix.basename(origin)) : destinationPath;
        assert(!copied.has(target), "Duplicate Docker runtime path: " + target);
        copied.set(target, origin);
      }
    }
  }
  for (const name of ["bin/gemini-gateway", "src/gateway-server.ts", "src/admin-v2/index.html", "src/admin-v2/app.ts", "src/admin-v2/styles.css", "src/admin-v2/logo.png"])
    assert(copied.has(name), "Missing Docker runtime asset: " + name);
  for (const [name, origin] of copied) {
    if (!/\.m?js$/.test(name) && name !== "bin/gemini-gateway") continue;
    const text = fs.readFileSync(path.join(root, origin), "utf8");
    const imports: string[] = [...text.matchAll(/^\s*(?:import|export)\s+(?:[^;'"`]*?\sfrom\s*)?['"]([^'"]+)['"]/gm),
      ...text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map((match): string => match[1] as string);
    for (const specifier of imports) {
      if (specifier.startsWith("."))
        assert(copied.has(path.posix.normalize(path.posix.join(path.posix.dirname(name), specifier))), "Missing Docker import: " + name + " -> " + specifier);
      else assert(specifier.startsWith("node:"), "Unexpected Docker runtime dependency: " + name + " -> " + specifier);
    }
  }
  return { files: copied.size };
}

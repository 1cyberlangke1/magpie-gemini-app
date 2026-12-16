import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  assertContainedRegularFile,
  resolveCanonicalTarget,
} from '../release-files.ts';
import { scanEcmaModule } from '../js-module-scanner.ts';

export const DEFAULT_PROTECTED_SUBDIRS = Object.freeze([
  '.git',
  'src',
  'native-wire',
  'extensions',
  'scripts',
  'test',
  'docs',
  'examples',
  'bin',
  'node_modules',
  '.github',
]);

export const DEFAULT_FORBIDDEN_MODULES = new Set([
  'node:child_process',
  'child_process',
  'node:worker_threads',
  'worker_threads',
  'node:vm',
  'vm',
  'node:module',
  'module',
  'node:inspector',
  'inspector',
]);

export function isSameOrDescendant(candidate: string, ancestor: string): boolean {
  const rel = path.relative(ancestor, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export function isInsideManagedBuildRoot(resolvedOut: string, baseRoot: string, managedDirName: string): boolean {
  const resolvedBase = path.resolve(baseRoot);
  const realBase = fs.existsSync(resolvedBase) ? fs.realpathSync(resolvedBase) : resolvedBase;
  const { canonical } = resolveCanonicalTarget(resolvedOut);
  const managedRoot = path.resolve(realBase, managedDirName);
  const rel = path.relative(managedRoot, canonical);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export interface SafePackageOutDirOptions {
  protectedSubdirs?: readonly string[] | undefined;
  unsafeMessage?: ((resolved: string) => string) | undefined;
  repoMessage?: ((resolved: string) => string) | undefined;
  protectedMessage?: ((resolved: string) => string) | undefined;
}

export function assertSafePackageOutDir(
  outDir: string,
  baseRoot: string,
  {
    protectedSubdirs = DEFAULT_PROTECTED_SUBDIRS,
    unsafeMessage = (resolved: string): string => `Refusing unsafe output directory: ${resolved}`,
    repoMessage = (resolved: string): string => `Refusing repository root or ancestor as output directory: ${resolved}`,
    protectedMessage = (resolved: string): string => `Refusing protected repository path as output directory: ${resolved}`,
  }: SafePackageOutDirOptions = {},
): string {
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new Error('Output directory must be a non-empty path');
  }
  const { resolved, canonical } = resolveCanonicalTarget(outDir);
  const resolvedBase = path.resolve(baseRoot);
  const realBase = fs.existsSync(resolvedBase) ? fs.realpathSync(resolvedBase) : resolvedBase;
  const resolvedHome = path.resolve(os.homedir());
  const realHome = fs.existsSync(resolvedHome) ? fs.realpathSync(resolvedHome) : resolvedHome;
  const resolvedTmp = path.resolve(os.tmpdir());
  const realTmp = fs.existsSync(resolvedTmp) ? fs.realpathSync(resolvedTmp) : resolvedTmp;

  for (const [candidate, base, home, tmp] of [
    [resolved, resolvedBase, resolvedHome, resolvedTmp],
    [canonical, realBase, realHome, realTmp],
  ] as Array<[string, string, string, string]>) {
    const fsRoot = path.parse(candidate).root;
    if (candidate === fsRoot || candidate === home || candidate === tmp) {
      throw new Error(unsafeMessage(resolved));
    }
    if (candidate === base || isSameOrDescendant(base, candidate)) {
      throw new Error(repoMessage(resolved));
    }
    for (const sub of protectedSubdirs) {
      const protectedPath = path.resolve(base, sub);
      if (isSameOrDescendant(candidate, protectedPath)) {
        throw new Error(protectedMessage(resolved));
      }
    }
  }
  return resolved;
}

export interface CleanablePackageOutDirOptions {
  marker: string;
  managedDirName: string;
  unmanagedMessage?: ((out: string, marker: string) => string) | undefined;
}

export function assertCleanablePackageOutDir(
  resolvedOut: string,
  baseRoot: string,
  {
    marker,
    managedDirName,
    unmanagedMessage = (out: string, m: string): string => `Refusing --clean on non-empty directory without ${m}: ${out}`,
  }: CleanablePackageOutDirOptions,
): void {
  const stat = fs.lstatSync(resolvedOut, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Refusing --clean on non-directory output path: ${resolvedOut}`);
  }
  const entries = fs.readdirSync(resolvedOut);
  if (entries.length === 0) return;
  const markerPath = path.join(resolvedOut, marker);
  const markerStat = fs.lstatSync(markerPath, { throwIfNoEntry: false });
  if (markerStat && markerStat.isFile() && !markerStat.isSymbolicLink()) return;
  if (isInsideManagedBuildRoot(resolvedOut, baseRoot, managedDirName)) return;
  throw new Error(unmanagedMessage(resolvedOut, marker));
}

export interface TraceRuntimeClosureOptions {
  baseRoot: string;
  entry: string | readonly string[];
  allowedRuntimeFiles: readonly string[];
  label: string;
  forbiddenModules?: ReadonlySet<string> | undefined;
}

export function traceZeroDepRuntimeClosure({
  baseRoot,
  entry,
  allowedRuntimeFiles,
  label,
  forbiddenModules = DEFAULT_FORBIDDEN_MODULES,
}: TraceRuntimeClosureOptions): string[] {
  const allowed = new Set<string>(allowedRuntimeFiles);
  const visited = new Set<string>();
  const queue: string[] = Array.isArray(entry) ? [...entry] : [entry];

  while (queue.length > 0) {
    const relPosix: string = queue.shift() as string;
    if (visited.has(relPosix)) continue;
    if (!allowed.has(relPosix)) {
      throw new Error(`Unapproved ${label} runtime import: ${relPosix}`);
    }
    assertContainedRegularFile(baseRoot, relPosix, `Unsafe file in ${label} package`);
    const absPath = path.join(baseRoot, ...relPosix.split('/'));
    const source = fs.readFileSync(absPath, 'utf8');
    visited.add(relPosix);

    const { staticSpecifiers, dynamicSpecifiers, hasNonLiteralDynamicImport } = scanEcmaModule(source, relPosix);
    if (hasNonLiteralDynamicImport) {
      throw new Error(`Non-literal dynamic import() is prohibited in ${label} runtime closure: ${relPosix}`);
    }

    for (const spec of [...staticSpecifiers, ...dynamicSpecifiers]) {
      if (forbiddenModules.has(spec)) {
        throw new Error(`Forbidden runtime module "${spec}" imported by ${relPosix}`);
      }
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(relPosix), spec));
        if (target.startsWith('..')) {
          throw new Error(`Relative import escapes repository root: ${relPosix} -> ${spec}`);
        }
        queue.push(target);
        continue;
      }
      throw new Error(`Unexpected bare runtime dependency "${spec}" imported by ${relPosix}`);
    }
  }

  return [...visited].sort();
}

export interface CleanStagedBuildOutputsOptions {
  resolvedOut: string;
  existingOutStat: fs.Stats | undefined;
  packDir: string | undefined;
  resolvedPackDir: string;
  defaultPackDir: string;
  assertSafeOutDir: (outDir: string, baseRoot: string) => string;
  baseRoot: string;
  managedDirName: string;
  packageName: string;
}

export function cleanStagedBuildOutputs({
  resolvedOut,
  existingOutStat,
  packDir,
  resolvedPackDir,
  defaultPackDir,
  assertSafeOutDir,
  baseRoot,
  managedDirName,
  packageName,
}: CleanStagedBuildOutputsOptions): void {
  if (existingOutStat) {
    fs.rmSync(resolvedOut, { recursive: true, force: true });
  }
  let cleanPackDir: string | null = null;
  if (packDir) {
    cleanPackDir = resolvedPackDir;
  } else {
    try {
      cleanPackDir = assertSafeOutDir(defaultPackDir, baseRoot);
    } catch {
      cleanPackDir = null;
    }
  }
  if (!cleanPackDir) return;
  const packStat = fs.lstatSync(cleanPackDir, { throwIfNoEntry: false });
  if (!packStat || !packStat.isDirectory() || packStat.isSymbolicLink()) return;
  const tarballPrefix = `${packageName.replace(/^@/, '').replace(/\//g, '-')}-`;
  const canClean =
    isInsideManagedBuildRoot(cleanPackDir, baseRoot, managedDirName) ||
    fs.readdirSync(cleanPackDir).every(
      (name) =>
        name === path.basename(resolvedOut) ||
        (name.startsWith(tarballPrefix) && name.endsWith('.tgz')),
    );
  if (!canClean) return;
  for (const entry of fs.readdirSync(cleanPackDir)) {
    if (!entry.startsWith(tarballPrefix) || !entry.endsWith('.tgz')) continue;
    const entryPath = path.join(cleanPackDir, entry);
    const st = fs.lstatSync(entryPath);
    if (st.isFile() && !st.isSymbolicLink()) fs.rmSync(entryPath);
  }
}

export interface PackageDocFile {
  source: string;
  target: string;
}

export interface StagePackageFilesOptions {
  baseRoot: string;
  resolvedOut: string;
  markerFile: string;
  markerContent: string;
  runtimeFiles: readonly string[];
  docFiles: readonly PackageDocFile[];
  executableFiles?: readonly string[] | undefined;
  exclusiveCopy?: boolean | undefined;
}

export interface StagePackageFilesResult {
  runtimeBytes: number;
  publishedFiles: string[];
}

export function stagePackageFiles({
  baseRoot,
  resolvedOut,
  markerFile,
  markerContent,
  runtimeFiles,
  docFiles,
  executableFiles = [],
  exclusiveCopy = false,
}: StagePackageFilesOptions): StagePackageFilesResult {
  const execSet = new Set<string>(executableFiles);
  const copyMode = exclusiveCopy ? fs.constants.COPYFILE_EXCL : 0;
  fs.mkdirSync(resolvedOut, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(resolvedOut, markerFile), markerContent, { mode: 0o644 });

  let runtimeBytes = 0;
  for (const relPosix of runtimeFiles) {
    const srcFile = path.join(baseRoot, ...relPosix.split('/'));
    const dstFile = path.join(resolvedOut, ...relPosix.split('/'));
    fs.mkdirSync(path.dirname(dstFile), { recursive: true, mode: 0o755 });
    fs.copyFileSync(srcFile, dstFile, copyMode);
    fs.chmodSync(dstFile, execSet.has(relPosix) ? 0o755 : 0o644);
    runtimeBytes += fs.statSync(dstFile).size;
  }

  for (const doc of docFiles) {
    const srcFile = path.join(baseRoot, ...doc.source.split('/'));
    const dstFile = path.join(resolvedOut, ...doc.target.split('/'));
    fs.copyFileSync(srcFile, dstFile, copyMode);
    fs.chmodSync(dstFile, 0o644);
  }

  const publishedFiles = [...new Set([...docFiles.map((d) => d.target), ...runtimeFiles])].sort();
  return { runtimeBytes, publishedFiles };
}

export interface PackStagedPackageOptions {
  resolvedOut: string;
  resolvedPackDir: string;
  extraArgs?: readonly string[] | undefined;
  env?: NodeJS.ProcessEnv | null | undefined;
  maxBuffer?: number | undefined;
}

export function packStagedPackage({
  resolvedOut,
  resolvedPackDir,
  extraArgs = [],
  env = { PATH: process.env.PATH, HOME: process.env.HOME },
  maxBuffer,
}: PackStagedPackageOptions): string {
  fs.mkdirSync(resolvedPackDir, { recursive: true, mode: 0o755 });
  // Windows 上裸 `npm` 只是 npm.cmd 且 Node 不能无 shell 直接启动 .cmd（ENOENT/EINVAL）；
  // 改走 node 旁的 npm-cli.js，参数与 POSIX 上的 `npm` 完全一致。
  const npmCliPath: string = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const useNodeNpmCli: boolean = fs.existsSync(npmCliPath);
  const rawPackOut = execFileSync(
    useNodeNpmCli ? process.execPath : 'npm',
    [...(useNodeNpmCli ? [npmCliPath] : []), 'pack', ...extraArgs, '--json', '--pack-destination', resolvedPackDir],
    {
      cwd: resolvedOut,
      encoding: 'utf8',
      ...(env ? { env } : {}),
      ...(maxBuffer ? { maxBuffer } : {}),
    },
  );
  const parsed: unknown = JSON.parse(rawPackOut);
  const filename: string | null = Array.isArray(parsed) ? ((parsed[0] as { filename?: string | undefined } | undefined)?.filename ?? null) : null;
  if (!filename) throw new Error('npm pack did not return a tarball filename');
  return path.join(resolvedPackDir, filename);
}

export interface PackageBuilderArgDefaults {
  outDir?: string | undefined;
  packDir?: string | undefined;
  resolveRelative?: boolean | undefined;
}

export interface PackageBuilderArgs {
  clean: boolean;
  pack: boolean;
  outDir: string | undefined;
  packDir: string | undefined;
}

export function parsePackageBuilderArgs(argv: readonly string[], defaults: PackageBuilderArgDefaults = {}): PackageBuilderArgs {
  const args: PackageBuilderArgs = {
    clean: false,
    pack: false,
    outDir: defaults.outDir,
    packDir: defaults.packDir,
  };
  for (let i = 0; i < argv.length; i++) {
    const token: string = argv[i] as string;
    if (token === '--clean') {
      args.clean = true;
    } else if (token === '--pack') {
      args.pack = true;
    } else if (token === '--out') {
      const next = argv[++i];
      if (!next) throw new Error('--out requires a directory path');
      args.outDir = defaults.resolveRelative ? path.resolve(process.cwd(), next) : next;
    } else if (token.startsWith('--out=')) {
      const value = token.slice('--out='.length);
      if (!value) throw new Error('--out requires a directory path');
      args.outDir = defaults.resolveRelative ? path.resolve(process.cwd(), value) : value;
    } else if (token === '--pack-dir') {
      const next = argv[++i];
      if (!next) throw new Error('--pack-dir requires a directory path');
      args.packDir = defaults.resolveRelative ? path.resolve(process.cwd(), next) : next;
    } else if (token.startsWith('--pack-dir=')) {
      const value = token.slice('--pack-dir='.length);
      if (!value) throw new Error('--pack-dir requires a directory path');
      args.packDir = defaults.resolveRelative ? path.resolve(process.cwd(), value) : value;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

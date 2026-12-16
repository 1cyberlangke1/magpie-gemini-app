import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  root,
  checkFiles,
  assertContainedRegularFile,
} from './release-files.ts';
import {
  assertSafePackageOutDir,
  assertCleanablePackageOutDir,
  traceZeroDepRuntimeClosure,
  cleanStagedBuildOutputs,
  stagePackageFiles,
  packStagedPackage,
  parsePackageBuilderArgs,
} from './lib/package-builder.ts';

export const OPENCODE_ENTRY_FILE = 'extensions/opencode/index.ts';
export const OPENCODE_V2_ENTRY_FILE = 'extensions/opencode/v2.ts';
export const OPENCODE_ENTRY_FILES = Object.freeze([OPENCODE_ENTRY_FILE, OPENCODE_V2_ENTRY_FILE]);
export const OPENCODE_BUILD_MARKER = '.opencode-package-build-marker';

export const ALLOWED_OPENCODE_RUNTIME_FILES = Object.freeze([
  'extensions/opencode/index.ts',
  'extensions/opencode/v2.ts',
  'extensions/opencode/models.ts',
  'extensions/opencode/auth.ts',
  'extensions/opencode/options.ts',
  'extensions/opencode/tool-auth.ts',
  'extensions/opencode/tool-hook.ts',
  'extensions/opencode/fetch.ts',
  'extensions/opencode/fetch-request.ts',
  'extensions/opencode/v2-bridge.ts',
  'extensions/opencode/v2-types.ts',
  'extensions/mcp/account-app.ts',
  'extensions/mcp/account-app-html.ts',
  'extensions/mcp/account-app-i18n.ts',
  'extensions/mcp/auth.ts',
  'extensions/mcp/auth-store.ts',
  'extensions/mcp/media-attachments.ts',
  'extensions/mcp/settings.ts',
  'extensions/mcp/settings-file.ts',
  'extensions/mcp/tool-definitions.ts',
  'extensions/mcp/tools.ts',
  'extensions/mcp/tools-quota.ts',
  'native-wire/consumer-tool-codec.ts',
  'native-wire/oauth-loopback.ts',
  'native-wire/protobuf.ts',
  'native-wire/robin-current.ts',
  'native-wire/robin-video.ts',
  'src/best-effort.ts',
  'src/text-guards.ts',
  'src/native-provider.ts',
  'src/openai-contract.ts',
  'src/openai-usage.ts',
  'src/prompt-tool-schema.ts',
  'src/responses-tool-namespaces.ts',
  'src/tool-protocol.ts',
  'src/image-input.ts',
  'src/image-url.ts',
  'src/gateway/oauth-client-defaults.ts',
  'src/gateway/oauth-identity.ts',
  'src/gateway/contribution-media-download.ts',
  'src/gateway/automatic-recovery.ts',
  'src/gateway/image-download.ts',
  'src/gateway/image-upload.ts',
  'src/gateway/mcp-core.ts',
  'src/gateway/mcp-dispatcher.ts',
  'src/gateway/mcp-formatting.ts',
  'src/gateway/mcp-normalize.ts',
  'src/gateway/mcp-tool-definitions.ts',
  'src/gateway/native-conversation-cleanup.ts',
  'src/gateway/native-diagnostic.ts',
  'src/gateway/native-evidence.ts',
  'src/gateway/native-image-download.ts',
  'src/gateway/native-image-errors.ts',
  'src/gateway/native-image-generation.ts',
  'src/gateway/native-image-reference.ts',
  'src/gateway/native-image-request.ts',
  'src/gateway/native-media-diagnostics.ts',
  'src/gateway/native-media-turn.ts',
  'src/gateway/native-music-download.ts',
  'src/gateway/native-music-errors.ts',
  'src/gateway/native-music-generation.ts',
  'src/gateway/native-music-request.ts',
  'src/gateway/native-search-citations.ts',
  'src/gateway/native-search-diagnostic.ts',
  'src/gateway/native-search-metadata.ts',
  'src/gateway/native-video-download.ts',
  'src/gateway/native-video-errors.ts',
  'src/gateway/native-video-generation.ts',
  'src/gateway/native-video-poll.ts',
  'src/gateway/native-video-request.ts',
  'src/gateway/native-response-limits.ts',
  'src/gateway/native-transport.ts',
  'src/gateway/outbound-proxy.ts',
  'src/gateway/output-recovery.ts',
  'src/gateway/quota-failover.ts',
  'src/gateway/quota-transport.ts',
  'src/gateway/quota.ts',
  'src/gateway/soft-error.ts',
  'src/gateway/structured-output.ts',
  'src/gateway/subscription-transport.ts',
  'src/gateway/subscription.ts',
  'src/gateway/terms.ts',
  'src/gateway/native-transport-ping.ts',
  'src/gateway/native-transport-queue.ts',
  'src/gateway/native-transport-wire.ts',
  'src/image-media-validation.ts',
  'src/native-error-recovery.ts',
  'src/native-idle-deadline.ts',
  'src/native-image-attachments.ts',
  'src/native-response-frame.ts',
  'src/native-turn-executor.ts',
  'src/native-turn-types.ts',
  'src/openai-canonical-prompt.ts',
  'src/openai-canonical-types.ts',
  'src/openai-models.ts',
  'src/openai-request-validation.ts',
  'src/openai-response-writers.ts',
  'src/tool-protocol-errors.ts',
  'src/tool-protocol-json.ts',
  'src/tool-protocol-messages.ts',
  'src/tool-protocol-policy.ts',
  'src/tool-protocol-splitter.ts',
]);

export const OPENCODE_DOC_FILES = Object.freeze([
  { source: 'extensions/opencode/README.md', target: 'README.md' },
  { source: 'LICENSE', target: 'LICENSE' },
  { source: 'DISCLAIMER.md', target: 'DISCLAIMER.md' },
]);

const MANAGED_BUILD_DIR = '.opencode-package-build';

export function assertSafeOpenCodeOutDir(outDir: string, baseRoot: string = root): string {
  return assertSafePackageOutDir(outDir, baseRoot);
}

export interface TraceOpenCodeRuntimeClosureOptions {
  baseRoot?: string | undefined;
  entry?: string | readonly string[] | undefined;
  allowedRuntimeFiles?: readonly string[] | undefined;
}

export function traceOpenCodeRuntimeClosure({
  baseRoot = root,
  entry = OPENCODE_ENTRY_FILES,
  allowedRuntimeFiles = ALLOWED_OPENCODE_RUNTIME_FILES,
}: TraceOpenCodeRuntimeClosureOptions = {}): string[] {
  return traceZeroDepRuntimeClosure({
    baseRoot,
    entry,
    allowedRuntimeFiles,
    label: 'OpenCode',
  });
}

export interface BuildOpenCodePackageOptions {
  baseRoot?: string | undefined;
  outDir?: string | undefined;
  packDir?: string | undefined;
  clean?: boolean | undefined;
  pack?: boolean | undefined;
  allowedRuntimeFiles?: readonly string[] | undefined;
}

export interface BuildOpenCodePackageResult {
  built: true;
  outDir: string;
  name: string;
  version: string;
  files: number;
  runtimeFiles: number;
  runtimeBytes: number;
  tarball: string | null;
}

interface OpenCodePackageMeta {
  name?: unknown;
  version?: unknown;
  description?: unknown;
  license?: unknown;
  author?: unknown;
  homepage?: unknown;
  repository?: unknown;
  bugs?: unknown;
  keywords?: unknown;
  engines?: unknown;
}

export function buildOpenCodePackage({
  baseRoot = root,
  outDir = path.join(baseRoot, '.opencode-package-build', 'package'),
  packDir,
  clean = false,
  pack = false,
  allowedRuntimeFiles = ALLOWED_OPENCODE_RUNTIME_FILES,
}: BuildOpenCodePackageOptions = {}): BuildOpenCodePackageResult {
  const resolvedOut = assertSafeOpenCodeOutDir(outDir, baseRoot);
  const defaultPackDir = path.dirname(resolvedOut);
  const resolvedPackDir = packDir
    ? assertSafeOpenCodeOutDir(packDir, baseRoot)
    : pack
      ? assertSafeOpenCodeOutDir(defaultPackDir, baseRoot)
      : defaultPackDir;

  const existingOutStat = fs.lstatSync(resolvedOut, { throwIfNoEntry: false });
  if (existingOutStat && !clean) {
    if (!existingOutStat.isDirectory()) {
      throw new Error(`Output path exists and is not a directory: ${resolvedOut}`);
    }
    if (fs.readdirSync(resolvedOut).length > 0) {
      throw new Error(`Output directory is not empty (pass --clean to rebuild): ${resolvedOut}`);
    }
  }
  if (clean) {
    if (pack && resolvedPackDir === resolvedOut) {
      throw new Error('Pack directory must be separate from package output directory');
    }
    assertCleanablePackageOutDir(resolvedOut, baseRoot, {
      marker: OPENCODE_BUILD_MARKER,
      managedDirName: MANAGED_BUILD_DIR,
    });
  }

  assertContainedRegularFile(baseRoot, 'extensions/opencode/package-meta.json', 'Unsafe file in OpenCode package');
  assertContainedRegularFile(baseRoot, 'package.json', 'Unsafe file in OpenCode package');

  const meta: OpenCodePackageMeta | null = JSON.parse(fs.readFileSync(path.join(baseRoot, 'extensions', 'opencode', 'package-meta.json'), 'utf8')) as OpenCodePackageMeta | null;
  const packageName: unknown = meta?.name;
  const packageVersion: unknown = meta?.version;

  if (!packageName || typeof packageName !== 'string' || !/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(packageName)) {
    throw new Error('extensions/opencode/package-meta.json must specify a valid npm package name');
  }
  if (!packageVersion || typeof packageVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(packageVersion)) {
    throw new Error('extensions/opencode/package-meta.json must specify a valid SemVer package version');
  }

  const runtimeFiles = traceOpenCodeRuntimeClosure({
    baseRoot,
    entry: OPENCODE_ENTRY_FILES,
    allowedRuntimeFiles,
  });

  for (const doc of OPENCODE_DOC_FILES) {
    assertContainedRegularFile(baseRoot, doc.source, 'Unsafe file in OpenCode package');
  }
  checkFiles([...runtimeFiles, ...OPENCODE_DOC_FILES.map((d) => d.source)], baseRoot);

  if (clean) {
    cleanStagedBuildOutputs({
      resolvedOut,
      existingOutStat,
      packDir,
      resolvedPackDir,
      defaultPackDir,
      assertSafeOutDir: assertSafeOpenCodeOutDir,
      baseRoot,
      managedDirName: MANAGED_BUILD_DIR,
      packageName,
    });
  }

  const { runtimeBytes, publishedFiles } = stagePackageFiles({
    baseRoot,
    resolvedOut,
    markerFile: OPENCODE_BUILD_MARKER,
    markerContent: JSON.stringify({ generatedBy: 'scripts/build-opencode-package.ts', package: packageName }) + '\n',
    runtimeFiles,
    docFiles: OPENCODE_DOC_FILES,
  });
  const manifest = {
    name: packageName,
    version: packageVersion,
    description: meta?.description,
    type: 'module',
    main: './extensions/opencode/index.ts',
    exports: {
      '.': './extensions/opencode/index.ts',
      './server': './extensions/opencode/v2.ts',
    },
    license: meta?.license || 'MIT',
    author: meta?.author || 'shawtim',
    homepage: meta?.homepage,
    repository: meta?.repository,
    bugs: meta?.bugs,
    keywords: meta?.keywords,
    engines: meta?.engines || { node: '>=22.0.0' },
    files: publishedFiles,
    dependencies: {},
  };

  fs.writeFileSync(
    path.join(resolvedOut, 'package.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    { flag: 'wx', mode: 0o644 },
  );

  const tarball = pack ? packStagedPackage({ resolvedOut, resolvedPackDir }) : null;

  return {
    built: true,
    outDir: resolvedOut,
    name: manifest.name,
    version: manifest.version,
    files: publishedFiles.length + 1,
    runtimeFiles: runtimeFiles.length,
    runtimeBytes,
    tarball,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parsePackageBuilderArgs(process.argv.slice(2));
  const result = buildOpenCodePackage(opts);
  console.log(JSON.stringify(result));
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildOpenCodePackage,
  traceOpenCodeRuntimeClosure,
  OPENCODE_BUILD_MARKER,
  OPENCODE_DOC_FILES,
} from './build-opencode-package.ts';

export interface VerifyOpenCodePackageResult {
  verified: boolean;
  package: string;
  version: string;
  unpackedFiles: number;
  unpackedBytes: number;
  runtimeSmoke: string;
}

interface StagedOpenCodePackageJson {
  name: string;
  version: string;
  type?: string | undefined;
  dependencies?: Record<string, unknown> | undefined;
  main?: string | undefined;
  exports?: Record<string, string> | undefined;
}

interface OpenCodeConfig {
  provider: Record<string, { npm: string; models: Record<string, unknown> }>;
}

interface OpenCodeOAuthTokenResult {
  type: string;
  refresh: string;
  access: string;
  expires: number;
}

interface OpenCodeV1Hooks {
  config?: ((config: OpenCodeConfig) => Promise<void>) | undefined;
  auth?: {
    provider?: string | undefined;
    loader?: ((getAuth: () => Promise<OpenCodeOAuthTokenResult>) => Promise<{ fetch: unknown }>) | undefined;
    methods?: unknown[] | undefined;
  } | undefined;
  provider?: { id?: string | undefined } | undefined;
  [key: string]: unknown;
}

type OpenCodeV1Plugin = (input: Record<string, unknown>) => Promise<OpenCodeV1Hooks>;

interface OpenCodeV1Module {
  default: OpenCodeV1Plugin;
  GeminiAppOpenCodePlugin: OpenCodeV1Plugin;
}

interface V2MethodRegistration {
  integrationID?: string | undefined;
  method?: { type?: string | undefined } | undefined;
}

interface V2ProviderInfo {
  id: string;
  integrationID: string;
  activation: string;
  package: string;
  settings: { baseURL: string };
  [key: string]: unknown;
}

interface V2ModelInfo {
  id: string;
  providerID: string;
  modelID: string;
  status: string;
  enabled: boolean;
  capabilities: { tools: boolean };
  limit: { context: number; output: number };
  [key: string]: unknown;
}

interface V2ProviderEntry {
  info: V2ProviderInfo;
  models: V2ModelInfo[];
}

interface V2IntegrationApi {
  update: () => void;
  method: { update: (registration: V2MethodRegistration) => void };
}

interface V2ProviderApi {
  add: (entry: V2ProviderEntry) => void;
}

interface V2SetupInput {
  integration: {
    transform: (callback: (api: V2IntegrationApi) => void) => Promise<{ dispose: () => Promise<void> }>;
    connection: {
      active: () => Promise<undefined>;
      resolve: () => Promise<undefined>;
    };
  };
  provider: {
    transform: (callback: (api: V2ProviderApi) => void) => Promise<{ dispose: () => Promise<void> }>;
  };
  model: {
    transform: () => Promise<{ dispose: () => Promise<void> }>;
    reload: () => Promise<void>;
  };
}

interface OpenCodeV2Module {
  default: {
    id: string;
    setup: (input: V2SetupInput) => Promise<() => Promise<void>>;
  };
}

interface ResolvedOpenCodeModules {
  v1: OpenCodeV1Module;
  v2: OpenCodeV2Module;
}

export async function verifyOpenCodePackageStaging({ baseRoot }: { baseRoot?: string | undefined } = {}): Promise<VerifyOpenCodePackageResult> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-gemini-app-check-'));
  try {
    const outDir = path.join(tempRoot, 'package');
    const packDir = path.join(tempRoot, 'pack');
    const built = buildOpenCodePackage({ baseRoot, outDir, packDir, clean: true, pack: true });
    assert.equal(built.built, true);
    assert.ok(built.tarball && fs.existsSync(built.tarball));

    const unpackDir = path.join(tempRoot, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true });
    execFileSync('tar', ['-xzf', built.tarball, '-C', unpackDir], { stdio: 'ignore' });
    const pkgDir = path.join(unpackDir, 'package');

    const pkg: StagedOpenCodePackageJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as StagedOpenCodePackageJson;
    assert.equal(pkg.name, 'opencode-gemini-app');
    assert.equal(pkg.type, 'module');
    assert.deepEqual(pkg.dependencies, {});
    assert.equal(pkg.main, './extensions/opencode/index.ts');
    assert.deepEqual(pkg.exports, {
      '.': './extensions/opencode/index.ts',
      './server': './extensions/opencode/v2.ts',
    });
    assert.equal(fs.existsSync(path.join(pkgDir, OPENCODE_BUILD_MARKER)), false, 'build marker must not leak into tarball');

    const expectedRuntime = traceOpenCodeRuntimeClosure({ baseRoot });
    const expectedFiles = new Set([
      'package.json',
      ...OPENCODE_DOC_FILES.map((d) => d.target),
      ...expectedRuntime,
    ]);
    const actualFiles: string[] = [];
    let unpackedBytes = 0;
    function walk(dir: string): void {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        assert.equal(entry.isSymbolicLink(), false, `Unexpected symlink: ${entry.name}`);
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          actualFiles.push(path.relative(pkgDir, full).split(path.sep).join('/'));
          unpackedBytes += fs.statSync(full).size;
        }
      }
    }
    walk(pkgDir);
    assert.deepEqual(actualFiles.sort(), [...expectedFiles].sort());

    // Verify real Node package-specifier resolution ("opencode-gemini-app" and "opencode-gemini-app/server")
    // from an isolated consumer directory with node_modules/opencode-gemini-app -> unpacked package.
    const consumerDir = path.join(tempRoot, 'consumer');
    const nmPkgDir = path.join(consumerDir, 'node_modules', 'opencode-gemini-app');
    fs.mkdirSync(path.dirname(nmPkgDir), { recursive: true });
    // 用联接代替拷贝：Node 类型剥离拒绝 node_modules 下的 .ts 文件，经真实路径解析后指向解包目录即可正常加载。
    const linkType: 'dir' | 'junction' = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(pkgDir, nmPkgDir, linkType);
    fs.writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
    const resolverProbe = path.join(consumerDir, 'probe.mjs');
    fs.writeFileSync(
      resolverProbe,
      `export const v1 = await import('opencode-gemini-app');\nexport const v2 = await import('opencode-gemini-app/server');\n`,
    );
    const resolvedMods: ResolvedOpenCodeModules = await import(pathToFileURL(resolverProbe).href) as ResolvedOpenCodeModules;

    // Dynamically import unpacked standalone tarball entry via package exports "." and verify V1 plugin hooks.
    const mod = resolvedMods.v1;
    assert.equal(typeof mod.default, 'function');
    assert.equal(mod.default, mod.GeminiAppOpenCodePlugin);

    const hooks = await mod.default({});
    assert.equal(typeof hooks.config, 'function');
    const auth = hooks.auth;
    assert.ok(auth);
    assert.equal(auth.provider, 'gemini-app');
    assert.equal(typeof auth.loader, 'function');
    assert.equal(auth.methods?.length, 2);
    assert.equal(hooks.provider?.id, 'gemini-app');

    const cfg: OpenCodeConfig = {} as OpenCodeConfig;
    const configHook: (config: OpenCodeConfig) => Promise<void> = hooks.config as (config: OpenCodeConfig) => Promise<void>;
    await configHook(cfg);
    const providerCfg = cfg.provider['gemini-app'];
    assert.ok(providerCfg);
    assert.equal(providerCfg.npm, '@ai-sdk/openai-compatible');
    assert.deepEqual(
      Object.keys(providerCfg.models),
      ['gemini-neon', 'gemini-carbon', 'gemini-hydrogen', 'gemini-flash-lite', 'gemini-auto'],
    );

    const authLoader = auth.loader as (getAuth: () => Promise<OpenCodeOAuthTokenResult>) => Promise<{ fetch: unknown }>;
    const loaderRes = await authLoader((): Promise<OpenCodeOAuthTokenResult> => Promise.resolve({
      type: 'oauth',
      refresh: 'synthetic-refresh',
      access: 'synthetic-access',
      expires: Date.now() + 600_000,
    }));
    assert.equal(typeof loaderRes.fetch, 'function');

    // Verify OpenCode V2 server entrypoint via package exports "./server" ("opencode-gemini-app/server").
    const v2Mod = resolvedMods.v2;
    assert.equal(typeof v2Mod.default, 'object');
    assert.equal(v2Mod.default.id, 'opencode-gemini-app');
    assert.equal(typeof v2Mod.default.setup, 'function');

    const v2Providers: V2ProviderEntry[] = [];
    const v2Methods: V2MethodRegistration[] = [];
    const cleanupV2 = await v2Mod.default.setup({
      integration: {
        transform(cb) {
          cb({
            update() {},
            method: {
              update(reg) { v2Methods.push(reg); },
            },
          });
          return Promise.resolve({ dispose: () => Promise.resolve() });
        },
        connection: {
          active: () => Promise.resolve(undefined),
          resolve: () => Promise.resolve(undefined),
        },
      },
      provider: {
        transform(cb) {
          cb({
            add(entry) {
              // Ensure Provider.Info & Model.Info survive OpenCode V2's structuredClone()
              v2Providers.push({
                info: structuredClone(entry.info),
                models: structuredClone(entry.models),
              });
            },
          });
          return Promise.resolve({ dispose: () => Promise.resolve() });
        },
      },
      model: {
        transform: () => Promise.resolve({ dispose: () => Promise.resolve() }),
        reload: () => Promise.resolve(),
      },
    });
    assert.equal(typeof cleanupV2, 'function');
    try {
      assert.equal(v2Methods.length, 1);
      const methodRegistration: V2MethodRegistration = v2Methods[0] as V2MethodRegistration;
      assert.equal(methodRegistration.integrationID, 'gemini-app');
      assert.equal(methodRegistration.method?.type, 'oauth');
      assert.equal(v2Providers.length, 1);
      const providerEntry: V2ProviderEntry = v2Providers[0] as V2ProviderEntry;
      assert.equal(providerEntry.info.id, 'gemini-app');
      assert.equal(providerEntry.info.integrationID, 'gemini-app');
      assert.equal(providerEntry.info.activation, 'auto');
      assert.equal(providerEntry.info.package, '@opencode/ai/providers/openai-compatible');
      assert.match(providerEntry.info.settings.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      assert.deepEqual(
        providerEntry.models.map((m) => m.id),
        ['gemini-neon', 'gemini-carbon', 'gemini-hydrogen', 'gemini-flash-lite', 'gemini-auto'],
      );
      for (const m of providerEntry.models) {
        assert.equal(m.providerID, 'gemini-app');
        assert.equal(m.modelID, m.id);
        assert.equal(m.status, 'active');
        assert.equal(m.enabled, true);
        assert.equal(m.capabilities.tools, true);
        assert.ok(Number.isInteger(m.limit.context) && m.limit.context > 0);
        assert.ok(Number.isInteger(m.limit.output) && m.limit.output > 0);
      }
    } finally {
      await cleanupV2();
    }

    return {
      verified: true,
      package: pkg.name,
      version: pkg.version,
      unpackedFiles: actualFiles.length,
      unpackedBytes,
      runtimeSmoke: 'passed',
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await verifyOpenCodePackageStaging();
  console.log(JSON.stringify(result));
}

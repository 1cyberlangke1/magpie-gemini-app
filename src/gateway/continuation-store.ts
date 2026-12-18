import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import envPaths from 'env-paths';
import { Writer } from 'steno';

export const CONTINUATION_STORE_VERSION = 1;
const DEFAULT_DEBOUNCE_MS = 150;
const STORE_APP_NAME = 'magpie-gemini-app';
const STORE_FILENAME = 'prefix-cache.v1.json';
const activeBeforeExitHooks = new Set<() => void>();
const runBeforeExitHooks = (): void => {
  for (const hook of activeBeforeExitHooks) hook();
};

export interface PersistedContinuationEntry {
  key: string;
  owner: string;
  partition: string;
  accountId: string;
  accountLabel?: string | undefined;
  convId: string;
  contBytes: string;
  createdAt: number;
  lastUsedAt: number;
  turns: number;
}

export interface PersistedContinuationStats {
  hits: number;
  misses: number;
  seeds: number;
  fallbacks: number;
  bypasses: number;
  evictions: number;
  savedWireBytes: number;
}

export interface PersistedContinuationState {
  entries: PersistedContinuationEntry[];
  stats?: PersistedContinuationStats | undefined;
}

interface PersistedContinuationFile {
  version: number;
  entries: PersistedContinuationEntry[];
  stats?: PersistedContinuationStats | undefined;
}

export interface ContinuationStore {
  readonly filePath: string;
  loadSync: () => PersistedContinuationEntry[];
  loadStateSync: () => PersistedContinuationState;
  scheduleSave: (getState: () => PersistedContinuationEntry[] | PersistedContinuationState) => void;
  flush: () => Promise<void>;
  dispose: () => void;
}

export interface CreateContinuationStoreOptions {
  filePath: string;
  debounceMs?: number | undefined;
}

export function isInTestRunner(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  const bunMain = (globalThis as { Bun?: { main?: unknown } }).Bun?.main;
  return (
    process.execArgv.includes('--test') ||
    Boolean(env?.NODE_TEST_CONTEXT) ||
    process.argv[1] === 'test' ||
    (typeof bunMain === 'string' && bunMain.endsWith('.test.ts')) ||
    process.argv.some((arg) => arg.endsWith('.test.ts'))
  );
}

// 输入：环境变量；输出：持久化缓存文件路径或 null（关闭持久化）。
// 行为：显式 GATEWAY_PREFIX_CACHE_PERSIST=0/false 关闭；测试进程未显式指定路径时默认关闭避免污染宿主缓存目录。
export function resolvePrefixCacheStorePath(
  env: NodeJS.ProcessEnv | null | undefined = process.env,
): string | null {
  const persistRaw = typeof env?.GATEWAY_PREFIX_CACHE_PERSIST === 'string'
    ? env.GATEWAY_PREFIX_CACHE_PERSIST.trim().toLowerCase()
    : '';
  if (persistRaw === '0' || persistRaw === 'false') return null;

  const explicitFile = typeof env?.GATEWAY_PREFIX_CACHE_FILE === 'string'
    ? env.GATEWAY_PREFIX_CACHE_FILE.trim()
    : '';
  if (explicitFile) return path.resolve(explicitFile);

  if (isInTestRunner(env) && persistRaw !== '1' && persistRaw !== 'true') {
    return null;
  }

  const paths = envPaths(STORE_APP_NAME, { suffix: '' });
  return path.join(paths.cache, STORE_FILENAME);
}

export interface ResolveContinuationStoreOptions {
  continuationCache?: unknown;
  prefixCacheStore?: ContinuationStore | null | undefined;
  prefixCachePersist?: boolean | string | null | undefined;
  env?: NodeJS.ProcessEnv | null | undefined;
}

export function resolveContinuationStore({
  continuationCache,
  prefixCacheStore,
  prefixCachePersist,
  env,
}: ResolveContinuationStoreOptions = {}): ContinuationStore | null {
  if (continuationCache) return null;
  if (prefixCacheStore !== undefined) return prefixCacheStore;
  if (prefixCachePersist === false || prefixCachePersist === null) return null;
  if (typeof prefixCachePersist === 'string' && prefixCachePersist.trim()) {
    return createContinuationStore({ filePath: prefixCachePersist.trim() });
  }
  const storePath = resolvePrefixCacheStorePath(env);
  return storePath ? createContinuationStore({ filePath: storePath }) : null;
}

function sanitizePersistedCounter(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function parsePersistedStats(value: unknown): PersistedContinuationStats | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  return {
    hits: sanitizePersistedCounter(r.hits),
    misses: sanitizePersistedCounter(r.misses),
    seeds: sanitizePersistedCounter(r.seeds),
    fallbacks: sanitizePersistedCounter(r.fallbacks),
    bypasses: sanitizePersistedCounter(r.bypasses),
    evictions: sanitizePersistedCounter(r.evictions),
    savedWireBytes: sanitizePersistedCounter(r.savedWireBytes),
  };
}

function isValidPersistedEntry(value: unknown): value is PersistedContinuationEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.key === 'string' && r.key.length > 0 &&
    typeof r.owner === 'string' && r.owner.length > 0 &&
    typeof r.partition === 'string' &&
    typeof r.accountId === 'string' && r.accountId.length > 0 &&
    (r.accountLabel === undefined || typeof r.accountLabel === 'string') &&
    typeof r.convId === 'string' && r.convId.length > 0 &&
    typeof r.contBytes === 'string' && r.contBytes.length > 0 &&
    typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) &&
    typeof r.lastUsedAt === 'number' && Number.isFinite(r.lastUsedAt) &&
    typeof r.turns === 'number' && Number.isInteger(r.turns) && r.turns >= 0
  );
}

// 输入：目标文件路径与防抖时长；输出：基于 steno 的跨平台原子持久化存储实例。
// 行为：加载容错（缺失/损坏返回空数组）；写入经 steno 队列合并与临时文件原子 rename，崩溃最多丢最后一次未刷盘更新。
export function createContinuationStore({
  filePath,
  debounceMs = DEFAULT_DEBOUNCE_MS,
}: CreateContinuationStoreOptions): ContinuationStore {
  const writer = new Writer(filePath);
  const delay = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : DEFAULT_DEBOUNCE_MS;
  let dirReady = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingSnapshot: (() => PersistedContinuationEntry[] | PersistedContinuationState) | null = null;
  let inflightWrite: Promise<void> = Promise.resolve();

  function loadStateSync(): PersistedContinuationState {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { entries: [] };
      const doc = parsed as Partial<PersistedContinuationFile>;
      if (doc.version !== CONTINUATION_STORE_VERSION || !Array.isArray(doc.entries)) return { entries: [] };
      const stats = parsePersistedStats(doc.stats);
      return {
        entries: doc.entries.filter(isValidPersistedEntry),
        ...(stats ? { stats } : {}),
      };
    } catch {
      return { entries: [] };
    }
  }

  function loadSync(): PersistedContinuationEntry[] {
    return loadStateSync().entries;
  }

  async function writeNow(state: PersistedContinuationState): Promise<void> {
    const payload: PersistedContinuationFile = {
      version: CONTINUATION_STORE_VERSION,
      entries: state.entries,
      ...(state.stats ? { stats: state.stats } : {}),
    };
    const serialized = JSON.stringify(payload);
    try {
      if (!dirReady) {
        await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        dirReady = true;
      }
      await writer.write(serialized);
    } catch (err) {
      dirReady = false;
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'ENOENT') {
        await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        dirReady = true;
        await writer.write(serialized);
      } else {
        throw err;
      }
    }
    if (process.platform !== 'win32') {
      try {
        await fsp.chmod(filePath, 0o600);
      } catch {
        // Best-effort permission tightening on POSIX filesystems.
      }
    }
  }

  function triggerWrite(): Promise<void> {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const getter = pendingSnapshot;
    pendingSnapshot = null;
    if (!getter) return inflightWrite;
    const raw = getter();
    const state: PersistedContinuationState = Array.isArray(raw) ? { entries: raw } : raw;
    const next = inflightWrite.then(
      () => writeNow(state),
      () => writeNow(state),
    ).catch(() => {
      // Cache persistence is best-effort; never fail an active chat turn on disk errors.
    });
    inflightWrite = next;
    return next;
  }

  function scheduleSave(getState: () => PersistedContinuationEntry[] | PersistedContinuationState): void {
    pendingSnapshot = getState;
    if (delay === 0) {
      void triggerWrite();
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void triggerWrite();
    }, delay);
    timer.unref();
  }

  async function flush(): Promise<void> {
    await triggerWrite();
    await inflightWrite;
  }

  const onBeforeExit = (): void => {
    if (pendingSnapshot) void triggerWrite();
  };
  if (activeBeforeExitHooks.size === 0) {
    process.on('beforeExit', runBeforeExitHooks);
  }
  activeBeforeExitHooks.add(onBeforeExit);

  function dispose(): void {
    activeBeforeExitHooks.delete(onBeforeExit);
    if (activeBeforeExitHooks.size === 0) {
      process.removeListener('beforeExit', runBeforeExitHooks);
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    pendingSnapshot = null;
  }

  return {
    filePath,
    loadSync,
    loadStateSync,
    scheduleSave,
    flush,
    dispose,
  };
}

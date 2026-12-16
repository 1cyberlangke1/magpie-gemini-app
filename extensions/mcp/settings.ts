/** Profile-scoped feature toggle & Worker default model settings for mcp-gemini-app & Antigravity plugin.
 * Single source of truth for feature metadata, defaults, cross-process locked
 * read-modify-write transactions, atomic 0600 persistence, explicit-override
 * storage, and fail-closed corrupt/unsupported-version handling.
 */
import os from 'node:os';
import path from 'node:path';
import { MODEL_SPECS } from '../../src/openai-contract.ts';
import { DEFAULT_MCP_HOME_DIRNAME } from './auth.ts';
import { backupCorruptSettingsFile, isPlainObject, readSettingsFileBounded, withSettingsLock, writeSettingsFileAtomic } from './settings-file.ts';
import type { SettingsReadResult } from './settings-file.ts';
export type { SettingsFileData, SettingsReadResult } from './settings-file.ts';

export const DEFAULT_SETTINGS_FILENAME = 'settings.json';
export const DEFAULT_SETTINGS_PROFILE = 'default';
export const DEFAULT_WORKER_MODEL_AUTO = 'auto';
export const ALLOWED_WORKER_DEFAULT_MODELS = Object.freeze([
  DEFAULT_WORKER_MODEL_AUTO,
  ...Object.keys(MODEL_SPECS),
]);
const ALLOWED_WORKER_DEFAULT_MODEL_SET = new Set(ALLOWED_WORKER_DEFAULT_MODELS);
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

// 输入：功能定义的 id/toolName；输出：设置存储的特征键视图；预期：五项特征与工具一一对应。
export type FeatureId = 'image' | 'music' | 'video' | 'search' | 'youtube';
export type FeatureState = Record<FeatureId, boolean>;
export type FeatureOverrides = Partial<Record<FeatureId, boolean>>;

export interface FeatureDefinition {
  id: FeatureId;
  toolName: string;
  label: string;
  description: string;
  defaultEnabled: boolean;
}

// 输入：设置文件派生状态；输出：store 与 UI 消费视图；预期：backupPath 仅重置损坏文件时出现。
export interface SettingsState {
  profile: string;
  features: FeatureState;
  overrides: FeatureOverrides;
  defaultModel: string;
  corrupt: boolean;
  corruptKind: string | null;
  errorMessage: string | null;
  backupPath?: string | undefined;
}


export const FEATURE_DEFINITIONS: ReadonlyArray<FeatureDefinition> = Object.freeze([
  Object.freeze({
    id: 'image',
    toolName: 'gemini_generate_image',
    label: 'Image Generation (Nano Banana)',
    description: 'Use Gemini App instead of built-in image-generator for creating and editing images.',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'music',
    toolName: 'gemini_generate_music',
    label: 'Music Generation (Lyria)',
    description: 'Use Gemini App native Lyria 3.5 to generate full MP3/MP4 music tracks with album cover art.',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'video',
    toolName: 'gemini_generate_video',
    label: 'Video Generation (Veo)',
    description: 'Use Gemini App native Veo to generate 16:9 / 9:16 MP4 videos with audio (non-temporary chat for polling, with best-effort cleanup).',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'search',
    toolName: 'gemini_search',
    label: 'Google Search',
    description: 'Use Gemini App instead of built-in web search for live search queries with citations.',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'youtube',
    toolName: 'gemini_youtube',
    label: 'YouTube Summary',
    description: 'Opt-in: summarize public YouTube videos via Gemini App (non-temporary chat with best-effort cleanup; untrusted video content can carry prompt-injection risks when Workspace extensions are connected).',
    defaultEnabled: false,
  }),
]);

export const FEATURE_BY_ID = Object.freeze(
  Object.fromEntries(FEATURE_DEFINITIONS.map((f) => [f.id, f])),
) as Record<FeatureId, FeatureDefinition>;
export const FEATURE_BY_TOOL = Object.freeze(
  Object.fromEntries(FEATURE_DEFINITIONS.map((f) => [f.toolName, f])),
) as Record<string, FeatureDefinition>;

// 输入：任意值；输出：规范化 profile 名；预期：空值回落默认、非法值抛 INVALID_SETTINGS_PROFILE。
export function normalizeSettingsProfile(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SETTINGS_PROFILE;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('Invalid settings profile name.'), { code: 'INVALID_SETTINGS_PROFILE' });
  }
  const trimmed = raw.trim().toLowerCase();
  if (!PROFILE_NAME_RE.test(trimmed)) {
    throw Object.assign(
      new Error('Invalid settings profile name; expected 1-32 alphanumeric, hyphen, or underscore characters.'),
      { code: 'INVALID_SETTINGS_PROFILE' },
    );
  }
  return trimmed;
}

// 输入：任意值；输出：允许的默认模型；预期：空值回落 auto、非法值抛 INVALID_MODEL。
export function normalizeWorkerDefaultModel(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WORKER_MODEL_AUTO;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('`model` must be a string.'), { code: 'INVALID_MODEL' });
  }
  const trimmed = raw.trim();
  if (!ALLOWED_WORKER_DEFAULT_MODEL_SET.has(trimmed)) {
    throw Object.assign(
      new Error(`Unsupported default model "${trimmed}". Allowed: ${ALLOWED_WORKER_DEFAULT_MODELS.join(', ')}`),
      { code: 'INVALID_MODEL' },
    );
  }
  return trimmed;
}

// 输入：环境与显式路径；输出：settings.json 绝对路径；预期：显式路径优先，其次环境变量。
export function resolveSettingsFilePath({
  env = process.env,
  homedir = os.homedir,
  explicitPath,
}: {
  env?: NodeJS.ProcessEnv | null | undefined;
  homedir?: (() => string) | undefined;
  explicitPath?: string | null | undefined;
} = {}): string {
  const raw = explicitPath ?? env?.GEMINI_MCP_SETTINGS_PATH;
  if (typeof raw === 'string' && raw.trim()) {
    return path.resolve(raw.trim());
  }
  return path.join(homedir(), DEFAULT_MCP_HOME_DIRNAME, DEFAULT_SETTINGS_FILENAME);
}

// 输入：YouTube 默认开关；输出：完整特征默认状态；预期：其余特征取定义默认值。
export function defaultFeatures({ youtubeDefault = false }: { youtubeDefault?: boolean | undefined } = {}): FeatureState {
  const out = {} as FeatureState;
  for (const def of FEATURE_DEFINITIONS) {
    out[def.id] = def.id === 'youtube' ? youtubeDefault : def.defaultEnabled;
  }
  return out;
}

// 输入：无；输出：全关特征状态；预期：损坏文件时 fail-closed。
function allFeaturesOff(): FeatureState {
  const out = {} as FeatureState;
  for (const def of FEATURE_DEFINITIONS) out[def.id] = false;
  return out;
}


// 输入：文件读取结果、profile 与 YouTube 默认；输出：SettingsState；预期：损坏时全关并给出错误信息。
function deriveStateFromFileResult(res: SettingsReadResult, normalizedProfile: string, youtubeDefault: boolean): SettingsState {
  const defaults = defaultFeatures({ youtubeDefault });
  if (res.kind === 'missing') {
    return {
      profile: normalizedProfile,
      features: defaults,
      overrides: {},
      defaultModel: DEFAULT_WORKER_MODEL_AUTO,
      corrupt: false,
      corruptKind: null,
      errorMessage: null,
    };
  }
  if (res.kind !== 'ok') {
    const errorMessage = res.kind === 'unsupported_version'
      ? `Settings file uses unsupported version (${String(res.version)}); optional features are paused. Upgrade mcp-gemini-app or inspect settings.json.`
      : res.kind === 'corrupt_json'
        ? 'Settings file is unreadable or corrupt; optional features are paused until you reset settings.'
        : `Settings file could not be read (${res.error || res.kind}); optional features are paused.`;
    return {
      profile: normalizedProfile,
      features: allFeaturesOff(),
      overrides: {},
      defaultModel: DEFAULT_WORKER_MODEL_AUTO,
      corrupt: true,
      corruptKind: res.kind,
      errorMessage,
    };
  }
  const profileEntry = res.data.profiles[normalizedProfile];
  if (profileEntry === undefined) {
    return {
      profile: normalizedProfile,
      features: defaults,
      overrides: {},
      defaultModel: DEFAULT_WORKER_MODEL_AUTO,
      corrupt: false,
      corruptKind: null,
      errorMessage: null,
    };
  }
  if (!isPlainObject(profileEntry) || !isPlainObject(profileEntry.features)) {
    return {
      profile: normalizedProfile,
      features: allFeaturesOff(),
      overrides: {},
      defaultModel: DEFAULT_WORKER_MODEL_AUTO,
      corrupt: true,
      corruptKind: 'corrupt_profile',
      errorMessage: 'Settings profile entry is invalid; optional features are paused until you reset settings.',
    };
  }
  let defaultModel = DEFAULT_WORKER_MODEL_AUTO;
  const rawDefaultModel = profileEntry.defaultModel;
  if (Object.hasOwn(profileEntry, 'defaultModel') && rawDefaultModel !== undefined) {
    if (typeof rawDefaultModel !== 'string' || !ALLOWED_WORKER_DEFAULT_MODEL_SET.has(rawDefaultModel)) {
      return {
        profile: normalizedProfile,
        features: allFeaturesOff(),
        overrides: {},
        defaultModel: DEFAULT_WORKER_MODEL_AUTO,
        corrupt: true,
        corruptKind: 'corrupt_profile',
        errorMessage: 'Invalid defaultModel in settings; optional features are paused until you reset settings.',
      };
    }
    defaultModel = rawDefaultModel;
  }
  const merged: FeatureState = { ...defaults };
  const overrides: FeatureOverrides = {};
  for (const def of FEATURE_DEFINITIONS) {
    if (Object.hasOwn(profileEntry.features, def.id)) {
      const flag: unknown = profileEntry.features[def.id];
      if (typeof flag !== 'boolean') {
        return {
          profile: normalizedProfile,
          features: allFeaturesOff(),
          overrides: {},
          defaultModel: DEFAULT_WORKER_MODEL_AUTO,
          corrupt: true,
          corruptKind: 'corrupt_profile',
          errorMessage: `Invalid feature flag "${def.id}" in settings; optional features are paused until you reset settings.`,
        };
      }
      overrides[def.id] = flag;
      merged[def.id] = flag;
    }
  }
  return {
    profile: normalizedProfile,
    features: merged,
    overrides,
    defaultModel,
    corrupt: false,
    corruptKind: null,
    errorMessage: null,
  };
}

// 输入：显式覆盖与默认模型；输出：profile 记录；预期：auto 模型不落盘。
function buildProfileRecord(overrides: FeatureOverrides, defaultModel: string): { features: FeatureOverrides; defaultModel?: string } {
  return {
    features: { ...overrides },
    ...(defaultModel && defaultModel !== DEFAULT_WORKER_MODEL_AUTO ? { defaultModel } : {}),
  };
}

// 输入：两份特征状态；输出：是否等价；预期：按定义逐项布尔比较。
function featuresEqual(a: Partial<Record<FeatureId, boolean>> | null | undefined, b: Partial<Record<FeatureId, boolean>> | null | undefined): boolean {
  for (const def of FEATURE_DEFINITIONS) {
    if (Boolean(a?.[def.id]) !== Boolean(b?.[def.id])) return false;
  }
  return true;
}

// 输入：store 依赖；输出：设置存储接口；预期：persist=false 时仅内存状态。
export interface McpFeatureSettingsStoreDeps {
  settingsPath?: string | null | undefined;
  profile?: unknown;
  youtubeDefault?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  homedir?: (() => string) | undefined;
  persist?: boolean | undefined;
  onChange?: ((state: SettingsState) => void) | undefined;
}

export interface McpFeatureSettingsStore {
  profile: string;
  filePath: string | null;
  readState: () => SettingsState;
  isToolEnabled: (toolName: string, stateSnapshot?: SettingsState | null) => boolean;
  setFeature: (featureId: unknown, enabled: unknown) => SettingsState;
  setDefaultModel: (modelId: unknown) => SettingsState;
  resetFeatures: () => SettingsState;
  snapshotForUi: () => {
    profile: string;
    corrupt: boolean;
    errorMessage: string | null;
    defaultModel: string;
    items: Array<{ id: FeatureId; toolName: string; label: string; description: string; enabled: boolean }>;
  };
}

export function createMcpFeatureSettingsStore({
  settingsPath,
  profile = DEFAULT_SETTINGS_PROFILE,
  youtubeDefault = false,
  env = process.env,
  homedir = os.homedir,
  persist = true,
  onChange,
}: McpFeatureSettingsStoreDeps = {}): McpFeatureSettingsStore {
  const normalizedProfile = normalizeSettingsProfile(profile);
  const filePath: string | null = persist ? resolveSettingsFilePath({ env, homedir, explicitPath: settingsPath }) : null;
  let memoryOverrides: FeatureOverrides = {};
  let memoryDefaultModel = DEFAULT_WORKER_MODEL_AUTO;

  function readMemoryState(): SettingsState {
    const defaults = defaultFeatures({ youtubeDefault });
    return {
      profile: normalizedProfile,
      features: { ...defaults, ...memoryOverrides },
      overrides: { ...memoryOverrides },
      defaultModel: memoryDefaultModel,
      corrupt: false,
      corruptKind: null,
      errorMessage: null,
    };
  }

  function readState(): SettingsState {
    if (!persist) return readMemoryState();
    const res = readSettingsFileBounded(filePath as string);
    return deriveStateFromFileResult(res, normalizedProfile, youtubeDefault);
  }

  function isToolEnabled(toolName: string, stateSnapshot?: SettingsState | null): boolean {
    const def = FEATURE_BY_TOOL[toolName];
    if (!def) return true;
    const state = stateSnapshot ?? readState();
    return state.features[def.id];
  }

  function assertWritableState(prev: SettingsState): void {
    if (!prev.corrupt) return;
    const code = prev.corruptKind === 'unsupported_version' ? 'SETTINGS_UNSUPPORTED_VERSION' : 'SETTINGS_CORRUPT';
    throw Object.assign(
      new Error(
        prev.corruptKind === 'unsupported_version'
          ? 'Settings file uses an unsupported version; refusing to overwrite.'
          : 'Settings file is corrupt; reset settings before changing individual toggles.',
      ),
      { code },
    );
  }

  function setFeature(featureId: unknown, enabled: unknown): SettingsState {
    if (typeof featureId !== 'string') {
      throw Object.assign(new Error('Unknown feature: non-string'), { code: 'INVALID_FEATURE' });
    }
    if (!Object.hasOwn(FEATURE_BY_ID, featureId)) {
      throw Object.assign(new Error(`Unknown feature: ${featureId}`), { code: 'INVALID_FEATURE' });
    }
    if (typeof enabled !== 'boolean') {
      throw Object.assign(new Error('`enabled` must be a boolean.'), { code: 'INVALID_ARGUMENTS' });
    }
    if (!persist) {
      const prev = readMemoryState();
      memoryOverrides = { ...memoryOverrides, [featureId]: enabled };
      const next = readMemoryState();
      if (!featuresEqual(prev.features, next.features)) onChange?.(next);
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath as string, () => {
      const currentFile = readSettingsFileBounded(filePath as string);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);
      assertWritableState(prev);
      const existingProfiles = currentFile.kind === 'ok' && isPlainObject(currentFile.data.profiles)
        ? { ...currentFile.data.profiles }
        : {};
      // Persist only explicit overrides so transient CLI/env defaults (e.g. --enable-youtube)
      // are never accidentally crystallized into settings.json when toggling another switch.
      const nextOverrides = { ...prev.overrides, [featureId]: enabled };
      existingProfiles[normalizedProfile] = buildProfileRecord(nextOverrides, prev.defaultModel);
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath as string, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      return { prevState: prev, nextState: next };
    });
    if (!featuresEqual(prevState.features, nextState.features)) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function setDefaultModel(modelId: unknown): SettingsState {
    const normalizedModel = normalizeWorkerDefaultModel(modelId);
    if (!persist) {
      const prev = readMemoryState();
      memoryDefaultModel = normalizedModel;
      const next = readMemoryState();
      if (prev.defaultModel !== next.defaultModel) onChange?.(next);
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath as string, () => {
      const currentFile = readSettingsFileBounded(filePath as string);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);
      assertWritableState(prev);
      const existingProfiles = currentFile.kind === 'ok' && isPlainObject(currentFile.data.profiles)
        ? { ...currentFile.data.profiles }
        : {};
      existingProfiles[normalizedProfile] = buildProfileRecord(prev.overrides, normalizedModel);
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath as string, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      return { prevState: prev, nextState: next };
    });
    if (prevState.defaultModel !== nextState.defaultModel) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function resetFeatures(): SettingsState {
    if (!persist) {
      const prev = readMemoryState();
      memoryOverrides = {};
      memoryDefaultModel = DEFAULT_WORKER_MODEL_AUTO;
      const next = readMemoryState();
      if (!featuresEqual(prev.features, next.features) || prev.defaultModel !== next.defaultModel) {
        onChange?.(next);
      }
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath as string, () => {
      const currentFile = readSettingsFileBounded(filePath as string);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);

      // Fail closed on unsupported versions, non-regular files (symlinks/FIFOs), oversized files, or I/O errors.
      if (currentFile.kind === 'unsupported_version') {
        throw Object.assign(
          new Error(`Refusing to reset settings file with unsupported version (${String(currentFile.version)}).`),
          { code: 'SETTINGS_UNSUPPORTED_VERSION' },
        );
      }
      if (currentFile.kind === 'non_regular' || currentFile.kind === 'too_large' || currentFile.kind === 'io_error') {
        throw Object.assign(
          new Error(`Refusing to overwrite settings file (${currentFile.error || currentFile.kind}).`),
          { code: 'SETTINGS_WRITE_FAILED' },
        );
      }

      let backupPath: string | null = null;
      let existingProfiles: Record<string, unknown> = {};
      if (currentFile.kind === 'ok' && isPlainObject(currentFile.data.profiles)) {
        existingProfiles = { ...currentFile.data.profiles };
      } else if (currentFile.kind === 'corrupt_json') {
        // Preserve a 0600 backup before replacing an unreadable global settings file.
        backupPath = backupCorruptSettingsFile(filePath as string, currentFile.rawText);
      }

      // Clearing this profile's explicit overrides restores built-in/CLI defaults while preserving all sibling profiles.
      existingProfiles[normalizedProfile] = buildProfileRecord({}, DEFAULT_WORKER_MODEL_AUTO);
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath as string, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      if (backupPath) next.backupPath = backupPath;
      return { prevState: prev, nextState: next };
    });
    if (!featuresEqual(prevState.features, nextState.features) || prevState.defaultModel !== nextState.defaultModel || prevState.corrupt) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function snapshotForUi() {
    const state = readState();
    return {
      profile: state.profile,
      corrupt: state.corrupt,
      errorMessage: state.errorMessage,
      defaultModel: state.defaultModel,
      items: FEATURE_DEFINITIONS.map((def) => ({
        id: def.id,
        toolName: def.toolName,
        label: def.label,
        description: def.description,
        enabled: state.features[def.id],
      })),
    };
  }

  return {
    profile: normalizedProfile,
    filePath,
    readState,
    isToolEnabled,
    setFeature,
    setDefaultModel,
    resetFeatures,
    snapshotForUi,
  };
}

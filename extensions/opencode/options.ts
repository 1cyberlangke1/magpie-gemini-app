import { MODEL_SPECS } from '../../src/openai-contract.ts';
import { PROVIDER_ID } from './models.ts';

// 输入：Magpie 提供的 provider 选项读取函数；输出：布尔选项值或环境回落。
// 预期：仅声明给 Magpie 的选项通过 option() 实时读取，旧环境变量仍可作为默认值。
export type PluginOptionValue = (provider: string, key: string) => boolean;

// 输入：Magpie 传入的插件第二参数（plugins.json 的 options）；输出：校验后的配置视图。
export interface MagpiePackageOptions {
  defaultModel: string;
}

export const AUTH_OPTION_ACCEPT_TERMS = 'accept_terms';
export const AUTH_OPTION_IMAGE_TOOLS = 'image_tools';
export const AUTH_OPTION_MUSIC_TOOLS = 'music_tools';
export const AUTH_OPTION_VIDEO_TOOLS = 'video_tools';
export const AUTH_OPTION_SEARCH_TOOLS = 'search_tools';
export const AUTH_OPTION_NATIVE_YOUTUBE = 'native_youtube';
export const DEFAULT_PACKAGE_DEFAULT_MODEL = 'auto';
export const ALLOWED_DEFAULT_MODELS = Object.freeze([
  DEFAULT_PACKAGE_DEFAULT_MODEL,
  ...Object.keys(MODEL_SPECS),
]);

const KNOWN_PACKAGE_OPTIONS = new Set(['defaultModel']);

export interface AuthOptionDefinition {
  key: string;
  label: string;
  description: string;
  default?: boolean | undefined;
  confirm?: string | undefined;
  labels: Record<string, string>;
  descriptions?: Record<string, string> | undefined;
  confirms?: Record<string, string> | undefined;
  placement: 'top';
}

// 输入：provider、key 与回落值；输出：当前布尔值。
// 行为：没有 Magpie 宿主读取器或未提供该 key 的值时，使用调用侧默认语义。
export function readPluginOption(
  optionValue: PluginOptionValue | undefined,
  key: string,
  fallback: boolean,
  provider = PROVIDER_ID,
): boolean {
  return optionValue ? optionValue(provider, key) : fallback;
}

// 输入：Magpie 传入的插件第二参数；输出：白名单校验后的配置。
// 行为：仅接受对象与已知键，defaultModel 只允许 auto 或 MODEL_SPECS 中的模型。
export function parseMagpiePackageOptions(raw: unknown): MagpiePackageOptions {
  if (raw === undefined) return { defaultModel: DEFAULT_PACKAGE_DEFAULT_MODEL };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid plugin options: expected an object.');
  }
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_PACKAGE_OPTIONS.has(key)) {
      throw new Error(`Unknown plugin option: ${key}`);
    }
    record[key] = value;
  }
  let defaultModel = DEFAULT_PACKAGE_DEFAULT_MODEL;
  if (Object.hasOwn(record, 'defaultModel') && record.defaultModel !== undefined) {
    if (typeof record.defaultModel !== 'string') {
      throw new Error('Invalid plugin option defaultModel: must be a string.');
    }
    const trimmed = record.defaultModel.trim();
    if (!ALLOWED_DEFAULT_MODELS.includes(trimmed)) {
      throw new Error(`Unsupported defaultModel "${trimmed}". Allowed: ${ALLOWED_DEFAULT_MODELS.join(', ')}`);
    }
    defaultModel = trimmed;
  }
  return { defaultModel };
}

function defineToolSwitch({
  key,
  toolName,
  label,
  description,
  labels,
  descriptions,
}: {
  key: string;
  toolName: string;
  label: string;
  description: string;
  labels: Record<string, string>;
  descriptions: Record<string, string>;
}): AuthOptionDefinition {
  return {
    key,
    label: `${label} (${toolName})`,
    description: `When on, ${toolName} can be called. ${description}`,
    default: true,
    labels,
    descriptions,
    placement: 'top',
  };
}

// 输入：accept_terms 的默认值（来自旧环境变量语义）；输出：Magpie auth.options 声明。
// 行为：只有默认 true 才写入 default，符合 Magpie 宿主对布尔开关的约束。
export function buildOpenCodeAuthOptions({
  acceptTermsDefault,
}: {
  acceptTermsDefault: boolean;
}): readonly AuthOptionDefinition[] {
  return [
    {
      key: AUTH_OPTION_ACCEPT_TERMS,
      label: 'Accept native Gemini Terms of Service after sign-in',
      description:
        'When on, the plugin submits acceptance of native Gemini Terms of Service after OAuth sign-in. Turning it off only signs in without accepting terms.',
      ...(acceptTermsDefault ? { default: true } : {}),
      confirm:
        'Turning this on lets the plugin accept native Gemini Terms of Service on your behalf after each sign-in.',
      labels: {
        zh: '登录后自动接受 Gemini 原生服务条款',
        'zh-TW': '登入後自動接受 Gemini 原生服務條款',
        ja: 'サインイン後に Gemini ネイティブ利用規約へ同意する',
        de: 'Nach der Anmeldung die nativen Gemini-Nutzungsbedingungen akzeptieren',
      },
      confirms: {
        zh: '开启后，插件会在每次登录完成时代表你接受 Gemini 原生服务条款。',
        'zh-TW': '開啟後，外掛會在每次登入完成時代表你接受 Gemini 原生服務條款。',
        ja: 'オンにすると、サインイン完了時に Gemini ネイティブ利用規約へ同意します。',
        de: 'Wenn aktiviert, akzeptiert das Plugin nach jeder Anmeldung die nativen Gemini-Nutzungsbedingungen.',
      },
      placement: 'top',
    },
    defineToolSwitch({
      key: AUTH_OPTION_IMAGE_TOOLS,
      toolName: 'gemini_generate_image',
      label: 'Enable image generation tool',
      description: 'Turning it off keeps the tool listed but rejects calls with FEATURE_DISABLED.',
      labels: {
        zh: '启用图片生成工具',
        'zh-TW': '啟用圖片生成工具',
        ja: '画像生成ツールを有効にする',
        de: 'Bildgenerierungstool aktivieren',
      },
      descriptions: {
        zh: '开启时允许调用 gemini_generate_image；关闭后工具仍显示但调用会返回 FEATURE_DISABLED。',
        'zh-TW': '開啟時允許呼叫 gemini_generate_image；關閉後工具仍顯示但呼叫會回傳 FEATURE_DISABLED。',
        ja: 'オンのとき gemini_generate_image を呼び出せます。オフでも一覧には残りますが、呼び出すと FEATURE_DISABLED になります。',
        de: 'Wenn aktiviert, kann gemini_generate_image aufgerufen werden. Ausgeschaltet bleibt das Tool gelistet, Aufrufe werden aber mit FEATURE_DISABLED abgelehnt.',
      },
    }),
    defineToolSwitch({
      key: AUTH_OPTION_MUSIC_TOOLS,
      toolName: 'gemini_generate_music',
      label: 'Enable music generation tool',
      description: 'Turning it off keeps the tool listed but rejects calls with FEATURE_DISABLED.',
      labels: {
        zh: '启用音乐生成工具',
        'zh-TW': '啟用音樂生成工具',
        ja: '音楽生成ツールを有効にする',
        de: 'Musikgenerierungstool aktivieren',
      },
      descriptions: {
        zh: '开启时允许调用 gemini_generate_music；关闭后工具仍显示但调用会返回 FEATURE_DISABLED。',
        'zh-TW': '開啟時允許呼叫 gemini_generate_music；關閉後工具仍顯示但呼叫會回傳 FEATURE_DISABLED。',
        ja: 'オンのとき gemini_generate_music を呼び出せます。オフでも一覧には残りますが、呼び出すと FEATURE_DISABLED になります。',
        de: 'Wenn aktiviert, kann gemini_generate_music aufgerufen werden. Ausgeschaltet bleibt das Tool gelistet, Aufrufe werden aber mit FEATURE_DISABLED abgelehnt.',
      },
    }),
    defineToolSwitch({
      key: AUTH_OPTION_VIDEO_TOOLS,
      toolName: 'gemini_generate_video',
      label: 'Enable video generation tool',
      description: 'Turning it off keeps the tool listed but rejects calls with FEATURE_DISABLED.',
      labels: {
        zh: '启用视频生成工具',
        'zh-TW': '啟用影片生成工具',
        ja: '動画生成ツールを有効にする',
        de: 'Videogenerierungstool aktivieren',
      },
      descriptions: {
        zh: '开启时允许调用 gemini_generate_video；关闭后工具仍显示但调用会返回 FEATURE_DISABLED。',
        'zh-TW': '開啟時允許呼叫 gemini_generate_video；關閉後工具仍顯示但呼叫會回傳 FEATURE_DISABLED。',
        ja: 'オンのとき gemini_generate_video を呼び出せます。オフでも一覧には残りますが、呼び出すと FEATURE_DISABLED になります。',
        de: 'Wenn aktiviert, kann gemini_generate_video aufgerufen werden. Ausgeschaltet bleibt das Tool gelistet, Aufrufe werden aber mit FEATURE_DISABLED abgelehnt.',
      },
    }),
    defineToolSwitch({
      key: AUTH_OPTION_SEARCH_TOOLS,
      toolName: 'gemini_search',
      label: 'Enable web search tool',
      description: 'Turning it off keeps the tool listed but rejects calls with FEATURE_DISABLED.',
      labels: {
        zh: '启用搜索工具',
        'zh-TW': '啟用搜尋工具',
        ja: '検索ツールを有効にする',
        de: 'Websuchtool aktivieren',
      },
      descriptions: {
        zh: '开启时允许调用 gemini_search；关闭后工具仍显示但调用会返回 FEATURE_DISABLED。',
        'zh-TW': '開啟時允許呼叫 gemini_search；關閉後工具仍顯示但呼叫會回傳 FEATURE_DISABLED。',
        ja: 'オンのとき gemini_search を呼び出せます。オフでも一覧には残りますが、呼び出すと FEATURE_DISABLED になります。',
        de: 'Wenn aktiviert, kann gemini_search aufgerufen werden. Ausgeschaltet bleibt das Tool gelistet, Aufrufe werden aber mit FEATURE_DISABLED abgelehnt.',
      },
    }),
    {
      key: AUTH_OPTION_NATIVE_YOUTUBE,
      label: 'Enable YouTube Summary tool (gemini_youtube)',
      description:
        'When on, the gemini_youtube tool is included and can summarize public YouTube videos through Gemini native youtube_tool. Off by default because each turn temporarily enables global native tools and may expose connected Workspace extensions to prompt injection.',
      confirm:
        'Turning this on lets gemini_youtube run non-temporary Gemini turns with native tools enabled; only enable it for trusted clients and without sensitive Workspace extensions.',
      labels: {
        zh: '启用 YouTube 摘要工具（gemini_youtube）',
        'zh-TW': '啟用 YouTube 摘要工具（gemini_youtube）',
        ja: 'YouTube 要約ツールを有効にする（gemini_youtube）',
        de: 'YouTube-Zusammenfassungstool aktivieren (gemini_youtube)',
      },
      confirms: {
        zh: '开启后，gemini_youtube 会使用非临时对话并启用原生工具；请仅在可信客户端且未连接敏感 Workspace 扩展时使用。',
        'zh-TW': '開啟後，gemini_youtube 會使用非暫存對話並啟用原生工具；請僅在可信用戶端且未連接敏感 Workspace 擴充功能時使用。',
        ja: 'オンにすると、gemini_youtube は非一時的な会話でネイティブツールを有効にします。信頼できるクライアントで、機密性の高い Workspace 拡張機能が接続されていない場合のみ有効にしてください。',
        de: 'Wenn aktiviert, führt gemini_youtube nicht-temporäre Gemini-Unterhaltungen mit nativen Tools aus; nur für vertrauenswürdige Clients und ohne sensible Workspace-Erweiterungen aktivieren.',
      },
      placement: 'top',
    },
  ];
}

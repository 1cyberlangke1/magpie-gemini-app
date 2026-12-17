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
export const AUTH_OPTION_PREFIX_CACHE = 'prefix_cache';
export const DEFAULT_PACKAGE_DEFAULT_MODEL = 'auto';
export const ALLOWED_DEFAULT_MODELS = Object.freeze([
  DEFAULT_PACKAGE_DEFAULT_MODEL,
  ...Object.keys(MODEL_SPECS),
]);

const KNOWN_PACKAGE_OPTIONS = new Set(['defaultModel']);

// 输入：环境变量；输出：prefix cache 默认开关；预期：仅显式 0/false 关闭，插件默认开启。
export function resolvePrefixCacheEnabled(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  const raw = typeof env?.GATEWAY_PREFIX_CACHE === 'string' ? env.GATEWAY_PREFIX_CACHE.trim().toLowerCase() : '';
  return raw !== '0' && raw !== 'false';
}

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
      descriptions: {
        zh: '开启后，插件会在 OAuth 登录完成后提交对 Gemini 原生服务条款的接受；关闭后仅登录，不接受条款。',
        'zh-TW': '開啟後，外掛會在 OAuth 登入完成後提交對 Gemini 原生服務條款的接受；關閉後僅登入，不接受條款。',
        ja: 'オンにすると、OAuth サインイン後に Gemini ネイティブ利用規約への同意を送信します。オフにするとサインインのみを行い、規約には同意しません。',
        de: 'Wenn aktiviert, übermittelt das Plugin nach der OAuth-Anmeldung die Zustimmung zu den nativen Gemini-Nutzungsbedingungen. Ausgeschaltet wird nur angemeldet, ohne zuzustimmen.',
      },
      confirms: {
        zh: '开启后，插件会在每次登录完成时代表你接受 Gemini 原生服务条款。',
        'zh-TW': '開啟後，外掛會在每次登入完成時代表你接受 Gemini 原生服務條款。',
        ja: 'オンにすると、サインイン完了時に Gemini ネイティブ利用規約へ同意します。',
        de: 'Wenn aktiviert, akzeptiert das Plugin nach jeder Anmeldung die nativen Gemini-Nutzungsbedingungen.',
      },
      placement: 'top',
    },
    {
      key: AUTH_OPTION_PREFIX_CACHE,
      label: 'Enable prefix cache continuation',
      description:
        'When on, exact-matching multi-turn prefixes reuse ephemeral temporaryChat continuation handles and send only the delta. Off bypasses the cache.',
      default: true,
      labels: {
        zh: '启用 prefix cache 续接缓存',
        'zh-TW': '啟用 prefix cache 續接快取',
        ja: 'prefix cache 継続キャッシュを有効にする',
        de: 'Prefix-Cache-Fortsetzung aktivieren',
      },
      descriptions: {
        zh: '开启后，完全匹配的多轮对话前缀会复用临时对话 continuation 句柄，只发送新增 delta 以节省额度；关闭后跳过缓存。',
        'zh-TW': '開啟後，完全符合的多輪對話前綴會重用暫存對話 continuation 控制碼，只傳送新增 delta 以節省額度；關閉後略過快取。',
        ja: 'オンにすると、完全一致する複数ターンのプレフィックスで一時的な continuation ハンドルを再利用し、追加の delta のみを送信してクォータを節約します。オフにするとキャッシュをバイパスします。',
        de: 'Wenn aktiviert, verwenden exakt passende Mehrfach-Prefixe temporäre continuation-Handles wieder und senden nur das Delta, um Kontingent zu sparen. Ausgeschaltet wird der Cache umgangen.',
      },
      placement: 'top',
    },
  ];
}

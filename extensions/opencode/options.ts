import { PROVIDER_ID } from './models.ts';

// 输入：Magpie 提供的 provider 选项读取函数；输出：布尔选项值或环境回落。
// 预期：仅声明给 Magpie 的选项通过 option() 实时读取，旧环境变量仍可作为默认值。
export type PluginOptionValue = (provider: string, key: string) => boolean;

export const AUTH_OPTION_ACCEPT_TERMS = 'accept_terms';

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
  ];
}

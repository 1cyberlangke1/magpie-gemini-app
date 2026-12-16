import { PROVIDER_ID } from './models.ts';

// 输入：Magpie 提供的 provider 选项读取函数；输出：布尔选项值或环境回落。
// 预期：仅声明给 Magpie 的选项通过 option() 实时读取，旧环境变量仍可作为默认值。
export type PluginOptionValue = (provider: string, key: string) => boolean;

export const AUTH_OPTION_ACCEPT_TERMS = 'accept_terms';
export const AUTH_OPTION_NATIVE_YOUTUBE = 'native_youtube';

export interface AuthOptionDefinition {
  key: string;
  label: string;
  description: string;
  default?: boolean | undefined;
  confirm: string;
  labels: Record<string, string>;
  confirms: Record<string, string>;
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
      confirms: {
        zh: '开启后，插件会在每次登录完成时代表你接受 Gemini 原生服务条款。',
        'zh-TW': '開啟後，外掛會在每次登入完成時代表你接受 Gemini 原生服務條款。',
        ja: 'オンにすると、サインイン完了時に Gemini ネイティブ利用規約へ同意します。',
        de: 'Wenn aktiviert, akzeptiert das Plugin nach jeder Anmeldung die nativen Gemini-Nutzungsbedingungen.',
      },
      placement: 'top',
    },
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

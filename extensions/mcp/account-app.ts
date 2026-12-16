export const ACCOUNT_APP_URI = 'ui://gemini-app/account.html';
export const ACCOUNT_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export const ACCOUNT_APP_RESOURCE = Object.freeze({
  uri: ACCOUNT_APP_URI,
  name: 'Gemini App Account & Quota',
  description: 'Interactive OAuth sign-in, subscription tier, and live quota panel for mcp-gemini-app.',
  mimeType: ACCOUNT_APP_MIME_TYPE,
  _meta: {
    ui: {
      prefersBorder: false,
    },
  },
});

export { ACCOUNT_APP_I18N, ACCOUNT_APP_LOCALES, resolveAccountAppLocale } from './account-app-i18n.ts';
export type { AccountAppLocale } from './account-app-i18n.ts';
import { ACCOUNT_APP_HTML } from './account-app-html.ts';

// 输入：无；输出：account-app HTML 文档；预期：与模板模块导出的文档一致。
export function renderAccountAppHtml(): string {
  return ACCOUNT_APP_HTML;
}

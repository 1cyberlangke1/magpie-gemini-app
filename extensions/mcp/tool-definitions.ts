import { buildMcpToolDefinitions as buildMcpToolDefinitionsImpl } from '../../src/gateway/mcp-core.ts';
import { ACCOUNT_APP_URI } from './account-app.ts';
import { ALLOWED_WORKER_DEFAULT_MODELS, FEATURE_DEFINITIONS } from './settings.ts';
import { ALLOWED_DIRECT_MODELS } from './tools-quota.ts';

// 输入：工具定义；输出：MCP 资源/列表视图；预期：_meta 可缺失。
export interface McpToolDefinition {
  name: string;
  description?: string | undefined;
  inputSchema?: unknown;
  _meta?: unknown;
  [key: string]: unknown;
}

// 输入：上游实现；输出：本地类型视图；预期：运行时函数不变，仅收紧签名并隔离 src 类型演进。
const buildMcpToolDefinitions = buildMcpToolDefinitionsImpl as (options: {
  allowLocalImagePaths: boolean;
  allowOutputPath: boolean;
  includeYoutube: boolean;
  models: readonly string[];
}) => McpToolDefinition[];

const ACCOUNT_UI_META = Object.freeze({
  ui: { resourceUri: ACCOUNT_APP_URI },
});
const ACCOUNT_ENTRYPOINT_META = Object.freeze({
  ui: { resourceUri: ACCOUNT_APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Gemini App' },
      { type: 'global', title: 'Gemini App' },
    ],
  },
});

// 输入：是否包含 youtube 工具；输出：冻结的工具定义列表；预期：quota 工具带账号 UI 元数据。
export function buildStandaloneToolDefinitions({ includeYoutube = false }: { includeYoutube?: boolean | undefined } = {}): ReadonlyArray<McpToolDefinition> {
  const base = buildMcpToolDefinitions({
    allowLocalImagePaths: true,
    allowOutputPath: true,
    includeYoutube,
    models: ALLOWED_DIRECT_MODELS,
  }).map((tool) =>
    tool.name === 'gemini_quota'
      ? Object.freeze({ ...tool, _meta: ACCOUNT_UI_META })
      : tool,
  );
  return Object.freeze([
    ...base,
    Object.freeze({
      name: 'gemini_account',
      description: 'Open the Gemini App account/quota panel, check status/quota, or start/cancel OAuth sign-in.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'refresh_quota', 'login', 'cancel_login'],
            description: '"status" (default), "login", "refresh_quota", or "cancel_login".',
          },
          flow_id: {
            type: 'string',
            description: 'Pending sign-in flow ID from action="login".',
          },
          refresh_quota: {
            type: 'boolean',
            description: 'Fetch live quota windows with status.',
          },
        },
      },
      _meta: ACCOUNT_ENTRYPOINT_META,
    }),
    Object.freeze({
      name: 'gemini_account_ui_action',
      description: 'App-UI-only account/settings actions.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['poll', 'refresh_quota', 'login', 'complete_callback', 'cancel_login', 'logout', 'accept_terms', 'set_feature', 'set_default_model', 'reset_features'],
          },
          accept_terms: { type: 'boolean' },
          confirmed: { type: 'boolean' },
          expected_account_epoch: { type: 'integer', minimum: 0 },
          expected_server_instance_id: { type: 'string' },
          flow_id: { type: 'string' },
          callback_url: { type: 'string' },
          feature: {
            type: 'string',
            enum: FEATURE_DEFINITIONS.map((f) => f.id),
          },
          enabled: { type: 'boolean' },
          model: {
            type: 'string',
            enum: ALLOWED_WORKER_DEFAULT_MODELS,
          },
        },
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    }),
  ]);
}

export const MCP_TOOL_DEFINITIONS = buildStandaloneToolDefinitions({
  includeYoutube: false,
});

// 输入：环境变量原始值；输出：是否启用原生 YouTube；预期：仅 "1" 为真、其余非法值抛错。
export function parseMcpNativeYoutubeEnv(raw: unknown): boolean {
  if (raw === undefined || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw Object.assign(
    new Error('Invalid GEMINI_MCP_NATIVE_YOUTUBE value; expected "0" or "1".'),
    { code: 'INVALID_NATIVE_YOUTUBE' },
  );
}


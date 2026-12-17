import { createMcpToolHandlers, type McpToolHandlersDeps, type McpToolResult } from '../mcp/tools.ts';
import type { McpToolDefinition } from '../mcp/tool-definitions.ts';
import { createMagpieToolAuth, type MagpieToolAuthClient } from './tool-auth.ts';
import {
  AUTH_OPTION_IMAGE_TOOLS,
  AUTH_OPTION_MUSIC_TOOLS,
  AUTH_OPTION_NATIVE_YOUTUBE,
  AUTH_OPTION_SEARCH_TOOLS,
  AUTH_OPTION_VIDEO_TOOLS,
  readPluginOption,
  type PluginOptionValue,
} from './options.ts';

// 输入：Magpie 工具调用上下文；输出：本地视图；预期：仅透传取消信号与调用代理。
export interface MagpieToolContext {
  agent?: string | undefined;
  abort?: AbortSignal | undefined;
  [key: string]: unknown;
}

// 输入：Magpie 插件工具定义；输出：单个工具对象；预期：args 为 JSON Schema，execute 返回 MCP 内容或抛错。
export interface MagpieToolDefinition {
  description: string;
  args: unknown;
  execute: (args: unknown, ctx?: MagpieToolContext) => Promise<unknown>;
}

// 输入：工具处理器集合；输出：Magpie 工具 hook 所需的最小依赖视图。
export interface MagpieToolHandlerSource {
  getTools: () => ReadonlyArray<McpToolDefinition>;
  callTool: (
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal | undefined },
  ) => Promise<McpToolResult>;
}

export type MagpieToolHandlerDeps = Omit<McpToolHandlersDeps, 'authManager'>;

export const MAGPIE_RETAINED_TOOL_NAMES = Object.freeze([
  'ask_gemini',
  'gemini_search',
  'gemini_generate_image',
  'gemini_generate_music',
  'gemini_generate_video',
  'gemini_youtube',
]);

const RETAINED_TOOL_SET = new Set<string>(MAGPIE_RETAINED_TOOL_NAMES);

// 输入：Magpie 宿主传入的任意参数；输出：纯对象参数；预期：非对象按空参数处理。
function normalizeToolArgs(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) record[key] = item;
  return record;
}

// 输入：处理器 `callTool` 的错误结果；输出：可读错误文本；预期：保留全部文本内容并用换行连接。
function errorResultMessage(name: string, result: McpToolResult): string {
  const text = result.content
    .map((item) => (item.type === 'text' && typeof item.text === 'string' ? item.text : ''))
    .filter((item) => item.length > 0)
    .join('\n');
  return text || `${name} failed`;
}

// 输入：MCP 工具处理器；输出：Magpie `tool` hook 对象。
// 行为：仅暴露保留工具；成功返回 MCP content，isError 转为抛错以便 Magpie 标记失败。
export function buildMagpieToolHook(
  handlers: MagpieToolHandlerSource,
): Record<string, MagpieToolDefinition> {
  const hook: Record<string, MagpieToolDefinition> = {};
  for (const tool of handlers.getTools()) {
    if (!RETAINED_TOOL_SET.has(tool.name)) continue;
    const schema =
      tool.inputSchema && typeof tool.inputSchema === 'object'
        ? tool.inputSchema
        : { type: 'object', properties: {} };
    hook[tool.name] = {
      description: typeof tool.description === 'string' && tool.description ? tool.description : tool.name,
      args: schema,
      execute: async (rawArgs: unknown, ctx: MagpieToolContext = {}) => {
        const result = await handlers.callTool(tool.name, normalizeToolArgs(rawArgs), {
          signal: ctx.abort,
        });
        if (result.isError) throw new Error(errorResultMessage(tool.name, result));
        return result;
      },
    };
  }
  return hook;
}

// 输入：Magpie client 与可注入工具依赖；输出：可挂到 provider 插件上的 tool hook。
export function createMagpiePluginToolHook({
  client,
  deps = {},
  optionValue,
  defaultModel,
}: {
  client?: MagpieToolAuthClient | null | undefined;
  deps?: MagpieToolHandlerDeps | undefined;
  optionValue?: PluginOptionValue | undefined;
  defaultModel?: string | undefined;
} = {}): Record<string, MagpieToolDefinition> {
  const authManager = createMagpieToolAuth(client);
  const handlers = createMcpToolHandlers({
    ...deps,
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    authManager,
    enableYoutube: true,
  });
  const hook = buildMagpieToolHook(handlers);
  const gates = [
    { toolName: 'gemini_generate_image', optionKey: AUTH_OPTION_IMAGE_TOOLS, fallback: true },
    { toolName: 'gemini_generate_music', optionKey: AUTH_OPTION_MUSIC_TOOLS, fallback: true },
    { toolName: 'gemini_generate_video', optionKey: AUTH_OPTION_VIDEO_TOOLS, fallback: true },
    { toolName: 'gemini_search', optionKey: AUTH_OPTION_SEARCH_TOOLS, fallback: true },
    { toolName: 'gemini_youtube', optionKey: AUTH_OPTION_NATIVE_YOUTUBE, fallback: false },
  ] as const;
  for (const gate of gates) {
    const original = hook[gate.toolName];
    if (!original) continue;
    hook[gate.toolName] = {
      ...original,
      execute: async (args: unknown, ctx: MagpieToolContext = {}) => {
        if (!readPluginOption(optionValue, gate.optionKey, gate.fallback)) {
          throw new Error(
            `[FEATURE_DISABLED] ${gate.toolName} is disabled; turn on the ${gate.optionKey} provider option.`,
          );
        }
        return original.execute(args, ctx);
      },
    };
  }
  return hook;
}

import type { McpToolHandlersDeps, McpToolResult } from '../mcp/tools.ts';
import { buildMagpieToolDefinitions, type McpToolDefinition } from '../mcp/tool-definitions.ts';
import { createMagpieToolAuth, type MagpieToolAuthClient } from './tool-auth.ts';
import { MAGPIE_TOOL_NAMES, type MagpieToolName } from './options.ts';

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

export const MAGPIE_RETAINED_TOOL_NAMES = MAGPIE_TOOL_NAMES;

const RETAINED_TOOL_SET: ReadonlySet<string> = new Set(MAGPIE_TOOL_NAMES);

// 输入：任意工具名；输出：是否为插件保留工具；预期：用于安全收窄工具名类型。
function isRetainedToolName(value: string): value is MagpieToolName {
  return RETAINED_TOOL_SET.has(value);
}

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

// 输入：MCP 工具处理器与工具开关表；输出：Magpie `tool` hook 对象。
// 行为：仅暴露保留且开启的工具；成功返回 MCP content，isError 转为抛错以便 Magpie 标记失败。
export function buildMagpieToolHook(
  handlers: MagpieToolHandlerSource,
  enabledTools?: Readonly<Partial<Record<MagpieToolName, boolean>>>,
): Record<string, MagpieToolDefinition> {
  const hook: Record<string, MagpieToolDefinition> = {};
  for (const tool of handlers.getTools()) {
    if (!isRetainedToolName(tool.name)) continue;
    if (enabledTools?.[tool.name] === false) continue;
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
// 行为：按设置页保存的工具开关过滤工具，未配置的工具默认开启；全部关闭时不实例化处理器，否则在首次 execute 时懒加载。
export function createMagpiePluginToolHook({
  client,
  deps = {},
  defaultModel,
  tools,
}: {
  client?: MagpieToolAuthClient | null | undefined;
  deps?: MagpieToolHandlerDeps | undefined;
  defaultModel?: string | undefined;
  tools?: Readonly<Partial<Record<MagpieToolName, boolean>>> | undefined;
} = {}): Record<string, MagpieToolDefinition> {
  const hasEnabledTool = MAGPIE_TOOL_NAMES.some((name) => tools?.[name] !== false);
  if (!hasEnabledTool) return {};

  let handlersPromise: Promise<MagpieToolHandlerSource> | null = null;
  const getHandlers = (): Promise<MagpieToolHandlerSource> => {
    if (!handlersPromise) {
      handlersPromise = import('../mcp/tools.ts')
        .then(({ createMcpToolHandlers }) => {
          const authManager = createMagpieToolAuth(client);
          return createMcpToolHandlers({
            ...deps,
            ...(defaultModel !== undefined ? { defaultModel } : {}),
            authManager,
            enableYoutube: true,
          });
        })
        .catch((err: unknown) => {
          handlersPromise = null;
          throw err;
        });
    }
    return handlersPromise;
  };

  const lazyHandlers: MagpieToolHandlerSource = {
    getTools: () => buildMagpieToolDefinitions({ includeYoutube: true }),
    callTool: async (name, args, options) => {
      const handlers = await getHandlers();
      return await handlers.callTool(name, args, options);
    },
  };
  return buildMagpieToolHook(lazyHandlers, tools);
}

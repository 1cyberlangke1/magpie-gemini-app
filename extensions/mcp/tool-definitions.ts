import { buildMcpToolDefinitions as buildMcpToolDefinitionsImpl } from '../../src/gateway/mcp-core.ts';
import { MODEL_SPECS } from '../../src/openai-contract.ts';

// 输入：工具定义；输出：MCP 列表视图；预期：_meta 可缺失。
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

// 输入：MODEL_SPECS；输出：允许直接选择的模型列表；预期：与原生直接模式一致。
export const ALLOWED_DIRECT_MODELS = Object.freeze(Object.keys(MODEL_SPECS));

// 输入：是否包含 youtube 工具；输出：冻结的纯插件工具定义列表；预期：仅保留 Magpie 插件暴露工具。
export function buildMagpieToolDefinitions({ includeYoutube = false }: { includeYoutube?: boolean | undefined } = {}): ReadonlyArray<McpToolDefinition> {
  return Object.freeze(
    buildMcpToolDefinitions({
      allowLocalImagePaths: true,
      allowOutputPath: true,
      includeYoutube,
      models: ALLOWED_DIRECT_MODELS,
    }),
  );
}

export const MCP_TOOL_DEFINITIONS = buildMagpieToolDefinitions({
  includeYoutube: false,
});


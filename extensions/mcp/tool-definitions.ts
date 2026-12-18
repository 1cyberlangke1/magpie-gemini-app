import { buildMcpToolDefinitions, type McpToolDefinition } from '../../src/gateway/mcp-core.ts';
import { MODEL_SPECS } from '../../src/openai-contract.ts';

export type { McpToolDefinition };

// 输入：MODEL_SPECS；输出：允许直接选择的模型列表；预期：与原生直接模式一致。
export const ALLOWED_DIRECT_MODELS = Object.freeze(Object.keys(MODEL_SPECS));

// 输入：是否包含 youtube 工具；输出：冻结的纯插件工具定义列表；预期：仅保留 Magpie 插件暴露工具。
export function buildMagpieToolDefinitions({ includeYoutube = false }: { includeYoutube?: boolean | undefined } = {}): ReadonlyArray<McpToolDefinition> {
  return Object.freeze(
    buildMcpToolDefinitions({
      includeYoutube,
      models: ALLOWED_DIRECT_MODELS,
    }),
  );
}

export const MCP_TOOL_DEFINITIONS = buildMagpieToolDefinitions({
  includeYoutube: false,
});


import { EventEmitter } from 'node:events';

export {
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  DEFAULT_MCP_PROTOCOL_VERSION,
  MAX_MCP_TOOL_IMAGES,
  MCP_THINKING_LEVEL_MAP,
  buildMcpToolDefinitions,
} from './mcp-tool-definitions.ts';
export type { McpToolDefinition, McpToolDefinitionsOptions } from './mcp-tool-definitions.ts';
export {
  normalizeMcpThinkingLevel,
  normalizeAskGeminiArgs,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
  loadInlineOnlyImageParts,
  loadInlineOnlyDocumentParts,
} from './mcp-normalize.ts';
export type {
  McpMessage,
  McpAttachmentPart,
  AskGeminiArgsResult,
  GeminiSearchArgsResult,
  GeminiYoutubeArgsResult,
  InlineImagePart,
  InlineDocumentPart,
} from './mcp-normalize.ts';
export { formatMcpCitationsMarkdown, formatGatewayPoolQuotaSummary } from './mcp-formatting.ts';
export type { GatewayOverviewData, QuotaSummaryAccount } from './mcp-formatting.ts';
export { jsonRpcResult, jsonRpcError, createMcpDispatcher } from './mcp-dispatcher.ts';
export type {
  McpRequestId,
  JsonRpcResultMessage,
  JsonRpcErrorMessage,
  McpToolHandlerContext,
  McpToolHandlers,
  McpDispatcher,
} from './mcp-dispatcher.ts';

export interface CaptureResponse extends EventEmitter {
  statusCode: number;
  headersSent: boolean;
  writableEnded: boolean;
  destroyed: boolean;
  writableNeedDrain: boolean;
  incomplete?: boolean | undefined;
  setHeader(name: string, value: unknown): void;
  getHeader(name: string): unknown;
  writeHead(statusCode: number, headers?: Record<string, unknown>): CaptureResponse;
  write(chunk: Buffer | string): boolean;
  end(chunk?: Buffer | string): CaptureResponse;
  destroy(): CaptureResponse;
  bodyText(): string;
}

/** In-memory HTTP response sink so Gateway POST /mcp can invoke execute() directly with zero loopback hops. */
export function createCaptureResponse(): CaptureResponse {
  const res = new EventEmitter() as CaptureResponse;
  const headers = new Map<string, unknown>();
  const chunks: Buffer[] = [];
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writableNeedDrain = false;
  res.setHeader = (k, v) => { headers.set(String(k).toLowerCase(), v); };
  res.getHeader = (k) => headers.get(String(k).toLowerCase());
  res.writeHead = (code, hdrs = {}) => {
    res.statusCode = code;
    res.headersSent = true;
    for (const [k, v] of Object.entries(hdrs)) headers.set(String(k).toLowerCase(), v);
    return res;
  };
  res.write = (chunk) => {
    if (res.destroyed || res.writableEnded) return false;
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk);
    res.headersSent = true;
    res.writableEnded = true;
    res.emit('finish');
    return res;
  };
  res.destroy = () => {
    res.destroyed = true;
    res.emit('close');
    return res;
  };
  res.bodyText = () => Buffer.concat(chunks).toString('utf8');
  return res;
}

/** Sanitized pool-level quota summary for Gateway POST /mcp (never exposes emails, labels, tokens, or account IDs). */

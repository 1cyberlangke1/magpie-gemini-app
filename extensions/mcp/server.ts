import fs from 'node:fs';
import {
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  DEFAULT_MCP_PROTOCOL_VERSION,
  createMcpDispatcher,
  jsonRpcError,
} from '../../src/gateway/mcp-core.ts';
import type { McpToolDefinition } from './tool-definitions.ts';
import { bestEffort } from '../../src/best-effort.ts';

export const SUPPORTED_PROTOCOL_VERSIONS = SUPPORTED_MCP_PROTOCOL_VERSIONS;
export const DEFAULT_PROTOCOL_VERSION = DEFAULT_MCP_PROTOCOL_VERSION;
export const MAX_RPC_LINE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 8;

// 输入：工具处理器集合；输出：server 消费视图；预期：callTool 必填，其余按需。
export interface McpServerToolHandlers {
  callTool: (
    name: string,
    args: Record<string, unknown>,
    context: { signal?: AbortSignal | undefined; clientSupportsMcpApps?: boolean | undefined },
  ) => Promise<unknown>;
  getTools?: (() => unknown) | undefined;
  tools?: readonly McpToolDefinition[] | undefined;
  resources?: readonly unknown[] | undefined;
  readResource?: ((uri: string) => unknown) | undefined;
  onToolsChanged?: ((listener: () => void) => (() => void) | undefined) | undefined;
  dispose?: (() => void) | undefined;
  [key: string]: unknown;
}

export interface McpServerOptions {
  toolHandlers: McpServerToolHandlers;
  name?: string | undefined;
  version?: string | undefined;
  maxConcurrent?: number | undefined;
}

// 输入：包元数据文件；输出：服务器版本字符串；预期：读取失败回落固定版本。
function readMcpVersion(): string {
  for (const rel of ['./package-meta.json', '../../package.json']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
        name?: unknown;
        version?: unknown;
      } | null;
      if (parsed?.name === 'mcp-gemini-app' && typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try fallback manifest path.
    }
  }
  return '0.1.21';
}

export const MCP_SERVER_VERSION = readMcpVersion();

// 输入：server 选项；输出：MCP server 句柄；预期：stdio 传输按行处理 JSON-RPC 并限制并发工具调用。
export function createMcpServer({
  toolHandlers,
  name = 'mcp-gemini-app',
  version = MCP_SERVER_VERSION,
  maxConcurrent = DEFAULT_MAX_CONCURRENT_REQUESTS,
}: McpServerOptions = {} as McpServerOptions) {
  const { handleMessage, cancelAll } = createMcpDispatcher({
    toolHandlers: toolHandlers as NonNullable<
      NonNullable<Parameters<typeof createMcpDispatcher>[0]>['toolHandlers']
    >,
    name,
    version,
  });

  function startStdio({
    input = process.stdin,
    output = process.stdout,
    maxLineBytes = MAX_RPC_LINE_BYTES,
  }: {
    input?: NodeJS.ReadableStream | undefined;
    output?: NodeJS.WritableStream | undefined;
    maxLineBytes?: number | undefined;
  } = {}) {
    let chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let droppingOversizedLine = false;
    let closed = false;
    let activeToolCalls = 0;
    let pendingTasks = 0;
    let endWaiters: Array<() => void> = [];
    let unsubscribeToolsChanged: (() => void) | null | undefined = null;

    const writeResponse = (payload: unknown): void => {
      if (!payload || closed) return;
      try {
        output.write(JSON.stringify(payload) + '\n');
      } catch {
        // Ignore broken pipe on client exit.
      }
    };

    if (typeof toolHandlers.onToolsChanged === 'function') {
      unsubscribeToolsChanged = toolHandlers.onToolsChanged(() => {
        writeResponse({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      });
    }

    const maybeResolveDone = (): void => {
      if (closed && pendingTasks === 0 && endWaiters.length) {
        const list = endWaiters;
        endWaiters = [];
        for (const resolve of list) resolve();
      }
    };

    const dispatchLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch {
        writeResponse(jsonRpcError(null, -32700, 'Parse error'));
        return;
      }
      const parsedRecord = parsed as Record<string, unknown> | null;
      const isToolCall = Boolean(parsedRecord && typeof parsedRecord === 'object' && parsedRecord.method === 'tools/call');
      if (isToolCall && activeToolCalls >= maxConcurrent) {
        if (Object.hasOwn(parsedRecord as Record<string, unknown>, 'id')) {
          writeResponse(
            jsonRpcError(
              parsedRecord?.id as string | number | null,
              -32001,
              `Too many concurrent tool calls (max ${String(maxConcurrent)})`,
            ),
          );
        }
        return;
      }
      if (isToolCall) activeToolCalls++;
      pendingTasks++;
      Promise.resolve()
        .then(() => handleMessage(parsed))
        .then((res: unknown) => {
          if (res) writeResponse(res);
        })
        .catch(() => {
          const id =
            parsedRecord && typeof parsedRecord === 'object' && Object.hasOwn(parsedRecord, 'id')
              ? (parsedRecord.id as string | number | null)
              : null;
          if (id !== null) writeResponse(jsonRpcError(id, -32603, 'Internal error'));
        })
        .finally(() => {
          if (isToolCall) activeToolCalls--;
          pendingTasks--;
          maybeResolveDone();
        });
    };

    const processChunk = (piece: Buffer): void => {
      let offset = 0;
      while (offset < piece.length) {
        const nl = piece.indexOf(0x0a, offset);
        if (droppingOversizedLine) {
          if (nl === -1) return;
          droppingOversizedLine = false;
          offset = nl + 1;
          continue;
        }
        const sliceEnd = nl === -1 ? piece.length : nl;
        const segment = piece.subarray(offset, sliceEnd);
        if (bufferedBytes + segment.length > maxLineBytes) {
          chunks = [];
          bufferedBytes = 0;
          writeResponse(jsonRpcError(null, -32600, 'Request line exceeds maximum size'));
          if (nl === -1) {
            droppingOversizedLine = true;
            return;
          }
          offset = nl + 1;
          continue;
        }
        if (nl === -1) {
          chunks.push(segment);
          bufferedBytes += segment.length;
          return;
        }
        const lineBuf = chunks.length ? Buffer.concat([...chunks, segment], bufferedBytes + segment.length) : segment;
        chunks = [];
        bufferedBytes = 0;
        dispatchLine(lineBuf.toString('utf8'));
        offset = nl + 1;
      }
    };

    const onData = (chunk: unknown): void => {
      if (closed) return;
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      processChunk(piece);
    };

    const onEnd = (): void => {
      if (closed) return;
      if (!droppingOversizedLine && bufferedBytes > 0) {
        const tail = Buffer.concat(chunks, bufferedBytes).toString('utf8');
        chunks = [];
        bufferedBytes = 0;
        dispatchLine(tail);
      }
      closed = true;
      bestEffort(() => { unsubscribeToolsChanged?.(); });
      unsubscribeToolsChanged = null;
      cancelAll();
      toolHandlers.dispose?.();
      maybeResolveDone();
    };

    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onEnd);

    return {
      done: new Promise<void>((resolve) => {
        if (closed && pendingTasks === 0) resolve();
        else endWaiters.push(() => { resolve(); });
      }),
      stop() {
        closed = true;
        bestEffort(() => { unsubscribeToolsChanged?.(); });
        unsubscribeToolsChanged = null;
        input.off('data', onData);
        input.off('end', onEnd);
        input.off('close', onEnd);
        cancelAll();
        toolHandlers.dispose?.();
        maybeResolveDone();
      },
    };
  }

  return {
    name,
    version,
    handleMessage,
    startStdio,
    cancelAll,
  };
}

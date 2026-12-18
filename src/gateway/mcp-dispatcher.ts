// JSON-RPC / MCP message dispatcher (input: JSON-RPC messages; output: result/error messages).
import { DEFAULT_MCP_PROTOCOL_VERSION, SUPPORTED_MCP_PROTOCOL_VERSIONS } from './mcp-tool-definitions.ts';
import type { McpToolDefinition } from './mcp-tool-definitions.ts';
import { bestEffort } from '../best-effort.ts';

export type McpRequestId = string | number | null;

export interface JsonRpcResultMessage {
  jsonrpc: string;
  id: McpRequestId;
  result: unknown;
}

export interface JsonRpcErrorMessage {
  jsonrpc: string;
  id: McpRequestId;
  error: { code: number; message: string };
}

export function jsonRpcResult(id: McpRequestId, result: unknown): JsonRpcResultMessage {
  return { jsonrpc: '2.0', id, result };
}

export function jsonRpcError(id: McpRequestId, code: number, message: string): JsonRpcErrorMessage {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export interface McpToolHandlerContext {
  signal: AbortSignal;
  clientSupportsMcpApps: boolean;
}

export interface McpToolHandlers {
  tools?: readonly McpToolDefinition[] | undefined;
  getTools?: (() => unknown) | undefined;
  callTool: (name: string, args: Record<string, unknown>, context: McpToolHandlerContext) => Promise<unknown>;
  resources?: unknown[] | undefined;
  readResource?: ((uri: string) => Promise<unknown>) | undefined;
  onToolsChanged?: (() => void) | undefined;
  [key: string]: unknown;
}

export interface McpDispatcher {
  name: string;
  version: string;
  handleMessage: (message: unknown, options?: { signal?: AbortSignal | null | undefined }) => Promise<unknown>;
  cancelAll: () => void;
}

function errorMessageOf(error: unknown): string {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' && message ? message : '';
}

export function createMcpDispatcher({ toolHandlers, name = 'gemini-app2api', version = '1.0.0' }: { toolHandlers?: McpToolHandlers | null | undefined; name?: string | undefined; version?: string | undefined } = {}): McpDispatcher {
  const hasDynamicTools = typeof toolHandlers?.getTools === 'function';
  if (
    !toolHandlers ||
    typeof toolHandlers.callTool !== 'function' ||
    (!hasDynamicTools && !Array.isArray(toolHandlers.tools))
  ) {
    throw new TypeError('toolHandlers with tools[] (or getTools()) and callTool() is required');
  }

  const handlers: McpToolHandlers = toolHandlers;
  const resolveTools = (): McpToolDefinition[] => {
    const raw = hasDynamicTools ? handlers.getTools?.() : handlers.tools;
    return Array.isArray(raw) ? raw as McpToolDefinition[] : [];
  };
  const supportsToolsListChanged = typeof handlers.onToolsChanged === 'function';

  const inflight = new Map<McpRequestId, Set<AbortController>>();
  let clientSupportsMcpApps = false;

  function detectMcpAppsCapability(params: unknown): boolean {
    const caps = (params as { capabilities?: Record<string, unknown> } | null | undefined)?.capabilities;
    if (!caps || typeof caps !== 'object') return false;
    const ext = caps.extensions && typeof caps.extensions === 'object' ? caps.extensions as Record<string, unknown> : null;
    const exp = caps.experimental && typeof caps.experimental === 'object' ? caps.experimental as Record<string, unknown> : null;
    return Boolean(
      (ext && Object.hasOwn(ext, 'io.modelcontextprotocol/ui') && ext['io.modelcontextprotocol/ui']) ||
      (exp && Object.hasOwn(exp, 'io.modelcontextprotocol/ui') && exp['io.modelcontextprotocol/ui']) ||
      (ext && Object.hasOwn(ext, 'com.google.antigravity/ui') && ext['com.google.antigravity/ui']) ||
      (exp && Object.hasOwn(exp, 'com.google.antigravity/ui') && exp['com.google.antigravity/ui']),
    );
  }

  function isAppOnlyTool(tool: McpToolDefinition | null | undefined): boolean {
    const vis = (tool?._meta as { ui?: { visibility?: unknown } } | undefined)?.ui?.visibility;
    return Array.isArray(vis) && vis.length > 0 && !vis.includes('model') && vis.includes('app');
  }

  async function handleMessage(message: unknown, { signal: outerSignal }: { signal?: AbortSignal | null | undefined } = {}): Promise<unknown> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }
    interface McpRequestParams {
      requestId?: unknown;
      reason?: unknown;
      protocolVersion?: unknown;
      uri?: unknown;
      name?: unknown;
      arguments?: unknown;
      capabilities?: unknown;
    }
    const msg = message as { jsonrpc?: unknown; method?: unknown; id?: unknown; params?: McpRequestParams };
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const id = (hasId ? msg.id : null) as McpRequestId;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
      return jsonRpcError(hasId ? id : null, -32600, 'Invalid Request');
    }

    const method = msg.method;
    const params = msg.params;

    if (method === 'notifications/initialized') return null;
    if (method === 'notifications/cancelled') {
      const targetId = params?.requestId;
      if ((typeof targetId === 'string' || typeof targetId === 'number') && inflight.has(targetId)) {
        const controllers = inflight.get(targetId);
        if (controllers) {
          const cancelReason = (params?.reason as string | undefined) || 'Cancelled by client';
          for (const controller of controllers) {
            bestEffort(() => {
              controller.abort(new Error(cancelReason));
            });
          }
        }
      }
      return null;
    }
    if (!hasId) return null;

    const readResource = handlers.readResource;
    const hasResources =
      Array.isArray(handlers.resources) &&
      handlers.resources.length > 0 &&
      typeof readResource === 'function';

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
      const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_MCP_PROTOCOL_VERSION;
      clientSupportsMcpApps = detectMcpAppsCapability(params);
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: supportsToolsListChanged ? { listChanged: true } : {},
          ...(hasResources ? { resources: {} } : {}),
        },
        serverInfo: { name, version },
      });
    }

    if (method === 'ping') return jsonRpcResult(id, {});
    if (method === 'tools/list') {
      const list = resolveTools().filter((tool) => clientSupportsMcpApps || !isAppOnlyTool(tool));
      return jsonRpcResult(id, { tools: list });
    }

    if (hasResources && method === 'resources/list') {
      return jsonRpcResult(id, { resources: handlers.resources });
    }

    if (hasResources && method === 'resources/read' && typeof readResource === 'function') {
      const uri = typeof params?.uri === 'string' ? params.uri : '';
      if (!uri) return jsonRpcError(id, -32602, 'Invalid params: resource `uri` is required');
      try {
        const result = await readResource(uri);
        if (!result) return jsonRpcError(id, -32002, `Resource not found: ${uri}`);
        return jsonRpcResult(id, result);
      } catch (err) {
        return jsonRpcError(id, -32002, errorMessageOf(err) || `Resource not found: ${uri}`);
      }
    }

    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      if (!toolName) return jsonRpcError(id, -32602, 'Invalid params: tool `name` is required');
      const toolDef = resolveTools().find((t) => t.name === toolName) ?? null;
      if (toolDef && isAppOnlyTool(toolDef) && !clientSupportsMcpApps) {
        return jsonRpcResult(id, {
          isError: true,
          content: [{ type: 'text', text: `Tool \`${toolName}\` is only available from an interactive MCP App UI.` }],
        });
      }
      const toolArgsRaw = params?.arguments === undefined ? {} : params.arguments;
      if (!toolArgsRaw || typeof toolArgsRaw !== 'object' || Array.isArray(toolArgsRaw)) {
        return jsonRpcError(id, -32602, 'Invalid params: `arguments` must be an object');
      }
      const toolArgs = toolArgsRaw as Record<string, unknown>;
      if (outerSignal?.aborted) return null;
      const controller = new AbortController();
      const onOuterAbort = (): void => { controller.abort(outerSignal?.reason); };
      if (outerSignal) {
        if (outerSignal.aborted) controller.abort(outerSignal.reason);
        else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
      let idControllers = inflight.get(id);
      if (!idControllers) {
        idControllers = new Set<AbortController>();
        inflight.set(id, idControllers);
      }
      idControllers.add(controller);
      try {
        const result = await (toolHandlers as McpToolHandlers).callTool(toolName, toolArgs, {
          signal: controller.signal,
          clientSupportsMcpApps,
        });
        if (controller.signal.aborted) return null;
        return jsonRpcResult(id, result);
      } catch (err) {
        if (controller.signal.aborted) return null;
        return jsonRpcResult(id, {
          isError: true,
          content: [{ type: 'text', text: errorMessageOf(err) || 'Tool execution failed' }],
        });
      } finally {
        if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
        idControllers.delete(controller);
        if (idControllers.size === 0 && inflight.get(id) === idControllers) {
          inflight.delete(id);
        }
      }
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  function cancelAll() {
    for (const controllers of inflight.values()) {
      for (const controller of controllers) {
        bestEffort(() => { controller.abort(new Error('Server shutting down')); });
      }
    }
    inflight.clear();
  }

  return { name, version, handleMessage, cancelAll };
}

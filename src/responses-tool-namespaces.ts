// Responses namespace adapter. The prompt protocol remains flat and caller-owned.
// Codex 0.148.0 ResponseItem uses function_call { namespace?, name, ... }.
// Internal aliases never appear on the Responses wire. Symbols cannot be supplied
// by JSON clients and survive canonical-body/result object spreads, not JSON output.
import { PROMPT_TOOL_LIMITS, resolvePromptToolLimits } from './prompt-tool-schema.ts';
import type { PromptToolLimits, PromptToolLimitsInput } from './prompt-tool-schema.ts';
import { plainObject, protocolError } from './tool-protocol.ts';
export const RESPONSE_TOOL_IDENTITIES = Symbol('responseToolIdentities');
export interface ResponsesToolIdentity {
  namespace: string;
  name: string;
}
export interface NormalizedResponsesTool {
  type: unknown;
  function: Record<string, unknown>;
}
export interface NormalizedResponsesTools {
  tools: NormalizedResponsesTool[];
  choice: unknown;
  callName: (toolName: unknown, namespace?: unknown) => string;
  identities: Map<string, ResponsesToolIdentity>;
}
const fail = (code: string, param: string | null = null): never => { throw protocolError(code, 400, param); };
const keys = (value: unknown, allowed: readonly string[]): void => {
  if (!plainObject(value)) fail('INVALID_TOOL_DECLARATION');
  if (Object.keys(value as Record<string, unknown>).some((key: string) => !allowed.includes(key))) fail('UNSUPPORTED_PARAMETER');
};
const name = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) fail('INVALID_TOOL_DECLARATION');
  return value as string;
};

export function normalizeResponsesTools(payload: Record<string, unknown>, toolLimits?: PromptToolLimitsInput | PromptToolLimits | null): NormalizedResponsesTools {
  const limits = toolLimits === undefined ? PROMPT_TOOL_LIMITS : resolvePromptToolLimits(toolLimits);
  const sourceRaw = payload.tools === undefined ? [] : payload.tools;
  if (!Array.isArray(sourceRaw)) fail('INVALID_TOOL_DECLARATION');
  const source = sourceRaw as unknown[];
  if (source.length > limits.tools) fail('TOOL_SIZE_LIMIT', 'tools.count');
  if (Buffer.byteLength(JSON.stringify(source)) > limits.declarationBytes) fail('TOOL_SIZE_LIMIT', 'tools.bytes');
  const declarations: Array<{ tool: Record<string, unknown>; namespace: string | undefined; description: string }> = [], namespaces = new Set<string>(), reserved = new Set<string>(), identities = new Map<string, ResponsesToolIdentity>(), aliases = new Map<string, string>();
  const add = (toolRaw: unknown, namespace?: string, description?: string): void => {
    if (!plainObject(toolRaw)) fail('INVALID_TOOL_DECLARATION');
    const tool = toolRaw as Record<string, unknown>;
    if (tool.type !== 'function') fail('UNSUPPORTED_TOOL_TYPE');
    keys(tool, ['type', 'name', 'description', 'parameters', 'strict']);
    const validatedName = name(tool.name);
    if (tool.description !== undefined && typeof tool.description !== 'string') fail('INVALID_TOOL_DECLARATION');
    if (declarations.length >= limits.tools) fail('TOOL_SIZE_LIMIT', 'tools.count');
    declarations.push({ tool, namespace, description: description ?? '' });
    if (namespace === undefined) reserved.add(validatedName);
  };
  for (const tool of source) {
    if (plainObject(tool) && tool.type === 'namespace') {
      keys(tool, ['type', 'name', 'description', 'tools']);
      const namespaceName = name(tool.name);
      if (namespaces.has(namespaceName) || typeof tool.description !== 'string' || !Array.isArray(tool.tools) || !tool.tools.length) fail('INVALID_TOOL_DECLARATION');
      namespaces.add(namespaceName);
      for (const child of tool.tools as unknown[]) add(child, namespaceName, tool.description as string);
    } else add(tool);
  }
  // Reserve historical flat names too: an undeclared old call must not alias a
  // currently declared namespace tool. History is not current authorization.
  for (const itemRaw of (Array.isArray(payload.input) ? payload.input : []) as unknown[]) {
    const item = itemRaw as Record<string, unknown> | null;
    if ((item?.type === 'function_call' || item?.type === 'custom_tool_call') && item.namespace == null && typeof item.name === 'string') reserved.add(item.name);
  }
  let nextAlias = 0;
  const callName = (toolName: unknown, namespace?: unknown): string => {
    const validatedToolName = name(toolName);
    if (namespace == null) return validatedToolName;
    const validatedNamespace = name(namespace);
    const key = JSON.stringify([validatedNamespace, validatedToolName]);
    if (!aliases.has(key)) {
      let alias: string;
      do { alias = `ns_${String(nextAlias++)}`; } while (reserved.has(alias));
      reserved.add(alias); aliases.set(key, alias);
      identities.set(alias, { namespace: validatedNamespace, name: validatedToolName });
    }
    return aliases.get(key) as string;
  };
  const tools: NormalizedResponsesTool[] = declarations.map(({ tool, namespace, description }) => {
    const { type, ...fn } = tool;
    const mapped: Record<string, unknown> = { ...fn, name: callName(fn.name, namespace) };
    if (namespace !== undefined) mapped.description = `Namespace tool ${JSON.stringify({ namespace, name: fn.name })}. ${description}\n${typeof fn.description === 'string' ? fn.description : ''}`;
    return { type, function: mapped };
  });
  let choice: unknown = payload.tool_choice ?? 'auto';
  if (payload.tool_choice === null) fail('UNSUPPORTED_TOOL_CHOICE');
  if (plainObject(choice)) {
    // Only the established flat forced-choice shape is supported. No invented
    // namespace selector: string auto/none/required apply to all flattened tools.
    keys(choice, ['type', 'name']);
    if (choice.type !== 'function') fail('UNSUPPORTED_TOOL_CHOICE');
    choice = { type: 'function', function: { name: choice.name } };
    // A flat selector must not accidentally select a generated alias.
    if (identities.has(((choice as { function: { name: unknown } }).function.name) as string)) fail('UNDECLARED_TOOL');
  }
  return { tools, choice, callName, identities };
}

export function responsesCallFields(call: { id?: string; function: { name: string; arguments: string } }, metadata: unknown): Record<string, unknown> {
  const identities = (metadata as { [RESPONSE_TOOL_IDENTITIES]?: Map<string, ResponsesToolIdentity> } | null | undefined)?.[RESPONSE_TOOL_IDENTITIES];
  const identity = identities?.get(call.function.name);
  return { call_id: call.id, ...(identity ?? { name: call.function.name }), arguments: call.function.arguments };
}

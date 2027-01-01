import { compilePromptToolsWithMeta, HISTORICAL_OBJECT_SCHEMA, validatePromptToolArguments, errorCode, TOOL_NAME_RE } from './prompt-tool-schema.ts';
import type { CompiledTool, PromptToolLimits, PromptToolLimitsInput } from './prompt-tool-schema.ts';
import { plainObject, protocolError, errorParam, fail } from './tool-protocol-errors.ts';

const compiledPolicyMeta = new WeakMap<object, { serializedTools: string }>();

export interface ToolRegistry {
  readonly size: number;
  has(name: string): boolean;
  get(name: string): CompiledTool | undefined;
  keys(): IterableIterator<string>;
  values(): IterableIterator<CompiledTool>;
  entries(): IterableIterator<[string, CompiledTool]>;
  [Symbol.iterator](): IterableIterator<[string, CompiledTool]>;
}
export type ToolChoice = string | { type: 'function'; function: { name: string } };
export interface ToolPolicy {
  registry: ToolRegistry;
  choice: ToolChoice;
  forced: string | null;
  enabled: boolean;
}

function readOnlyRegistry(map: Map<string, CompiledTool>): ToolRegistry {
  return Object.freeze({
    get size() { return map.size; },
    has: (name: string): boolean => map.has(name),
    get: (name: string): CompiledTool | undefined => map.get(name),
    keys: (): IterableIterator<string> => map.keys(),
    values: (): IterableIterator<CompiledTool> => map.values(),
    entries: (): IterableIterator<[string, CompiledTool]> => map.entries(),
    [Symbol.iterator]: (): IterableIterator<[string, CompiledTool]> => map[Symbol.iterator](),
  });
}

/** Caller prompt tools use bounded JSON Schema, not the native protobuf encoder.
 * PI unions, lengths, arrays, free objects and local definition refs are supported.
 * Strict is an inert client hint; caller execution and tool-choice checks remain.
 */
export function compileToolPolicy(tools: unknown = [], choice: unknown = 'auto', toolLimits?: PromptToolLimitsInput | PromptToolLimits | null): ToolPolicy {
  let registry: Map<string, CompiledTool>;
  let serializedTools: string;
  try { ({ registry, serializedTools } = compilePromptToolsWithMeta(tools, toolLimits)); }
  catch (error) { throw protocolError(errorCode(error) || 'INVALID_TOOLS', 400, errorParam(error)); }
  let forced: string | null = null;
  if (plainObject(choice)) {
    const fnRaw = choice.function;
    if (Object.keys(choice).some((k: string) => k !== 'type' && k !== 'function') || choice.type !== 'function' || !plainObject(fnRaw) || Object.keys(fnRaw).some((k: string) => k !== 'name') || typeof fnRaw.name !== 'string') fail('UNSUPPORTED_TOOL_CHOICE');
    forced = (fnRaw as Record<string, unknown>).name as string;
    if (!registry.has(forced)) fail('UNDECLARED_TOOL');
  } else if (!['none', 'auto', 'required'].includes(choice as string)) fail('UNSUPPORTED_TOOL_CHOICE');
  if (choice === 'required' && !registry.size) fail('TOOLS_REQUIRED');
  const frozenChoice: ToolChoice = forced ? Object.freeze({ type: 'function' as const, function: Object.freeze({ name: forced }) }) : choice as ToolChoice;
  const policy: ToolPolicy = Object.freeze({
    registry: readOnlyRegistry(registry),
    choice: frozenChoice,
    forced,
    enabled: choice !== 'none' && registry.size > 0,
  });
  compiledPolicyMeta.set(policy, Object.freeze({ serializedTools }));
  return policy;
}

export function isCompiledToolPolicy(value: unknown): value is ToolPolicy {
  return Boolean(value && typeof value === 'object' && compiledPolicyMeta.has(value));
}

export function getCompiledSerializedTools(policy: unknown): string | null {
  if (!policy || typeof policy !== 'object') return null;
  return compiledPolicyMeta.get(policy)?.serializedTools ?? null;
}

export function validateToolCall(name: unknown, args: unknown, policy: ToolPolicy, { status = 502, historical = false }: { status?: number; historical?: boolean } = {}): void {
  if (historical) {
    // Replayed calls are caller-supplied history, not fresh execution requests.
    // Current declarations/choice/schema cannot retroactively authorize them.
    if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) fail('INVALID_TOOL_CALL', status);
    if (!plainObject(args)) fail('INVALID_TOOL_ARGUMENTS', status);
    try { validatePromptToolArguments(args, HISTORICAL_OBJECT_SCHEMA); }
    catch { fail('INVALID_TOOL_ARGUMENTS', status); }
    return;
  }
  if (!policy.enabled) fail('TOOL_CALL_NOT_ALLOWED', status);
  if (typeof name !== 'string' || !policy.registry.has(name)) fail('UNDECLARED_TOOL', status);
  if (policy.forced && name !== policy.forced) fail('TOOL_CHOICE_MISMATCH', status);
  if (!plainObject(args)) fail('INVALID_TOOL_ARGUMENTS', status);
  try { validatePromptToolArguments(args, policy.registry.get(name as string)?.parameters); }
  catch { fail('TOOL_ARGUMENT_SCHEMA_MISMATCH', status); }
}
export function validateToolCompletion(calls: readonly unknown[], policy: ToolPolicy): void {
  if ((policy.choice === 'required' || policy.forced) && !calls.length) fail('TOOL_CHOICE_NOT_SATISFIED', 502);
}

export function buildToolInstruction(tools: unknown = [], choice: unknown = 'auto', { policy: precompiledPolicy }: { policy?: unknown } = {}): string {
  const policy: ToolPolicy = isCompiledToolPolicy(precompiledPolicy) ? precompiledPolicy : compileToolPolicy(tools, choice);
  if (!policy.enabled) return 'Answer the latest user request now as the assistant. If caller tool results are present, use them to complete your answer; do not wait for another user message. Never invent tool outputs. Never emit transcript role markers such as [Caller tool result], [User], or [Assistant]. Tool calls are prohibited for this turn. Do not emit a tool_call fence. For literal examples use a json fence.';
  const serializedTools = compiledPolicyMeta.get(policy)?.serializedTools ?? '';
  return [
    '# Available Local Tools (caller-owned prompt protocol, NOT native function calling)',
    serializedTools,
    'CRITICAL: Upstream native/internal function-calling channels are DISABLED on this backend and WILL return `INVALID_ARGUMENT: function does not exist` internally.',
    'NEVER invoke declared tools via native/internal tool-calling channels during reasoning or generation. Even if an internal tool channel reports `function does not exist`, ignore that internal error—declared tools ARE available exclusively as plain UTF-8 Markdown text in your visible assistant reply.',
    'To REQUEST execution, emit a top-level fenced block in your visible assistant text on separate lines:',
    '```tool_call',
    '{"name":"declared_name","arguments":{}}',
    '```',
    'Arguments must be a JSON object matching the declared schema. Emit one strict UTF-8 JSON object per tool_call block with properly escaped strings (for multiple calls, use separate tool_call blocks, at most 32 per turn; no trailing commas or raw newlines in strings). Never invent tools or results.',
    'Only the caller executes tools. Wait for linked caller tool results before using results.',
    'After emitting your tool_call block(s), STOP your response immediately. Never emit, simulate, or echo [Caller tool result], [User], [Assistant], or any transcript role markers.',
    'A standalone top-level tool_call fence is reserved for actual requests; use json fences for literal examples. Inline references are text.',
    policy.forced ? `You MUST request only ${policy.forced}.` : policy.choice === 'required' ? 'You MUST request at least one declared tool.' : 'Request tools only when needed.',
  ].join('\n');
}


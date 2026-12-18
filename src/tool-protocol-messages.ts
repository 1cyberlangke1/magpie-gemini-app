import { parseBoundedJson } from './tool-protocol-json.ts';
import { fail } from './tool-protocol-errors.ts';

/** Single source of truth for serializing caller tool results with `tool_call_id`
 * first so `classifyCallerResultWire` detects echoed/hallucinated blocks identically
 * across both Full Replay and delta continuation turns. */
export function formatCallerToolResult({ toolCallId, content, callIndex, name }: { toolCallId: unknown; content: unknown; callIndex?: number; name?: string }): string {
  return '[Caller tool result]\n' + JSON.stringify({
    tool_call_id: toolCallId,
    ...(Number.isInteger(callIndex) ? { call_index: callIndex } : {}),
    ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
    content,
  });
}

export interface FlattenMessage {
  role?: unknown;
  content?: unknown;
  tool_calls?: Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>;
  tool_call_id?: unknown;
  [key: string]: unknown;
}

function serializePrevalidatedCall(call: { id?: unknown; function?: { name?: unknown; arguments?: unknown } }): string {
  const fn = call.function as { name?: unknown; arguments?: unknown };
  if (typeof fn.arguments !== 'string') {
    return JSON.stringify({ id: call.id, name: fn.name, arguments: parseBoundedJson(fn.arguments) });
  }
  if (call.id !== undefined && fn.name !== undefined) {
    return '{"id":' + JSON.stringify(call.id) + ',"name":' + JSON.stringify(fn.name) + ',"arguments":' + fn.arguments + '}';
  }
  let out = '{';
  if (call.id !== undefined) out += '"id":' + JSON.stringify(call.id) + ',';
  if (fn.name !== undefined) out += '"name":' + JSON.stringify(fn.name) + ',';
  return out + '"arguments":' + fn.arguments + '}';
}

/** Full replay only. Never truncate history (especially call/result links). */
export function flattenMessages(
  messages: unknown = [],
  { maxChars = 3_500_000, prevalidatedToolArgs = false }: { maxChars?: number; prevalidatedToolArgs?: boolean } = {},
): { systemText: string; userText: string } {
  if (!Array.isArray(messages) || !messages.length) fail('MESSAGES_REQUIRED');
  const systems: string[] = [], transcript: string[] = [];
  for (const messageRaw of messages as unknown[]) {
    const message = messageRaw as FlattenMessage;
    const rawContent = message.content ?? '';
    if (typeof rawContent !== 'string') return fail('INVALID_MESSAGE_CONTENT');
    const content = rawContent;
    if (message.role === 'system' || message.role === 'developer') { systems.push(content); continue; }
    if (message.role === 'user') transcript.push('[User]\n' + content);
    else if (message.role === 'assistant') {
      const rawCalls = message.tool_calls ?? [];
      let callsSuffix = '';
      if (rawCalls.length) {
        const serializedCalls = prevalidatedToolArgs
          ? '[' + rawCalls.map(serializePrevalidatedCall).join(',') + ']'
          : JSON.stringify(rawCalls.map((call) => ({ id: call.id, name: (call.function as { name?: unknown }).name, arguments: parseBoundedJson((call.function as { arguments?: unknown }).arguments) })));
        callsSuffix = '\n[Prior markdown tool_call fence requests; not execution proof]\n' + serializedCalls;
      }
      transcript.push('[Assistant]\n' + content + callsSuffix);
    } else if (message.role === 'tool') {
      // JSON quoting prevents caller text from escaping delimiters; the caller is
      // still the source, not an assertion that the provider executed anything.
      transcript.push(formatCallerToolResult({ toolCallId: message.tool_call_id, content }));
    } else fail('UNSUPPORTED_ROLE');
  }
  if (!transcript.length) fail('NON_SYSTEM_MESSAGE_REQUIRED');
  const systemText = systems.join('\n\n'), userText = '[Conversation]\n' + transcript.join('\n\n');
  if (systemText.length + userText.length > maxChars) fail('PROMPT_TOO_LARGE', 413);
  return { systemText, userText };
}


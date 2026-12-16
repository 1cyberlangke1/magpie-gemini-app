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

/** Full replay only. Never truncate history (especially call/result links). */
export function flattenMessages(messages: unknown = [], { maxChars = 3_500_000 }: { maxChars?: number } = {}): { systemText: string; userText: string } {
  if (!Array.isArray(messages) || !messages.length) fail('MESSAGES_REQUIRED');
  const systems: string[] = [], transcript: string[] = [];
  for (const messageRaw of messages as unknown[]) {
    const message = messageRaw as FlattenMessage;
    const rawContent = message.content ?? '';
    if (typeof rawContent !== 'string') return fail('INVALID_MESSAGE_CONTENT');
    const content = rawContent;
    if (typeof message.role === 'string' && ['system', 'developer'].includes(message.role)) { systems.push(content); continue; }
    if (message.role === 'user') transcript.push('[User]\n' + content);
    else if (message.role === 'assistant') {
      const calls = (message.tool_calls ?? []).map((call) => ({ id: call.id, name: (call.function as { name?: unknown }).name, arguments: parseBoundedJson((call.function as { arguments?: unknown }).arguments) }));
      transcript.push('[Assistant]\n' + content + (calls.length ? '\n[Prior markdown tool_call fence requests; not execution proof]\n' + JSON.stringify(calls) : ''));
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


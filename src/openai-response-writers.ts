import type { SplitterToolCall } from './tool-protocol.ts';
import type { ProviderResult, ResponseWriterLike, UrlCitationAnnotation } from './openai-canonical-types.ts';

const thinkingHeaders = (result: ProviderResult): Record<string, string> => ({
  'X-Thinking-Level': String(result.thinkingLevel ?? ''),
  ...(result.requestedThinkingLevel === undefined ? {} : {'X-Requested-Thinking-Level': String(result.requestedThinkingLevel)}),
  ...(result.requestedReasoningEffort === undefined ? {} : {'X-Reasoning-Effort': result.requestedReasoningEffort}),
  ...(result.ignoredTokenParameters?.length ? { 'X-Gemini-Token-Limit': 'not-enforced', 'X-Gemini-Ignored-Parameters': result.ignoredTokenParameters.join(', ') } : {}),
});
const jsonHeaders = (result: ProviderResult): Record<string, string> => ({ 'Content-Type': 'application/json', ...thinkingHeaders(result), ...(result.incomplete ? { 'X-Gemini-Incomplete': 'true' } : {}) });
const streamHeaders: Record<string, string> = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' };
const created = (result: ProviderResult): number => result.created ?? Math.floor(Date.now() / 1000);

export const toChatAnnotations = (annotations: readonly UrlCitationAnnotation[] = []): Array<{ type: string; url_citation: UrlCitationAnnotation }> => annotations.map((a: UrlCitationAnnotation) => ({
  type: 'url_citation',
  url_citation: { url: a.url, title: a.title, start_index: a.start_index, end_index: a.end_index },
}));

/** Completed or explicitly incomplete results; never label partial output completed. */
export function writeChatResponse(res: ResponseWriterLike, result: ProviderResult, { stream = false, includeUsage = false }: { stream?: boolean; includeUsage?: boolean } = {}): void {
  const base = { id: result.id, object: stream ? 'chat.completion.chunk' : 'chat.completion', created: created(result), model: result.model, ...(result.requestedReasoningEffort === undefined ? {} : {reasoning_effort:result.requestedReasoningEffort}) };
  const finish: string | null = result.incomplete ? null : result.calls.length ? 'tool_calls' : 'stop';
  const chatAnnotations = !result.incomplete && Array.isArray(result.annotations) && result.annotations.length ? toChatAnnotations(result.annotations) : null;
  if (!stream) {
    const message: { role: string; content: string | null; reasoning_content?: string | undefined; tool_calls?: SplitterToolCall[] | undefined; annotations?: ReturnType<typeof toChatAnnotations> | undefined } = { role: 'assistant', content: result.calls.length && !result.content.length ? null : result.content };
    if (typeof result.reasoning_content === 'string' && result.reasoning_content.length) message.reasoning_content = result.reasoning_content;
    if (result.calls.length) message.tool_calls = result.calls;
    if (chatAnnotations) message.annotations = chatAnnotations;
    res.writeHead(200, jsonHeaders(result));
    res.end(JSON.stringify({ ...base, ...(result.nativeSearch ? {native_search: result.nativeSearch} : {}), ...(result.nativeYoutube ? {native_youtube: result.nativeYoutube} : {}), ...(result.incomplete ? { status: 'incomplete', incomplete_details: result.incompleteDetails, error: result.outputError } : {}), choices: [{ index: 0, message, finish_reason: finish }], usage: result.usage ?? null }));
    return;
  }
  res.writeHead(200, { ...streamHeaders, ...thinkingHeaders(result) });
  const send = (delta: unknown, finish_reason: string | null = null): unknown => res.write('data: ' + JSON.stringify({ ...base, ...(finish_reason && result.nativeSearch ? {native_search: result.nativeSearch} : {}), ...(finish_reason && result.nativeYoutube ? {native_youtube: result.nativeYoutube} : {}), choices: [{ index: 0, delta, finish_reason }], ...(includeUsage ? { usage: null } : {}) }) + '\n\n');
  send({ role: 'assistant' });
  if (typeof result.reasoning_content === 'string' && result.reasoning_content.length) send({ reasoning_content: result.reasoning_content });
  if (result.content) send({ content: result.content });
  result.calls.forEach((call: SplitterToolCall, index: number) => { send({ tool_calls: [{ index, ...call }] }); });
  if (result.incomplete) { res.end('data: ' + JSON.stringify({ error: result.outputError, incomplete: true }) + '\n\n'); return; }
  send(chatAnnotations ? { annotations: chatAnnotations } : {}, finish);
  // Usage is a labelled local estimate when the provider reported none; the caller
  // request size and the delivered output are the only observables on this path.
  if (includeUsage) res.write('data: ' + JSON.stringify({ ...base, choices: [], usage: result.usage ?? null }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

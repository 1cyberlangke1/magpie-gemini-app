// Shared typed fixtures/wrappers for OpenAI contract tests. Wrappers cast once at untyped-source boundaries; runtime calls unchanged.
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { NativeDirectProvider, normalizeChatRequest as normalizeChatSource, normalizeResponsesRequest as normalizeResponsesSource, writeChatResponse, writeResponsesResponse } from '../src/native-provider.ts';
import { buildCanonicalPrompt as buildCanonicalSource } from '../src/openai-contract.ts';
import type { CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from '../src/openai-contract.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, must, parseJson, runAsync, textValue } from './strict-helpers.ts';
// 输入：fetch URL/请求；输出：字符串 URL；预期：支持字符串、URL 与 Request。
function urlText(url: string | URL | Request): string {
  return typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
}

export interface ChatMessage { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: Array<{ id?: string; function: { name: string; arguments?: string } }>; [key: string]: unknown }
export interface ChatBody {
  model?: string; thinking_level?: number; tool_choice?: unknown; stream?: boolean;
  stream_options?: { include_usage?: boolean } | null;
  messages: ChatMessage[];
  tools: Array<{ function: { name: string; description: string; [key: string]: unknown }; [key: string]: unknown }>;
  [CANONICAL_PROMPT_CHARS]: number; [CANONICAL_IMAGE_COUNT]: number;
  [key: string]: unknown;
}
export interface ResponsesBody {
  model?: string; thinking_level?: number; stream?: boolean; tools?: unknown[]; tool_choice?: unknown;
  messages: ChatMessage[];
  [CANONICAL_PROMPT_CHARS]: number; [CANONICAL_IMAGE_COUNT]: number;
  [key: string]: unknown;
}
export interface ResponsesNormalized { body: ResponsesBody; systemPrompt: string; userPrompt: string; [key: string]: unknown }
export function normalizeChatRequest(input: unknown, options?: Record<string, unknown>): ChatBody {
  return asParam<ChatBody>(normalizeChatSource(asParam<Parameters<typeof normalizeChatSource>[0]>(input), asParam<Parameters<typeof normalizeChatSource>[1]>(options)));
}
export function normalizeResponsesRequest(input: unknown, options?: Record<string, unknown>): ResponsesNormalized {
  return asParam<ResponsesNormalized>(normalizeResponsesSource(asParam<Parameters<typeof normalizeResponsesSource>[0]>(input), asParam<Parameters<typeof normalizeResponsesSource>[1]>(options)));
}
export function buildCanonicalPrompt(body: unknown): { messages: Array<{ content: string }> } {
  return (asParam<(value: unknown) => { messages: Array<{ content: string }> }>(buildCanonicalSource))(body);
}
// Input: thunk expected to throw a fault. Output: assert.throws validation of status/code/type/message/param.
export const invalid = (fn: () => unknown, code = 'UNSUPPORTED_PARAMETER', param?: string) => { assert.throws(fn, (e: unknown) => { const fault = e as { status?: number; code?: string; type?: string; message?: string; param?: string | null }; return fault.status !== undefined && fault.status >= 400 && fault.status < 500 && fault.code === code && fault.type === 'invalid_request_error' && !(fault.message ?? '').includes('secret') && (param === undefined || fault.param === param); }); };
export interface FakeResponse {
  status: number | null; headers: Record<string, string>; chunks: string[];
  writeHead(status: number, headers: Record<string, string>): void;
  write(chunk: string): void; end(chunk?: string): void; text(): string;
}
// Input: none. Output: in-memory HTTP response sink used by contract writers.
export function response(): FakeResponse {
  return { status: null, headers: {}, chunks: [], writeHead(status, headers) { this.status = status; this.headers = headers; }, write(chunk) { this.chunks.push(chunk); }, end(chunk) { if (chunk !== undefined) this.chunks.push(chunk); }, text() { return this.chunks.join(''); } };
}
export interface SseEvent {
  type?: string; sequence_number?: number; output_index?: number; item_id?: string;
  response?: { output?: unknown[]; status?: string };
  item?: { id?: string; status?: string };
  choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index: number }> }; finish_reason?: string }>;
  usage?: unknown;
  [key: string]: unknown;
}
// Input: fake response sink. Output: parsed SSE data events (excluding [DONE]).
export const events = (res: FakeResponse): SseEvent[] => res.text().split('\n').filter(line => line.startsWith('data: ') && line !== 'data: [DONE]').map(line => JSON.parse(line.slice(6)) as SseEvent);

export const tool = { type: 'function', function: { name: 'lookup', description: 'Caller lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } } };
export const flatTool = { type: 'function', ...tool.function };
export const user: { role: 'user'; content: string } = { role: 'user', content: 'hello' };
export const call = (id = 'call_one') => ({ id, type: 'function', function: { name: 'lookup', arguments: '{"key":"fixture"}' } });
export const history = [user, { role: 'assistant', content: null, tool_calls: [call()] }, { role: 'tool', tool_call_id: 'call_one', content: 'CALLER_OUTPUT' }];

export interface VerifiedResult { id: string; model: string; created: number; content: string; calls: ReturnType<typeof call>[]; thinkingLevel: number; continued: boolean }
export const verified: VerifiedResult = { id: 'chatcmpl-fixture', model: 'gemini-flash-lite', created: 123, content: 'hello 世界', calls: [call(), call('call_two')], thinkingLevel: 3, continued: false };

/** Official JS SDK, memory-only fetch. No sockets, network, live auth or state.
 * This validates protocol serialization/SDK accumulation, NOT gateway routing. */
interface CanonicalBody { messages: Array<{ role?: string; content?: unknown }>; tools?: unknown[]; stream?: boolean; stream_options?: { include_usage?: boolean } | null }
export function sdkFixture() {
  const records: Array<{ instructions?: string; [key: string]: unknown }> = [];
  let canonical: CanonicalBody = { messages: [] };
  const provider = asParam<{ runTurn: (account: string, body: unknown) => Promise<Record<string, unknown>> }>(new NativeDirectProvider(asParam<ConstructorParameters<typeof NativeDirectProvider>[0]>({ getValidAccessToken: () => runAsync(() => 'fixture') }), asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({
    openTurn: (_token: string, options: { modeCategory?: number; thinkingLevel?: number }) => {
      const hasResult = must(canonical.messages.at(-1)).role === 'tool';
      const output = hasResult ? 'Based on caller: ' + textValue(must(canonical.messages.at(-1)).content) : must(canonical.tools).length ? '```tool_call\n{"name":"lookup","arguments":{"key":"fixture"}}\n```' : 'Hello 世界';
      const bytes = m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from(output)))), ...(options.modeCategory === 1 ? [m(30, Buffer.from('Used 4 Hydrogen High model'))] : options.modeCategory === 3 ? [m(30, Buffer.from('Used 4 Neon High model'))] : options.modeCategory === 8 ? [m(30, Buffer.from('Used 4 Carbon High model'))] : []), v(41, must(options.modeCategory)), v(42, must(options.thinkingLevel)), v(9, 1)])));
      return { events: { [Symbol.asyncIterator]() { return asyncFromSync((function* () { yield { type: 'frame', bytes }; yield { type: 'end', httpStatus: 200, grpcStatus: 0 }; })()); } }, cancel() {} };
    },
  })));
  const client = new OpenAI({ apiKey: 'fixture', baseURL: 'https://fixture.invalid/v1', maxRetries: 0, fetch: async (url, init) => {
    const payload = parseJson<{ instructions?: string; [key: string]: unknown }>(init?.body as string); records.push(payload);
    const responses = new URL(urlText(url)).pathname.endsWith('/responses');
    canonical = responses ? normalizeResponsesRequest(payload).body : normalizeChatRequest(payload);
    const result = await provider.runTurn('fixture', canonical);
    const res = response();
    if (responses) writeResponsesResponse(res, result as never, { ...(canonical.stream === undefined ? {} : { stream: canonical.stream }) });
    else writeChatResponse(res, result as never, { ...(canonical.stream === undefined ? {} : { stream: canonical.stream }), ...(canonical.stream_options?.include_usage === undefined ? {} : { includeUsage: canonical.stream_options.include_usage }) });
    const bytes = new TextEncoder().encode(res.text());
    const body = new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close(); } });
    return new Response(body, { status: must(res.status), headers: res.headers });
  } });
  return { client, records };
}

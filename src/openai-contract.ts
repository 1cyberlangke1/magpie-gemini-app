/** OpenAI compatibility contract v1: text/images Chat/Responses, JSON + SSE.
 * Known sampling controls are advisory and ignored; response_format and
 * text.format enforce validated Structured Outputs; other unknown keys remain
 * rejected. Safe Codex metadata is inert; tools use caller-owned protocol.
 * `native_search` is a documented Gemini native opt-in, not OpenAI web_search.
 */
import { TOOL_LIMITS } from '../native-wire/consumer-tool-codec.ts';
import { plainObject, parseBoundedJson, compileToolPolicy, getCompiledSerializedTools, validateToolCall } from './tool-protocol.ts';
import { normalizeChatResponseFormat, normalizeResponsesText } from './gateway/structured-output.ts';
import type { NormalizedResponseFormat } from './gateway/structured-output.ts';
import { MAX_IMAGES, createValidatedImageCache, resolveMaxImages, collectImageInputs } from './image-input.ts';
import type { ValidatedImageCache, CollectInputMessage, CollectedImage } from './image-input.ts';
import { PROMPT_TOOL_LIMITS, resolvePromptToolLimits } from './prompt-tool-schema.ts';
import type { PromptToolLimits, PromptToolLimitsInput } from './prompt-tool-schema.ts';
import { RESPONSE_TOOL_IDENTITIES, normalizeResponsesTools } from './responses-tool-namespaces.ts';
import { isNativeSearchModeAllowed, isNativeYoutubeModeAllowed } from './openai-models.ts';
import { fail, keys, requestBudget, text, content, settings, compatibility, validateInertOpenAIFields, validateToolCallExtraContent, validateReplayItemMeta, validateReasoningItem, MAX_MESSAGES, validBoundedChars, strippedText, validateReplayAnnotations, id, TOOL_IDENTIFIER_RE } from './openai-request-validation.ts';
import { hasControlChars } from './text-guards.ts';
import { stripToolAnnotations, buildCanonicalPrompt } from './openai-canonical-prompt.ts';
import { CANONICAL_BUILT, CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from './openai-canonical-types.ts';
import type { CanonicalBody, CanonicalMessage, CanonicalToolCall, CanonicalContentPart, ChatRequestPayload, RequestRecord } from './openai-canonical-types.ts';

export { CANONICAL_BUILT, CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from './openai-canonical-types.ts';
export type { RequestRecord, ChatRequestPayload, UrlCitationAnnotation, CanonicalContentPart, CanonicalToolCall, CanonicalMessage, CanonicalBuilt, CanonicalBody, ProviderResult, ResponseWriterLike } from './openai-canonical-types.ts';
export { NATIVE_MODELS, MODEL_ALIASES, MODEL_MODES, NATIVE_SEARCH_THINKING_LEVELS, NATIVE_YOUTUBE_THINKING_LEVELS, isNativeSearchModeAllowed, isNativeYoutubeModeAllowed, isNativeToolThinkingPromotionAllowed, extractPublicYouTubeVideoId, normalizePublicYouTubeUrl, hasPublicYouTubeUrl, MODEL_SPECS, canonicalModel, REASONING_EFFORT_LEVELS } from './openai-models.ts';
export type { ModelSpec } from './openai-models.ts';
export { PROMPT_MAX_BYTES, DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES, NATIVE_YOUTUBE_PROMPT_MAX_BYTES, resolveNativeSearchMaxPromptBytes, REQUEST_MAX_NON_IMAGE_BYTES, MAX_STRIPPED_REASONING_BYTES, MAX_MESSAGES } from './openai-request-validation.ts';
export { buildToolTailReminder, buildCanonicalPrompt } from './openai-canonical-prompt.ts';
export { toChatAnnotations, writeChatResponse, writeResponsesResponse } from './openai-response-writers.ts';

export function normalizeChatRequest(payload: ChatRequestPayload, { allowAutoModel = false, maxImages = MAX_IMAGES, nativeSearchMaxPromptBytes, toolLimits, _imageCache, _responseFormat }: { allowAutoModel?: boolean; maxImages?: number | null; nativeSearchMaxPromptBytes?: unknown; toolLimits?: PromptToolLimitsInput | PromptToolLimits | null | undefined; _imageCache?: ValidatedImageCache; _responseFormat?: NormalizedResponseFormat | undefined } = {}): CanonicalBody {
  const imageLimit = resolveMaxImages(maxImages);
  const resolvedToolLimits = toolLimits === undefined ? undefined : resolvePromptToolLimits(toolLimits);
  const imageCache = _imageCache ?? createValidatedImageCache();
  keys(payload, ['model', 'messages', 'tools', 'tool_choice', 'thinking_level', 'reasoning_effort', 'stream', 'stream_options', 'store', 'parallel_tool_calls', 'reasoning', 'include', 'prompt_cache_key', 'client_metadata', 'native_search', 'native_youtube', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'presence_penalty', 'frequency_penalty', 'seed', 'logprobs', 'top_logprobs', 'response_format', 'user', 'metadata', 'stop', 'n', 'service_tier', 'logit_bias', 'verbosity', 'modalities']);
  requestBudget(payload, { maxImages: imageLimit });
  validateInertOpenAIFields(payload);
  const compat = compatibility(payload);
  const resolved = settings(payload, { allowAutoModel });
  const response_format = _responseFormat !== undefined ? _responseFormat : normalizeChatResponseFormat(payload.response_format);
  if (resolved.native_search && resolved.native_youtube) fail('NATIVE_TOOL_CONFLICT');
  if (resolved.native_search || resolved.native_youtube) {
    const prefix = resolved.native_youtube ? 'NATIVE_YOUTUBE' : 'NATIVE_SEARCH';
    const modeAllowed = resolved.native_youtube
      ? isNativeYoutubeModeAllowed(resolved.model, resolved.thinking_level)
      : isNativeSearchModeAllowed(resolved.model, resolved.thinking_level);
    if (!modeAllowed) fail(`UNSUPPORTED_${prefix}_MODE`);
    if (response_format) fail(`${prefix}_RESPONSE_FORMAT_CONFLICT`);
    if ((payload.tools !== undefined && (!Array.isArray(payload.tools) || payload.tools.length)) || (payload.tool_choice !== undefined && payload.tool_choice !== 'auto') || payload.parallel_tool_calls !== undefined) fail(`${prefix}_TOOL_CONFLICT`);
    if (Array.isArray(payload.messages) && (payload.messages as unknown[]).some((messageRaw: unknown) => { const message = messageRaw as Record<string, unknown> | null; return message?.role === 'tool' || message?.tool_calls !== undefined || message?.tool_call_id !== undefined; })) fail(`${prefix}_TOOL_HISTORY_UNSUPPORTED`);
  }
  const tools = stripToolAnnotations(payload.tools === undefined ? [] : payload.tools);
  const choice: unknown = payload.tool_choice === undefined ? 'auto' : payload.tool_choice;
  const policy = compileToolPolicy(tools, choice, resolvedToolLimits);
  if (!Array.isArray(payload.messages) || !payload.messages.length) fail('MESSAGES_REQUIRED');
  if ((payload.messages as unknown[]).length > MAX_MESSAGES) fail('REQUEST_TOO_LARGE', 413, 'messages');
  const pending = new Set<string>(), seen = new Set<string>();
  const messages: CanonicalMessage[] = (payload.messages as unknown[]).map((messageRaw: unknown): CanonicalMessage => {
    const message = messageRaw as Record<string, unknown>;
    keys(message, ['role', 'content', 'name', 'tool_calls', 'tool_call_id', 'refusal', 'parsed', 'annotations', 'reasoning_content', 'reasoning'], 'messages');
    const role = message.role;
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role as string)) fail('UNSUPPORTED_ROLE');
    if (message.name !== undefined && message.name !== null) {
      const messageName = message.name as string;
      if (!messageName.length || !validBoundedChars(messageName, 128, 512) || hasControlChars(messageName)) {
        fail('INVALID_MESSAGE_NAME', 400, 'messages.name');
      }
    }
    // SDK stream accumulators attach null parsing/refusal metadata on replay.
    // Only inert null is accepted; structured/refusal content is unsupported.
    for (const key of ['refusal', 'parsed']) if (message[key] !== undefined && (role !== 'assistant' || message[key] !== null)) fail('UNSUPPORTED_PARAMETER', 400, `messages.${key}`);
    // OpenAI-compatible reasoning clients (OpenClaw, DeepSeek/LiteLLM, Pi) replay
    // assistant reasoning_content/reasoning strings or null on historical turns.
    // Validate UTF-8/bounds and strip before canonical prompt construction.
    for (const key of ['reasoning_content', 'reasoning']) {
      if (message[key] !== undefined) {
        if (role !== 'assistant' || (message[key] !== null && typeof message[key] !== 'string')) {
          fail('UNSUPPORTED_PARAMETER', 400, `messages.${key}`);
        }
        if (typeof message[key] === 'string') strippedText(message[key], `messages.${key}`);
      }
    }
    if (message.annotations !== undefined) {
      if (role !== 'assistant') fail('UNSUPPORTED_ANNOTATIONS');
      validateReplayAnnotations(message.annotations, { chat: true });
    }
    if (pending.size && role !== 'tool') fail('PENDING_TOOL_CALLS');
    if (role !== 'assistant' && message.tool_calls !== undefined) fail('INVALID_TOOL_CALL');
    if (role !== 'tool' && message.tool_call_id !== undefined) fail('INVALID_TOOL_RESULT');
    const messageContent = role === 'assistant' && message.content === undefined && message.tool_calls !== undefined ? null : message.content;
    const normalized: CanonicalMessage = { role: role as string, content: content(messageContent, { assistant: role === 'assistant', user: role === 'user', imageCache }) };
    if (role === 'assistant' && message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls) || !message.tool_calls.length || message.tool_calls.length > 32) fail('INVALID_TOOL_CALL');
      normalized.tool_calls = (message.tool_calls as unknown[]).map((callRaw: unknown): CanonicalToolCall => {
        const call = callRaw as Record<string, unknown>;
        keys(call, ['id', 'type', 'function', 'extra_content'], 'messages.tool_calls'); keys(call.function, ['name', 'arguments'], 'messages.tool_calls.function');
        validateToolCallExtraContent(call.extra_content);
        const callId = id(call.id);
        if (call.type !== 'function' || seen.has(callId)) fail('INVALID_TOOL_CALL');
        const fn = call.function as Record<string, unknown>;
        const args = parseBoundedJson(fn.arguments);
        validateToolCall(fn.name, args, policy, { status: 400, historical: true });
        seen.add(callId); pending.add(callId);
        return { id: callId, type: 'function', function: { name: fn.name as string, arguments: JSON.stringify(args) } };
      });
    }
    if (role === 'tool') {
      const callId = id(message.tool_call_id);
      if (!pending.delete(callId)) fail('INVALID_TOOL_RESULT');
      normalized.tool_call_id = callId;
    }
    return normalized;
  });
  if (pending.size) fail('PENDING_TOOL_CALLS');
  const serializedTools = getCompiledSerializedTools(policy);
  const clonedTools: unknown[] = tools.length ? JSON.parse(serializedTools ?? JSON.stringify(tools)) as unknown[] : [];
  const body: CanonicalBody = { ...resolved, ...compat, ...(response_format ? { response_format } : {}), messages, tools: clonedTools, tool_choice: plainObject(choice) ? { type: 'function', function: { name: policy.forced as string } } : choice };
  if (payload[RESPONSE_TOOL_IDENTITIES]) body[RESPONSE_TOOL_IDENTITIES] = payload[RESPONSE_TOOL_IDENTITIES];
  if (payload.stream_options !== undefined && payload.stream_options !== null) {
    if (!plainObject(payload.stream_options)) fail('INVALID_STREAM_OPTIONS', 400, 'stream_options');
    keys(payload.stream_options, ['include_usage'], 'stream_options');
    const streamOptions = payload.stream_options as Record<string, unknown>;
    if (streamOptions.include_usage !== undefined) {
      if (!resolved.stream || typeof streamOptions.include_usage !== 'boolean') fail('INVALID_STREAM_OPTIONS', 400, 'stream_options');
      body.stream_options = { include_usage: streamOptions.include_usage as boolean };
    }
  }
  const built = buildCanonicalPrompt(body, undefined, imageCache, policy, imageLimit, nativeSearchMaxPromptBytes, resolvedToolLimits, true); // Validate budgets BEFORE any account reservation.
  body[CANONICAL_PROMPT_CHARS] = built.messages.reduce((sum: number, m: CollectInputMessage) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0);
  body[CANONICAL_IMAGE_COUNT] = built.images.filter((item: CollectedImage) => !item.kind || item.kind === 'image').length;
  Object.defineProperty(body, CANONICAL_BUILT, {
    value: Object.freeze({
      messages: built.messages,
      images: built.images,
      toolCount: built.toolCount,
      nativeSearchMaxPromptBytes: built.nativeSearchMaxPromptBytes,
      toolLimits: resolvedToolLimits ?? PROMPT_TOOL_LIMITS,
      allowAutoModel,
      policy,
    }),
    enumerable: false,
  });
  return body;
}

export interface NormalizedResponsesResult {
  body: CanonicalBody;
  systemPrompt?: string | undefined;
  userPrompt?: string | undefined;
}
export function normalizeResponsesRequest(payload: RequestRecord, { allowAutoModel = false, maxImages = MAX_IMAGES, nativeSearchMaxPromptBytes, toolLimits, includePrompts = true }: { allowAutoModel?: boolean; maxImages?: number | null; nativeSearchMaxPromptBytes?: unknown; toolLimits?: PromptToolLimitsInput | PromptToolLimits | null | undefined; includePrompts?: boolean } = {}): NormalizedResponsesResult {
  const imageLimit = resolveMaxImages(maxImages);
  const resolvedToolLimits = toolLimits === undefined ? undefined : resolvePromptToolLimits(toolLimits);
  const imageCache = createValidatedImageCache();
  keys(payload, ['model', 'input', 'instructions', 'tools', 'tool_choice', 'thinking_level', 'reasoning_effort', 'stream', 'store', 'parallel_tool_calls', 'reasoning', 'include', 'prompt_cache_key', 'client_metadata', 'native_search', 'native_youtube', 'temperature', 'top_p', 'max_output_tokens', 'text', 'user', 'metadata', 'service_tier', 'truncation']);
  requestBudget(payload, { maxImages: imageLimit });
  validateInertOpenAIFields(payload, { responses: true });
  const compat = compatibility(payload, true);
  const resolved = settings(payload, { allowAutoModel });
  const response_format = normalizeResponsesText(payload.text);
  const messages: CanonicalMessage[] = [];
  if (payload.instructions !== undefined && payload.instructions !== null) messages.push({ role: 'system', content: text(payload.instructions) });
  const inputRaw: unknown = typeof payload.input === 'string' ? [{ role: 'user', content: payload.input }] : payload.input;
  if (!Array.isArray(inputRaw) || !inputRaw.length) fail('INPUT_REQUIRED');
  const input = inputRaw as unknown[];
  if (input.length > MAX_MESSAGES) fail('REQUEST_TOO_LARGE', 413, 'input');
  const { tools, choice, callName, identities } = normalizeResponsesTools(payload, resolvedToolLimits);
  const deferredToolImages: CanonicalContentPart[] = [];
  let toolImageSeq = 0;
  const openCalls = new Map<string, { kind: string; name: unknown; namespace: unknown }>();
  const seenCalls = new Set<string>();
  let hasNormalizedInput = false;
  const flushToolImages = (): void => {
    if (deferredToolImages.length) messages.push({ role: 'user', content: deferredToolImages.splice(0) });
  };
  const pushToolOutput = (callId: string, output: unknown): void => {
    if (Array.isArray(output)) {
      const normalized = content(output, { user: true, responses: true, toolOutput: true, prefix: 'input.output', imageCache });
      if (Array.isArray(normalized)) {
        const toolTextParts: string[] = [];
        for (const part of normalized) {
          if (part.type === 'text') {
            toolTextParts.push(part.text);
          } else {
            const label = `[Tool image ${String(++toolImageSeq)} for ${callId}]`;
            toolTextParts.push(toolTextParts.length ? `\n${label}\n` : label);
            deferredToolImages.push({ type: 'text', text: `${label}:` }, part);
          }
        }
        messages.push({ role: 'tool', tool_call_id: callId, content: toolTextParts.join('') });
      } else {
        messages.push({ role: 'tool', tool_call_id: callId, content: normalized });
      }
    } else {
      messages.push({ role: 'tool', tool_call_id: callId, content: text(output) });
    }
  };
  for (const itemRaw of input) {
    if (!plainObject(itemRaw)) fail('INVALID_INPUT_ITEM');
    const item = itemRaw as Record<string, unknown>;
    // Replayed reasoning scratchpad items are validated and stripped transparently
    // without flushing deferred tool images or creating empty assistant messages.
    if (item.type === 'reasoning') {
      validateReasoningItem(item);
      continue;
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      flushToolImages();
      hasNormalizedInput = true;
      let call: CanonicalToolCall;
      if (item.type === 'function_call') {
        keys(item, ['type', 'id', 'status', 'call_id', 'namespace', 'name', 'arguments', 'parsed_arguments', 'caller', 'async'], 'input');
        if (item.parsed_arguments !== undefined && item.parsed_arguments !== null) fail('UNSUPPORTED_PARAMETER', 400, 'input.parsed_arguments');
        validateReplayItemMeta(item, { allowCaller: true, allowAsync: true });
        const callId = id(item.call_id);
        if (seenCalls.has(callId)) fail('INVALID_TOOL_CALL');
        const resolvedName = callName(item.name, item.namespace);
        seenCalls.add(callId);
        openCalls.set(callId, { kind: 'function_call', name: item.name, namespace: item.namespace ?? null });
        call = { id: callId, type: 'function', function: { name: resolvedName, arguments: item.arguments as string } };
      } else {
        keys(item, ['type', 'id', 'status', 'call_id', 'namespace', 'name', 'input', 'caller', 'async'], 'input');
        validateReplayItemMeta(item, { allowCaller: true, allowAsync: true });
        const callId = id(item.call_id);
        if (seenCalls.has(callId)) fail('INVALID_TOOL_CALL');
        const rawInput = text(item.input);
        if (Buffer.byteLength(rawInput, 'utf8') > TOOL_LIMITS.bytes) fail('INVALID_TOOL_ARGUMENTS', 400, 'input.input');
        const wrapped = JSON.stringify({ input: rawInput });
        if (Buffer.byteLength(wrapped, 'utf8') > TOOL_LIMITS.bytes) fail('INVALID_TOOL_ARGUMENTS', 400, 'input.input');
        const resolvedName = callName(item.name, item.namespace);
        seenCalls.add(callId);
        openCalls.set(callId, { kind: 'custom_tool_call', name: item.name, namespace: item.namespace ?? null });
        call = { id: callId, type: 'function', function: { name: resolvedName, arguments: wrapped } };
      }
      const previous = messages.at(-1);
      if (previous?.role === 'assistant') (previous.tool_calls ??= []).push(call);
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      hasNormalizedInput = true;
      const isFunctionOutput = item.type === 'function_call_output';
      keys(
        item,
        isFunctionOutput
          ? ['type', 'id', 'status', 'call_id', 'output', 'caller', 'name', 'namespace']
          : ['type', 'id', 'status', 'call_id', 'output', 'caller'],
        'input',
      );
      validateReplayItemMeta(item, { allowCaller: true });
      if (isFunctionOutput) {
        if (item.name !== undefined && item.name !== null && (typeof item.name !== 'string' || !TOOL_IDENTIFIER_RE.test(item.name))) {
          fail('INVALID_TOOL_RESULT', 400, 'input.name');
        }
        if (item.namespace !== undefined && item.namespace !== null && (typeof item.namespace !== 'string' || !TOOL_IDENTIFIER_RE.test(item.namespace))) {
          fail('INVALID_TOOL_RESULT', 400, 'input.namespace');
        }
      }
      const callId = id(item.call_id);
      const expectedKind = isFunctionOutput ? 'function_call' : 'custom_tool_call';
      const openCall = openCalls.get(callId);
      if (openCall !== undefined && openCall.kind !== expectedKind) fail('INVALID_TOOL_RESULT');
      if (openCall === undefined) {
        // Avoid decoding base64/PNG images on unlinked outputs; normalizeChatRequest will reject
        // the orphan call_id with INVALID_TOOL_RESULT after validating earlier call arguments.
        messages.push({ role: 'tool', tool_call_id: callId, content: '' });
      } else {
        if (isFunctionOutput) {
          if (item.name !== undefined && item.name !== null && item.name !== openCall.name) {
            fail('INVALID_TOOL_RESULT', 400, 'input.name');
          }
          if (item.namespace !== undefined && item.namespace !== null && item.namespace !== openCall.namespace) {
            fail('INVALID_TOOL_RESULT', 400, 'input.namespace');
          }
        }
        openCalls.delete(callId);
        pushToolOutput(callId, item.output);
      }
    } else if (item.type === 'input_text') {
      flushToolImages();
      hasNormalizedInput = true;
      keys(item, ['type', 'text'], 'input'); messages.push({ role: 'user', content: text(item.text) });
    } else if (item.type === 'input_image' || item.type === 'input_file') {
      flushToolImages();
      hasNormalizedInput = true;
      messages.push({ role: 'user', content: content([item], { user: true, responses: true, prefix: 'input', imageCache }) });
    } else if (item.type === undefined || item.type === 'message') {
      flushToolImages();
      hasNormalizedInput = true;
      keys(item, ['type', 'id', 'status', 'role', 'content', 'phase'], 'input');
      validateReplayItemMeta(item);
      if (item.phase !== undefined && item.phase !== null) {
        if (item.role !== 'assistant' || !['commentary', 'final_answer'].includes(item.phase as string)) {
          fail('UNSUPPORTED_PARAMETER', 400, 'input.phase');
        }
      }
      const normalizedContent = content(item.content, { assistant: item.role === 'assistant', user: item.role === 'user', responses: true, prefix: 'input.content', imageCache });
      const previous = messages.at(-1);
      // A single OpenAI Responses turn can interleave assistant commentary messages
      // with parallel tool calls before tool outputs arrive; coalesce assistant text
      // onto the open assistant turn so sibling calls stay in one tool batch.
      if (openCalls.size > 0 && item.role === 'assistant' && previous?.role === 'assistant') {
        if (typeof normalizedContent === 'string' && normalizedContent.length) {
          previous.content = previous.content ? `${previous.content as string}\n${normalizedContent}` : normalizedContent;
        }
      } else {
        messages.push({ role: item.role as string, content: normalizedContent });
      }
    } else {
      fail('UNSUPPORTED_INPUT_TYPE', 400, 'input.type');
    }
  }
  flushToolImages();
  if (!hasNormalizedInput) fail('INPUT_REQUIRED', 400, 'input');
  if (messages.length > MAX_MESSAGES) fail('REQUEST_TOO_LARGE', 413, 'input');
  const inertCompat: Record<string, unknown> = { ...compat };
  delete inertCompat.include;
  const body = normalizeChatRequest({ ...resolved, ...inertCompat, ...(response_format ? { response_format } : {}), messages, tools, tool_choice: choice, [RESPONSE_TOOL_IDENTITIES]: identities }, { allowAutoModel, maxImages: imageLimit, nativeSearchMaxPromptBytes, toolLimits: resolvedToolLimits, _imageCache: imageCache, _responseFormat: response_format });
  if (!includePrompts) return { body };
  const projected = collectImageInputs(body.messages, undefined, imageCache, imageLimit).messages;
  return {
    body,
    systemPrompt: projected.filter((m: CollectInputMessage) => ['system', 'developer'].includes(m.role as string)).map((m: CollectInputMessage) => m.content).join('\n'),
    userPrompt: projected.filter((m: CollectInputMessage) => m.role === 'user').map((m: CollectInputMessage) => m.content).join('\n'),
  };
}


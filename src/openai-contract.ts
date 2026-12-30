/** OpenAI compatibility contract v1: text/images Chat Completions, JSON + SSE.
 * Known sampling controls are advisory and ignored; response_format enforces
 * validated Structured Outputs; other unknown keys remain rejected.
 * Safe Codex metadata is inert; tools use caller-owned protocol.
 * `native_search` is a documented Gemini native opt-in, not OpenAI web_search.
 */
import { plainObject, parseBoundedJson, compileToolPolicy, getCompiledSerializedTools, validateToolCall } from './tool-protocol.ts';
import { normalizeChatResponseFormat } from './gateway/structured-output.ts';
import type { NormalizedResponseFormat } from './gateway/structured-output.ts';
import { MAX_IMAGES, createValidatedImageCache, resolveMaxImages } from './image-input.ts';
import type { ValidatedImageCache } from './image-input.ts';
import { PROMPT_TOOL_LIMITS, resolvePromptToolLimits } from './prompt-tool-schema.ts';
import type { PromptToolLimits, PromptToolLimitsInput } from './prompt-tool-schema.ts';
import { isNativeSearchModeAllowed, isNativeYoutubeModeAllowed, ignoresThinkingInput } from './openai-models.ts';
import { fail, keys, requestBudget, content, requestedModel, settings, compatibility, validateInertOpenAIFields, validateToolCallExtraContent, MAX_MESSAGES, validBoundedChars, strippedText, validateReplayAnnotations, id } from './openai-request-validation.ts';
import { hasControlChars } from './text-guards.ts';
import { stripToolAnnotations, buildCanonicalPrompt } from './openai-canonical-prompt.ts';
import { CANONICAL_BUILT } from './openai-canonical-types.ts';
import type { CanonicalBody, CanonicalMessage, CanonicalToolCall, ChatRequestPayload } from './openai-canonical-types.ts';

export { CANONICAL_BUILT } from './openai-canonical-types.ts';
export type { RequestRecord, ChatRequestPayload, UrlCitationAnnotation, CanonicalContentPart, CanonicalToolCall, CanonicalMessage, CanonicalBuilt, CanonicalBody, ProviderResult, ResponseWriterLike } from './openai-canonical-types.ts';
export { DEFAULT_THINKING_LEVEL, NATIVE_MODELS, MODEL_ALIASES, MODEL_MODES, hasFastAttribution, temporaryChatForMode, SYNCHRONOUS_THINKING_LEVELS, isSynchronousThinkingLevel, MODEL_ATTRIBUTION, ATTRIBUTION_TESTS, requiresAttribution, hasExpectedAttribution, fixedThinkingLevelFor, ignoresThinkingInput, FREE_TIER_MODELS, FREE_TIER_DEFAULT_MODEL, freeTierEffectiveModel, NATIVE_SEARCH_THINKING_LEVELS, NATIVE_YOUTUBE_THINKING_LEVELS, isNativeSearchModeAllowed, isNativeYoutubeModeAllowed, isNativeToolThinkingPromotionAllowed, extractPublicYouTubeVideoId, hasPublicYouTubeUrl, MODEL_SPECS, canonicalModel, REASONING_EFFORT_LEVELS, resolveDefaultThinkingLevel, resolveDefaultThinkingLevelEnv } from './openai-models.ts';
export type { ModelSpec } from './openai-models.ts';
export { PROMPT_MAX_BYTES, DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES, NATIVE_YOUTUBE_PROMPT_MAX_BYTES, resolveNativeSearchMaxPromptBytes, MAX_STRIPPED_REASONING_BYTES, MAX_MESSAGES } from './openai-request-validation.ts';
export { buildToolTailReminder, buildCanonicalPrompt } from './openai-canonical-prompt.ts';
export { toChatAnnotations, writeChatResponse } from './openai-response-writers.ts';

export function normalizeChatRequest(payload: ChatRequestPayload, { allowAutoModel = false, maxImages = MAX_IMAGES, nativeSearchMaxPromptBytes, toolLimits, defaultThinkingLevel, _imageCache, _responseFormat }: { allowAutoModel?: boolean; maxImages?: number | null; nativeSearchMaxPromptBytes?: unknown; toolLimits?: PromptToolLimitsInput | PromptToolLimits | null | undefined; defaultThinkingLevel?: number | undefined; _imageCache?: ValidatedImageCache; _responseFormat?: NormalizedResponseFormat | undefined } = {}): CanonicalBody {
  const imageLimit = resolveMaxImages(maxImages);
  const resolvedToolLimits = toolLimits === undefined ? undefined : resolvePromptToolLimits(toolLimits);
  const imageCache = _imageCache ?? createValidatedImageCache();
  keys(payload, ['model', 'messages', 'tools', 'tool_choice', 'thinking_level', 'reasoning_effort', 'stream', 'stream_options', 'store', 'parallel_tool_calls', 'reasoning', 'include', 'prompt_cache_key', 'client_metadata', 'native_search', 'native_youtube', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'presence_penalty', 'frequency_penalty', 'seed', 'logprobs', 'top_logprobs', 'response_format', 'user', 'metadata', 'stop', 'n', 'service_tier', 'logit_bias', 'verbosity', 'modalities']);
  requestBudget(payload, { maxImages: imageLimit });
  validateInertOpenAIFields(payload);
  const requested = requestedModel(payload);
  const ignoreEffort = typeof requested.alias === 'string' && ignoresThinkingInput(requested.alias, { nativeTool: requested.nativeTool });
  const compat = compatibility(payload, { ignoreEffort });
  const resolved = settings(payload, { allowAutoModel, defaultThinkingLevel });
  const response_format = _responseFormat !== undefined ? _responseFormat : normalizeChatResponseFormat(payload.response_format);
  if (resolved.native_search && resolved.native_youtube) fail('NATIVE_TOOL_CONFLICT');
  if (resolved.native_search || resolved.native_youtube) {
    const prefix = resolved.native_youtube ? 'NATIVE_YOUTUBE' : 'NATIVE_SEARCH';
    const modeAllowed = resolved.native_youtube
      ? isNativeYoutubeModeAllowed(resolved.model, resolved.thinking_level)
      : isNativeSearchModeAllowed(resolved.model, resolved.thinking_level);
    if (!modeAllowed) fail(`UNSUPPORTED_${prefix}_MODE`);
    // Search runs in a temporary chat, where upstream answers with Auto whatever
    // model was named. Run it as Auto so the answer is returned and labelled Auto.
    if (resolved.native_search) resolved.model = 'gemini-auto';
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
      validateReplayAnnotations(message.annotations);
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

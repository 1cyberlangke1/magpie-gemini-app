import type { NormalizedResponseFormat } from './gateway/structured-output.ts';
import type { ToolPolicy, SplitterToolCall } from './tool-protocol.ts';
import type { CollectedImage, CollectInputMessage } from './image-input.ts';
import type { RESPONSE_TOOL_IDENTITIES, ResponsesToolIdentity } from './responses-tool-namespaces.ts';
import type { PromptToolLimits } from './prompt-tool-schema.ts';

export type RequestRecord = Record<string, unknown>;
export type ChatRequestPayload = Record<string, unknown> & { [RESPONSE_TOOL_IDENTITIES]?: Map<string, ResponsesToolIdentity> | undefined };

export const CANONICAL_BUILT = Symbol('canonicalBuilt');
export const CANONICAL_PROMPT_CHARS = Symbol('canonicalPromptChars');
export const CANONICAL_IMAGE_COUNT = Symbol('canonicalImageCount');

export interface UrlCitationAnnotation {
  url: string;
  title: string;
  start_index: number;
  end_index: number;
  [key: string]: unknown;
}
export type CanonicalContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail: string } }
  | { type: 'input_audio'; input_audio: { data: string; format: string } }
  | { type: 'video_url'; video_url: { url: string } }
  | { type: 'file'; file: { file_data: string; filename?: string | undefined } };
export type CanonicalToolCall = SplitterToolCall;
export type CanonicalMessage = {
  role: string;
  content: unknown;
  tool_calls?: CanonicalToolCall[] | undefined;
  tool_call_id?: string | undefined;
  [key: string]: unknown;
};
export interface CanonicalBuilt {
  messages: CollectInputMessage[];
  images: CollectedImage[];
  toolCount: number;
  nativeSearchMaxPromptBytes?: number | undefined;
  toolLimits?: PromptToolLimits | undefined;
  allowAutoModel: boolean;
  policy: ToolPolicy;
}
export type CanonicalBody = {
  model?: string | undefined;
  thinking_level?: number | undefined;
  stream?: boolean | undefined;
  native_search?: boolean | 'auto' | undefined;
  native_youtube?: boolean | undefined;
  messages: CollectInputMessage[];
  tools: unknown[];
  tool_choice?: unknown;
  response_format?: NormalizedResponseFormat | undefined;
  parallel_tool_calls?: boolean | undefined;
  reasoning_effort?: unknown;
  reasoning?: Record<string, unknown> | undefined;
  stream_options?: { include_usage?: boolean | undefined } | undefined;
  [CANONICAL_BUILT]?: CanonicalBuilt | undefined;
  [CANONICAL_PROMPT_CHARS]?: number | undefined;
  [CANONICAL_IMAGE_COUNT]?: number | undefined;
  [RESPONSE_TOOL_IDENTITIES]?: Map<string, ResponsesToolIdentity> | undefined;
  [key: string]: unknown;
};
export interface ProviderResult {
  id: string;
  model: string;
  created?: number | undefined;
  thinkingLevel?: number | null | undefined;
  requestedThinkingLevel?: number | undefined;
  requestedReasoningEffort?: string | undefined;
  ignoredTokenParameters?: readonly string[] | undefined;
  incomplete?: boolean | undefined;
  incompleteDetails?: unknown;
  outputError?: unknown;
  nativeSearch?: unknown;
  nativeYoutube?: unknown;
  reasoning_content?: string | undefined;
  content: string;
  calls: SplitterToolCall[];
  annotations?: UrlCitationAnnotation[] | undefined;
  usage?: Record<string, unknown> | null | undefined;
  parallelToolCalls?: boolean | undefined;
  [RESPONSE_TOOL_IDENTITIES]?: Map<string, ResponsesToolIdentity> | undefined;
  [key: string]: unknown;
}
export interface ResponseWriterLike {
  writeHead(statusCode: number, headers: Record<string, string>): unknown;
  write(chunk: string): unknown;
  end(chunk?: string): unknown;
}
export type ResponsesOutputPart = { type: string; text: string; annotations: UrlCitationAnnotation[]; logprobs: unknown[] };
export type ResponsesOutputItem = {
  id: string;
  type: string;
  status: string;
  role?: string | undefined;
  content?: ResponsesOutputPart[] | undefined;
  arguments?: string | undefined;
  name?: string | undefined;
  [key: string]: unknown;
};


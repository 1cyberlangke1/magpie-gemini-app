// The gateway estimates Chat-shaped usage internally. Responses has different
// required counter names. Preserve the estimate label; do not invent unmeasured
// cache/reasoning breakdowns or expose Chat-only counter names on Responses.
export const CHARS_PER_TOKEN = 3.5;
// Standard Gemini vision tile estimate so base64 image payloads never inflate
// prompt_tokens by hundreds of thousands of bogus text tokens.
export const TOKENS_PER_IMAGE = 258;

export interface EstimateUsageInput {
  promptChars?: number;
  imageCount?: number;
  outputBytes?: number;
  cachedPromptChars?: number;
}
export type EstimateUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
  estimated: true;
}
export interface ResponsesUsage {
  input_tokens: unknown;
  output_tokens: unknown;
  total_tokens: unknown;
  estimated?: true;
  input_tokens_details?: unknown;
  output_tokens_details?: unknown;
}

export function measurePromptImagePayload(body: unknown): { imageCount: number; imageUrlChars: number } {
  let imageCount = 0;
  let imageUrlChars = 0;
  const scanParts = (parts: unknown): void => {
    if (!Array.isArray(parts)) return;
    for (const partRaw of parts as unknown[]) {
      if (!partRaw || typeof partRaw !== 'object') continue;
      const part = partRaw as Record<string, unknown>;
      const imageUrl = part.image_url as Record<string, unknown> | string | undefined;
      if (part.type === 'image_url' && imageUrl && typeof imageUrl === 'object' && typeof imageUrl.url === 'string') {
        imageCount++;
        imageUrlChars += imageUrl.url.length;
      } else if (part.type === 'input_image' && typeof imageUrl === 'string') {
        imageCount++;
        imageUrlChars += imageUrl.length;
      }
    }
  };
  const root = body as Record<string, unknown> | null | undefined;
  if (Array.isArray(root?.messages)) {
    for (const messageRaw of root.messages as unknown[]) scanParts((messageRaw as Record<string, unknown> | null)?.content);
  }
  if (Array.isArray(root?.input)) {
    for (const itemRaw of root.input as unknown[]) {
      const item = itemRaw as Record<string, unknown> | null;
      if (item?.type === 'input_image' && typeof item.image_url === 'string') {
        imageCount++;
        imageUrlChars += item.image_url.length;
      } else {
        scanParts(item?.content);
        scanParts(item?.output);
      }
    }
  }
  return { imageCount, imageUrlChars };
}

export function estimateUsage({ promptChars = 0, imageCount = 0, outputBytes = 0, cachedPromptChars = 0 }: EstimateUsageInput = {}): EstimateUsage {
  const safePrompt = Number.isFinite(promptChars) && promptChars > 0 ? promptChars : 0;
  const safeImages = Number.isInteger(imageCount) && imageCount > 0 ? imageCount : 0;
  const safeOutput = Number.isFinite(outputBytes) && outputBytes > 0 ? outputBytes : 0;
  const safeCached = Number.isFinite(cachedPromptChars) && cachedPromptChars > 0 ? cachedPromptChars : 0;
  const prompt = Math.ceil(safePrompt / CHARS_PER_TOKEN) + safeImages * TOKENS_PER_IMAGE;
  const completion = Math.ceil(safeOutput / CHARS_PER_TOKEN);
  const cachedTokens = safeCached > 0 ? Math.min(prompt, Math.floor(safeCached / CHARS_PER_TOKEN)) : 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
    estimated: true,
  };
}

export function toResponsesUsage(usage: Record<string, unknown> | null | undefined): ResponsesUsage | null {
  if (usage == null) return null;
  const inputDetails: unknown = usage.input_tokens_details ?? (usage.prompt_tokens_details ? { ...(usage.prompt_tokens_details as Record<string, unknown>) } : null);
  return {
    input_tokens: usage.input_tokens ?? usage.prompt_tokens,
    output_tokens: usage.output_tokens ?? usage.completion_tokens,
    total_tokens: usage.total_tokens,
    ...(usage.estimated === true ? { estimated: true } : {}),
    ...(inputDetails != null ? { input_tokens_details: inputDetails } : {}),
    ...(usage.output_tokens_details != null ? { output_tokens_details: usage.output_tokens_details } : {}),
  };
}

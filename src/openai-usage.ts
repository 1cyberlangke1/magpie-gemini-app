export const CHARS_PER_TOKEN = 3.5;
// Standard Gemini vision tile estimate so base64 image payloads never inflate
// prompt_tokens by hundreds of thousands of bogus text tokens.
export const TOKENS_PER_IMAGE = 258;

export interface EstimateUsageInput {
  promptChars?: number;
  imageCount?: number;
  outputBytes?: number;
  cachedPromptChars?: number;
  cachedImageCount?: number;
}
export type EstimateUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
  estimated: true;
}

export function measurePromptImagePayload(body: unknown): { imageCount: number; imageUrlChars: number } {
  let imageCount = 0;
  let imageUrlChars = 0;
  const root = body as Record<string, unknown> | null | undefined;
  if (Array.isArray(root?.messages)) {
    for (const messageRaw of root.messages as unknown[]) {
      const parts = (messageRaw as Record<string, unknown> | null)?.content;
      if (!Array.isArray(parts)) continue;
      for (const partRaw of parts as unknown[]) {
        if (!partRaw || typeof partRaw !== 'object') continue;
        const part = partRaw as Record<string, unknown>;
        const imageUrl = part.image_url as Record<string, unknown> | undefined;
        if (part.type === 'image_url' && imageUrl && typeof imageUrl === 'object' && typeof imageUrl.url === 'string') {
          imageCount++;
          imageUrlChars += Buffer.byteLength(imageUrl.url, 'utf8');
        }
      }
    }
  }
  return { imageCount, imageUrlChars };
}

export function estimateUsage({
  promptChars = 0,
  imageCount = 0,
  outputBytes = 0,
  cachedPromptChars = 0,
  cachedImageCount = 0,
}: EstimateUsageInput = {}): EstimateUsage {
  const safePrompt = Number.isFinite(promptChars) && promptChars > 0 ? promptChars : 0;
  const safeImages = Number.isInteger(imageCount) && imageCount > 0 ? imageCount : 0;
  const safeOutput = Number.isFinite(outputBytes) && outputBytes > 0 ? outputBytes : 0;
  const safeCached = Number.isFinite(cachedPromptChars) && cachedPromptChars > 0
    ? Math.min(safePrompt, cachedPromptChars)
    : 0;
  const safeCachedImages = Number.isInteger(cachedImageCount) && cachedImageCount > 0
    ? Math.min(safeImages, cachedImageCount)
    : 0;
  const promptTextTokens = Math.ceil(safePrompt / CHARS_PER_TOKEN);
  const prompt = promptTextTokens + safeImages * TOKENS_PER_IMAGE;
  const completion = Math.ceil(safeOutput / CHARS_PER_TOKEN);
  const uncachedChars = Math.max(0, safePrompt - safeCached);
  const uncachedTextTokens = uncachedChars > 0 ? Math.ceil(uncachedChars / CHARS_PER_TOKEN) : 0;
  const cachedTextTokens = safeCached > 0
    ? Math.min(Math.floor(safeCached / CHARS_PER_TOKEN), Math.max(0, promptTextTokens - uncachedTextTokens))
    : 0;
  const cachedTokens = Math.min(prompt, cachedTextTokens + safeCachedImages * TOKENS_PER_IMAGE);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
    estimated: true,
  };
}

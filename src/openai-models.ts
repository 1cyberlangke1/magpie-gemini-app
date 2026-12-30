
export const NATIVE_MODELS: readonly string[] = Object.freeze(['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
// Resolve retired IDs before routing, caching and verification. One published ID per wire mode.
export const MODEL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'gemini-argon': 'gemini-neon',
  'gemini-hydrogen': 'gemini-helium',
  'gemini-helium-low': 'gemini-auto',
  'gemini-flash-lite': 'gemini-auto',
});
// Native ModeCategory wire values: PRO=3 (Gemini 4 Neon), ULTRA=8 (Gemini 4 Carbon, eligible Google AI Pro / Ultra accounts), FAST=1 (Hydrogen/Helium); 6 is the wire Auto mode.
export const MODEL_MODES: Readonly<Record<string, number>> = Object.freeze({ 'gemini-neon': 3, 'gemini-carbon': 8, 'gemini-helium': 1 });
// FAST (mode 1) has shipped under both identities during the Helium rollout.
export const hasFastAttribution = (value: unknown): boolean => typeof value === 'string' && /\b(?:hydrogen|helium)\b/i.test(value);
// Robin `ClientGenerateRequest` field 31 (`isTemporaryChat = 1`) makes upstream resolve every turn
// as Auto (mode category 6) and ignore the requested mode, so temporary chat is only valid for
// Auto-equivalent requests (omitted/smart-selected mode or mode 6). Explicit modes must persist.
const TEMPORARY_CHAT_MODES: readonly number[] = Object.freeze([6]);
export function temporaryChatForMode(modeCategory: number | null | undefined): boolean {
  return modeCategory === null || modeCategory === undefined || TEMPORARY_CHAT_MODES.includes(modeCategory);
}
export const SYNCHRONOUS_THINKING_LEVELS: readonly number[] = Object.freeze([0, 1, 2, 4]);
export function isSynchronousThinkingLevel(level: unknown): level is number {
  return Number.isSafeInteger(level) && SYNCHRONOUS_THINKING_LEVELS.includes(level as number);
}
export const NATIVE_SEARCH_THINKING_LEVELS: Readonly<Record<string, readonly number[]>> = Object.freeze({
  'gemini-auto': SYNCHRONOUS_THINKING_LEVELS,
  'gemini-neon': SYNCHRONOUS_THINKING_LEVELS,
  'gemini-helium': SYNCHRONOUS_THINKING_LEVELS,
});
export const NATIVE_YOUTUBE_THINKING_LEVELS: Readonly<Record<string, readonly number[]>> = Object.freeze({
  'gemini-neon': Object.freeze([2, 4]),
  'gemini-helium': SYNCHRONOUS_THINKING_LEVELS,
});
export function isNativeSearchModeAllowed(model: unknown, thinkingLevel: unknown): boolean {
  return typeof model === 'string' && Object.hasOwn(NATIVE_SEARCH_THINKING_LEVELS, model) && (NATIVE_SEARCH_THINKING_LEVELS[model]?.includes(thinkingLevel as number) ?? false);
}
export function isNativeYoutubeModeAllowed(model: unknown, thinkingLevel: unknown): boolean {
  return typeof model === 'string' && Object.hasOwn(NATIVE_YOUTUBE_THINKING_LEVELS, model) && (NATIVE_YOUTUBE_THINKING_LEVELS[model]?.includes(thinkingLevel as number) ?? false);
}
export function isNativeToolThinkingPromotionAllowed(toolMode: unknown, model: unknown, thinkingLevel: unknown): boolean {
  if (thinkingLevel !== 0) return false;
  if (toolMode === 'youtube_tool') return model === 'gemini-helium';
  if (toolMode === 'google') return model === 'gemini-helium' || model === 'gemini-neon';
  return false;
}
const PUBLIC_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);
const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export function extractPublicYouTubeVideoId(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) return null;
  let u: URL;
  try { u = new URL(rawUrl.trim()); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (!PUBLIC_YOUTUBE_HOSTS.has(host)) return null;
  if (host === 'youtu.be') {
    const shortMatch = /^\/([A-Za-z0-9_-]{11})\/?$/.exec(u.pathname);
    return shortMatch ? shortMatch[1] ?? null : null;
  }
  if (u.pathname === '/watch') {
    const id = u.searchParams.get('v');
    return id && YOUTUBE_VIDEO_ID_RE.test(id) ? id : null;
  }
  const m = /^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})\/?$/.exec(u.pathname);
  return m ? m[1] ?? null : null;
}
export function hasPublicYouTubeUrl(text: unknown): boolean {
  if (typeof text !== 'string' || !text) return false;
  const matches = text.match(/https?:\/\/[^\s<>"'`()[\]{}\u0080-\uffff]+/gi);
  if (!matches) return false;
  for (const token of matches) {
    let end = token.length;
    while (end > 0 && '.,;:!?'.includes(token[end - 1] ?? '')) end--;
    const cleaned = end === token.length ? token : token.slice(0, end);
    if (extractPublicYouTubeVideoId(cleaned)) return true;
  }
  return false;
}
export interface ModelSpec {
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  advertiseContextWindow: boolean;
  fixedThinkingLevel?: number | undefined;
  providerStateKey?: string | undefined;
}
// Shared model metadata source of truth across Gateway (/v1/models), Pi, and OpenClaw.
export const MODEL_SPECS: Readonly<Record<string, ModelSpec>> = Object.freeze({
  'gemini-neon': Object.freeze({ name: 'Gemini Neon', contextWindow: 256000, maxTokens: 16384, reasoning: true, advertiseContextWindow: true }),
  // Same advisory window as Neon (same app path); not measured with a needle test for Carbon.
  'gemini-carbon': Object.freeze({ name: 'Gemini Carbon', contextWindow: 256000, maxTokens: 16384, reasoning: true, advertiseContextWindow: true }),
  'gemini-helium': Object.freeze({ name: 'Gemini Helium', contextWindow: 256000, maxTokens: 16384, reasoning: true, advertiseContextWindow: true }),
  'gemini-auto': Object.freeze({ name: 'Gemini Auto', contextWindow: 128000, maxTokens: 8192, reasoning: false, advertiseContextWindow: false }),
});
export function canonicalModel(model: unknown): string {
  if (typeof model !== 'string') return model as string;
  const stripped = model.startsWith('models/') ? model.slice(7) : model;
  return Object.hasOwn(MODEL_ALIASES, stripped) ? MODEL_ALIASES[stripped] as string : stripped;
}
export type AttributionKind = 'neon' | 'carbon' | 'fast';
export const MODEL_ATTRIBUTION: Readonly<Record<string, AttributionKind>> = Object.freeze({
  'gemini-neon': 'neon',
  'gemini-carbon': 'carbon',
  'gemini-helium': 'fast',
});
export const ATTRIBUTION_TESTS: Readonly<Record<AttributionKind, (value: unknown) => boolean>> = Object.freeze({
  neon: (value: unknown): boolean => typeof value === 'string' && /\bneon\b/i.test(value),
  carbon: (value: unknown): boolean => typeof value === 'string' && /\bcarbon\b/i.test(value),
  fast: hasFastAttribution,
});
export const requiresAttribution = (model: unknown): boolean => typeof model === 'string' && Object.hasOwn(MODEL_ATTRIBUTION, model);
export const hasExpectedAttribution = (model: unknown, value: unknown): boolean => {
  if (!requiresAttribution(model)) return true;
  const kind = MODEL_ATTRIBUTION[model as string];
  return kind === undefined ? true : ATTRIBUTION_TESTS[kind](value);
};
export function fixedThinkingLevelFor(model: unknown): number | null {
  if (typeof model !== 'string' || !Object.hasOwn(MODEL_SPECS, model)) return null;
  return MODEL_SPECS[model]?.fixedThinkingLevel ?? null;
}
// Fixed-level models have no caller-facing thinking control, and Auto smart selection sends no
// thinking level at all: caller thinking inputs are ignored (stripped) instead of rejected.
// Native tool modes (search/YouTube) keep strict input validation, including for Auto search.
export function ignoresThinkingInput(model: unknown, { nativeTool = false }: { nativeTool?: boolean } = {}): boolean {
  return fixedThinkingLevelFor(model) !== null || (model === 'gemini-auto' && !nativeTool);
}
// Free-tier accounts may select only these published IDs; other free requests resolve to the default.
export const FREE_TIER_MODELS: readonly string[] = Object.freeze(['gemini-auto']);
export const FREE_TIER_DEFAULT_MODEL = 'gemini-auto';
export function freeTierEffectiveModel(model: unknown): string {
  return typeof model === 'string' && FREE_TIER_MODELS.includes(model) ? model : FREE_TIER_DEFAULT_MODEL;
}
// Ordinary effort hints must never opt into native asynchronous Deep Think (3).
// Robin's synchronous ThinkingLevel enum is non-linear: 0=off/minimal, 1=low,
// 4=medium (verified across Helium/Neon/Carbon), 2=high (normal-turn default).
// Robin does not currently expose a synchronous xhigh level (tested values 5-7
// silently downgrade to 1/low upstream), so xhigh stays on the highest synchronous level (2).
export const DEFAULT_THINKING_LEVEL = 2;
export const REASONING_EFFORT_LEVELS: Readonly<Record<string, number>> = Object.freeze({ none: 0, minimal: 0, low: 1, medium: 4, high: 2, xhigh: 2 });
export function resolveDefaultThinkingLevel(
  value: unknown = process.env.GEMINI_DEFAULT_REASONING_EFFORT,
  { fallback = DEFAULT_THINKING_LEVEL }: { fallback?: number } = {},
): number {
  const safeFallback = isSynchronousThinkingLevel(fallback) ? fallback : DEFAULT_THINKING_LEVEL;
  if (value === undefined || value === null) return safeFallback;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return safeFallback;
    if (normalized === 'off') return 0;
    if (Object.hasOwn(REASONING_EFFORT_LEVELS, normalized)) return REASONING_EFFORT_LEVELS[normalized] as number;
  }
  return safeFallback;
}
export function resolveDefaultThinkingLevelEnv(
  env: NodeJS.ProcessEnv | null | undefined = process.env,
  explicit?: unknown,
): number {
  if (isSynchronousThinkingLevel(explicit)) return explicit;
  if (typeof explicit === 'string' && explicit.trim()) {
    const parsedExplicit = resolveDefaultThinkingLevel(explicit, { fallback: -1 });
    if (isSynchronousThinkingLevel(parsedExplicit)) return parsedExplicit;
  }
  return resolveDefaultThinkingLevel(env?.GEMINI_DEFAULT_REASONING_EFFORT);
}

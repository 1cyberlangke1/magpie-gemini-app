import { protocolError } from './tool-protocol.ts';

const fail = (code: string, status: number = 400, param: string | null = null): never => { throw protocolError(code, status, param); };
export const NATIVE_MODELS: readonly string[] = Object.freeze(['gemini-neon', 'gemini-carbon', 'gemini-hydrogen', 'gemini-flash-lite']);
// Temporary compatibility alias while clients migrate from retired gemini-argon to gemini-neon (mode 3). Mode 8 is no longer Argon: it is Gemini 4 Carbon.
export const MODEL_ALIASES: Readonly<Record<string, string>> = Object.freeze({ 'gemini-argon': 'gemini-neon' });
// Native ModeCategory wire values: PRO=3 (Gemini 4 Neon), ULTRA=8 (Gemini 4 Carbon, eligible Google AI Pro / Ultra accounts), FAST=1 (Gemini 4 Hydrogen), FLASH_LITE=6. Never auto/Plus.
export const MODEL_MODES: Readonly<Record<string, number>> = Object.freeze({ 'gemini-neon': 3, 'gemini-carbon': 8, 'gemini-hydrogen': 1, 'gemini-flash-lite': 6 });
export const NATIVE_SEARCH_THINKING_LEVELS: Readonly<Record<string, readonly number[]>> = Object.freeze({
  'gemini-neon': Object.freeze([0, 1, 2]),
  'gemini-hydrogen': Object.freeze([0, 1, 2]),
});
export const NATIVE_YOUTUBE_THINKING_LEVELS: Readonly<Record<string, readonly number[]>> = Object.freeze({
  'gemini-neon': Object.freeze([2]),
  'gemini-hydrogen': Object.freeze([0, 1, 2]),
});
export function isNativeSearchModeAllowed(model: unknown, thinkingLevel: unknown): boolean {
  return typeof model === 'string' && Object.hasOwn(NATIVE_SEARCH_THINKING_LEVELS, model) && (NATIVE_SEARCH_THINKING_LEVELS[model]?.includes(thinkingLevel as number) ?? false);
}
export function isNativeYoutubeModeAllowed(model: unknown, thinkingLevel: unknown): boolean {
  return typeof model === 'string' && Object.hasOwn(NATIVE_YOUTUBE_THINKING_LEVELS, model) && (NATIVE_YOUTUBE_THINKING_LEVELS[model]?.includes(thinkingLevel as number) ?? false);
}
export function isNativeToolThinkingPromotionAllowed(toolMode: unknown, model: unknown, thinkingLevel: unknown): boolean {
  if (thinkingLevel !== 0) return false;
  if (toolMode === 'youtube_tool') return model === 'gemini-hydrogen';
  if (toolMode === 'google') return model === 'gemini-hydrogen' || model === 'gemini-neon';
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
export function normalizePublicYouTubeUrl(rawUrl: unknown): string {
  const id = extractPublicYouTubeVideoId(rawUrl);
  if (!id) return fail('INVALID_YOUTUBE_URL', 400, 'url');
  return `https://www.youtube.com/watch?v=${id}`;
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
}
// Shared model metadata source of truth across Gateway (/v1/models), Pi, and OpenClaw.
export const MODEL_SPECS: Readonly<Record<string, ModelSpec>> = Object.freeze({
  'gemini-neon': Object.freeze({ name: 'Gemini Neon', contextWindow: 256000, maxTokens: 16384, reasoning: true, advertiseContextWindow: true }),
  // Same advisory window as Neon (same app path); not measured with a needle test for Carbon.
  'gemini-carbon': Object.freeze({ name: 'Gemini Carbon', contextWindow: 256000, maxTokens: 16384, reasoning: true, advertiseContextWindow: true }),
  'gemini-hydrogen': Object.freeze({ name: 'Gemini Hydrogen', contextWindow: 256000, maxTokens: 16384, reasoning: true, advertiseContextWindow: true }),
  'gemini-flash-lite': Object.freeze({ name: 'Gemini Flash Lite', contextWindow: 128000, maxTokens: 8192, reasoning: true, advertiseContextWindow: false }),
  'gemini-auto': Object.freeze({ name: 'Gemini Auto', contextWindow: 128000, maxTokens: 8192, reasoning: false, advertiseContextWindow: false }),
});
export function canonicalModel(model: unknown): string {
  if (typeof model !== 'string') return model as string;
  const stripped = model.startsWith('models/') ? model.slice(7) : model;
  return Object.hasOwn(MODEL_ALIASES, stripped) ? MODEL_ALIASES[stripped] as string : stripped;
}
// Ordinary effort hints must never opt into native asynchronous Deep Think (3).
// Extended thinking (2) is the existing normal-turn default, not an ordered scale.
export const REASONING_EFFORT_LEVELS: Readonly<Record<string, number>> = Object.freeze({ none: 0, minimal: 0, low: 1, medium: 2, high: 2, xhigh: 2 });

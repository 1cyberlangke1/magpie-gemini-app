/** Shared classification and per-surface follow-up guidance for upstream
 * native-tool rejections (UNSUPPORTED_NATIVE_TOOL_REPORT / EVENT).
 */

export const UNSUPPORTED_NATIVE_TOOL_CODES: ReadonlySet<string> = Object.freeze(
  new Set(['UNSUPPORTED_NATIVE_TOOL_REPORT', 'UNSUPPORTED_NATIVE_TOOL_EVENT']),
);

export function isUnsupportedNativeToolCode(code: unknown): boolean {
  return typeof code === 'string' && UNSUPPORTED_NATIVE_TOOL_CODES.has(code);
}

const TEXT_CHAT_BASE =
  'Gemini tried to run a built-in native tool (such as image, music, video, or code execution), which is disabled in text chat. Do not retry the same prompt.';
const TEXT_REPHRASE_GUIDANCE =
  'For text or code output, specify the format explicitly (e.g. a text description, SVG code, or ASCII art).';
const DEDICATED_TOOL_REJECTION_GUIDANCE =
  'Gemini returned an unexpected built-in tool operation for this dedicated tool request. This turn was stopped. Do not retry unchanged.';

const SURFACE_MEDIA_FOLLOWUP: Readonly<Record<string, string>> = Object.freeze({
  gateway:
    'To generate actual media, use POST /v1/images/generations, /v1/music/generations, or /v1/videos/generations.',
  mcp:
    'To generate actual media, call gemini_generate_image, gemini_generate_music, or gemini_generate_video.',
  opencode:
    'To generate actual media, call the gemini_generate_image, gemini_generate_music, or gemini_generate_video tool.',
});

export function formatUnsupportedNativeToolGuidance(
  surface: string,
  { nativeToolTurn = false }: { nativeToolTurn?: boolean | undefined } = {},
): string {
  if (nativeToolTurn) {
    return DEDICATED_TOOL_REJECTION_GUIDANCE;
  }
  const followup = SURFACE_MEDIA_FOLLOWUP[surface] ?? SURFACE_MEDIA_FOLLOWUP.gateway ?? '';
  return `${TEXT_CHAT_BASE} ${TEXT_REPHRASE_GUIDANCE} ${followup}`;
}

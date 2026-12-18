/** Caller-owned native initial request wire encoder. Pure protobuf conversion;
 * zero executor, authentication, network or desktop-app I/O.
 */
import crypto from 'node:crypto';
import { lengthDelimited as m, varintField as v, varint as unsignedVarint, MAX_MESSAGE_BYTES } from './protobuf.ts';
import { buildClientGenerate, buildRequestMetadata, attachmentKindForMime, MUSIC_DESKTOP_CAPABILITIES, NATIVE_VERSION, isWellFormedString, type ClientGenerateIdentifiers, type NativeImageAttachmentInput, type RequestMetadataOptions } from './robin-current.ts';
export const TOOL_LIMITS = Object.freeze({ tools: 64, calls: 32, depth: 16, nodes: 4096, bytes: 256 * 1024, frameBytes: 1024 * 1024 });
// The proven Mac client locks BOTH the Argon mode and the deep-thinking level on
// every request. Sending mode alone was a fidelity gap, not a deliberate choice.
const ARGON_MODE_CATEGORY = 8;
const ARGON_THINKING_LEVEL = 2;
export class ConsumerToolError extends Error {
  code: string;
  status: number;
  constructor(code: string, status = 400) { super('Native consumer tool bridge request failed'); this.name = 'ConsumerToolError'; this.code = code; this.status = status; }
}
export function rejectTool(code: string, status = 400): never { throw new ConsumerToolError(code, status); }
const cat = (...parts: readonly Buffer[]): Buffer => Buffer.concat(parts);
const object = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
function string(value: unknown, max = TOOL_LIMITS.bytes, empty = true): string {
  if (typeof value !== 'string' || (!empty && !value.length) || Buffer.byteLength(value) > max || !isWellFormedString(value) || value.charCodeAt(0) === 0xfeff) rejectTool('INVALID_TOOL_STRING');
  return value;
}
function sequence(value: unknown): Buffer {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 0x7fffffff) rejectTool('INVALID_TURN_SEQUENCE');
  return v(1, value as number);
}
export interface ConsumerToolInitialOptions {
  userText?: string | undefined;
  userTextBytes?: Buffer | undefined;
  images?: readonly NativeImageAttachmentInput[] | undefined;
  systemText?: string | undefined;
  turnSequence?: number | undefined;
  clientMetadata?: RequestMetadataOptions | undefined;
  identifiers?: ClientGenerateIdentifiers | undefined;
  continuation?: Buffer | undefined;
  modeCategory?: number | null | undefined;
  thinkingLevel?: number | null | undefined;
  temporaryChat?: boolean | undefined;
  allowNativeTools?: boolean | undefined;
  nativeToolMode?: string | null | undefined;
  smartModelSelection?: boolean | undefined;
  videoAspectRatio?: string | undefined;
  videoFormat?: string | undefined;
}

export function buildConsumerToolInitial({ userText, userTextBytes, images = [], systemText, turnSequence = 1, clientMetadata, identifiers, continuation, modeCategory, thinkingLevel = ARGON_THINKING_LEVEL, temporaryChat = true, allowNativeTools = false, nativeToolMode = null, smartModelSelection = false, videoAspectRatio = '16:9', videoFormat = 'mp4' }: ConsumerToolInitialOptions = {}, { maxInputBytes = TOOL_LIMITS.bytes }: { maxInputBytes?: number | undefined } = {}): Buffer {
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || maxInputBytes > MAX_MESSAGE_BYTES) rejectTool('INVALID_NATIVE_INPUT_LIMIT');
  if (userTextBytes !== undefined) {
    if (typeof userText !== 'string' || !Buffer.isBuffer(userTextBytes) || userTextBytes.length > maxInputBytes || !isWellFormedString(userText) || userText.charCodeAt(0) === 0xfeff) rejectTool('INVALID_TOOL_STRING');
  } else {
    string(userText, maxInputBytes);
  }
  if (systemText !== undefined) string(systemText);
  if (typeof allowNativeTools !== 'boolean') rejectTool('INVALID_NATIVE_TOOLS_PERMISSION');
  if (nativeToolMode !== null && nativeToolMode !== 'google' && nativeToolMode !== 'youtube_tool' && nativeToolMode !== 'image_generation' && nativeToolMode !== 'music_generation' && nativeToolMode !== 'video_generation') rejectTool('INVALID_NATIVE_TOOL_MODE');
  if (nativeToolMode !== null && !allowNativeTools) rejectTool('INVALID_NATIVE_TOOL_MODE');
  if (typeof smartModelSelection !== 'boolean') rejectTool('INVALID_SMART_MODEL_SELECTION');
  if (allowNativeTools) {
    if (!Array.isArray(images)) rejectTool('NATIVE_SEARCH_MEDIA_UNSUPPORTED');
    const imageList: readonly unknown[] = images;
    if (imageList.length) {
      if (nativeToolMode !== 'google' && nativeToolMode !== 'image_generation' && nativeToolMode !== 'video_generation') {
        rejectTool(
          nativeToolMode === 'youtube_tool'
            ? 'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED'
            : nativeToolMode === 'music_generation'
              ? 'NATIVE_MUSIC_GENERATION_MEDIA_UNSUPPORTED'
              : 'NATIVE_SEARCH_IMAGES_UNSUPPORTED',
        );
      }
      if (imageList.some(img => !object(img) || attachmentKindForMime(img.mimeType) !== 'image')) {
        rejectTool(
          nativeToolMode === 'image_generation'
            ? 'NATIVE_IMAGE_GENERATION_MEDIA_UNSUPPORTED'
            : nativeToolMode === 'video_generation'
              ? 'NATIVE_VIDEO_GENERATION_MEDIA_UNSUPPORTED'
              : 'NATIVE_SEARCH_MEDIA_UNSUPPORTED',
        );
      }
    }
  }
  const imageGenerationCapabilities = nativeToolMode === 'image_generation';
  const musicGenerationCapabilities = nativeToolMode === 'music_generation';
  const videoGenerationCapabilities = nativeToolMode === 'video_generation';
  const metadata: RequestMetadataOptions = { ...(clientMetadata ?? { clientType: 21, languageCode: 'en', interfaceLanguageCode: 'en', clientVersion: NATIVE_VERSION, clientInstanceId: crypto.randomUUID(), triggerType: 1, uiSource: 1 }), imageGenerationCapabilities, musicGenerationCapabilities, videoGenerationCapabilities };
  const omitThinking = smartModelSelection && thinkingLevel === null;
  if (!omitThinking && (thinkingLevel === null || !Number.isSafeInteger(thinkingLevel) || thinkingLevel < 0 || thinkingLevel > 4)) rejectTool('INVALID_THINKING_LEVEL');
  if (typeof temporaryChat !== 'boolean') rejectTool('INVALID_TEMPORARY_CHAT');
  const disableNativeTools = !allowNativeTools;
  const base = buildClientGenerate({ userText, ...(userTextBytes !== undefined ? { userTextBytes } : {}), images, systemText, identifiers, clientMetadata: metadata, temporaryChat, smartModelSelection, disableNativeTools, generateMessageTree: imageGenerationCapabilities || musicGenerationCapabilities || videoGenerationCapabilities, musicGeneration: musicGenerationCapabilities, videoGeneration: videoGenerationCapabilities, videoAspectRatio, videoFormat });
  const musicDesktopInfo = musicGenerationCapabilities ? m(3, m(7, Buffer.concat(MUSIC_DESKTOP_CAPABILITIES.map(unsignedVarint)))) : null;
  const omitMode = smartModelSelection && (modeCategory === undefined || modeCategory === null);
  const requestedMode = omitMode ? null : (modeCategory === undefined ? ARGON_MODE_CATEGORY : modeCategory);
  if (!omitMode && (requestedMode === null || !Number.isSafeInteger(requestedMode) || requestedMode < 0 || requestedMode > 255)) rejectTool('INVALID_MODE_CATEGORY');
  const template = cat(base, ...(omitMode ? [] : [v(47, requestedMode as number)]), ...(omitThinking ? [] : [v(48, thinkingLevel as number)]), ...(musicDesktopInfo ? [m(51, musicDesktopInfo)] : []));
  if (continuation !== undefined && !Buffer.isBuffer(continuation)) rejectTool('INVALID_OWN_CONTINUATION');
  const initial = cat(m(1, buildRequestMetadata(metadata)), ...(continuation === undefined ? [] : [m(6, continuation)]), m(1001, m(1, template)), m(1004, Buffer.alloc(0)));
  return cat(sequence(turnSequence), m(1000, initial));
}

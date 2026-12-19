/** Pure Veo video-generation wire helpers:
 * - ClientGetConversationTurnRequest builder (/assistant.mobile.robin.RobinService/GetConversationTurn)
 * - VideoGenerationBlock (MessageNode field 38) response decoder for ProcessQuery & GetConversationTurn
 * Kept separate from robin-current.mjs so chat-only extension packages (Pi, OpenClaw, OpenCode)
 * stay compact without bundling unused Veo polling/response codecs.
 */
import { lengthDelimited as message, varintField, MAX_MESSAGE_BYTES, type ProtoField } from './protobuf.ts';
import {
  buildRequestMetadata,
  inspectNativeToolReports,
  createStrictReader,
  decodeDurationMs,
  isPositiveSafeInt,
  optionalScalar,
  optionalString,
  stringField,
  type RequestMetadataOptions,
} from './robin-current.ts';

export const VIDEO_ERROR_TYPES: Readonly<Record<number, string>> = Object.freeze({
  0: 'UNSPECIFIED',
  1: 'FIRST_PARTY_ERROR',
  2: 'UNSAFE_QUERY_FOR_VIDEO_GEN',
  3: 'UNSAFE_VIDEO_GENERATED',
  4: 'STORAGE_ERROR',
  5: 'OUT_OF_QUOTA',
  6: 'GENERATION_CANCELED',
});

const string = (number: number, value: unknown): Buffer => stringField(number, value, true);

/** Build ClientGetConversationTurnRequest for polling async video generation turns
 * via /assistant.mobile.robin.RobinService/GetConversationTurn.
 */
export interface GetConversationTurnRequestOptions {
  conversationId?: string | undefined;
  requestId?: string | undefined;
  responseId?: string | undefined;
  clientMetadata?: RequestMetadataOptions | undefined;
  generateMessageTree?: boolean | undefined;
  temporaryChat?: boolean | undefined;
}

export function buildGetConversationTurnRequest({
  conversationId,
  requestId,
  responseId,
  clientMetadata,
  generateMessageTree = true,
  temporaryChat = false,
}: GetConversationTurnRequestOptions = {}): Buffer {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    throw new TypeError('conversationId is required');
  }
  if (typeof requestId !== 'string' || !requestId.trim()) {
    throw new TypeError('requestId is required');
  }
  const fields: Buffer[] = [string(1, conversationId.trim()), string(2, requestId.trim())];
  if (typeof responseId === 'string' && responseId.trim()) {
    fields.push(string(3, responseId.trim()));
  }
  if (generateMessageTree) {
    fields.push(message(4, varintField(1, 1)));
  }
  if (clientMetadata !== undefined) {
    fields.push(message(6, buildRequestMetadata(clientMetadata)));
  }
  if (temporaryChat) {
    fields.push(varintField(8, 1));
  }
  const output = Buffer.concat(fields);
  if (output.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds budget');
  return output;
}

/** Extract Veo video and animated GIF blocks from ClientGenerateResponse (or ConversationTurn.response)
 * -> ModelResponse (field 1) -> message_tree (field 5) -> MessageNode (field 1):
 *   - field 38: VideoGenerationBlock -> GeneratedVideo (field 1):
 *     - field 1: video_available (1: serving_url, 2: thumbnail_url, 3: video_metadata, 4: generated_video_metadata, 9: animated_image)
 *     - field 2: video_pending (1: status_message)
 *     - field 3: video_error (1: error_type, 2: user_message)
 *   - field 21: ImageGenerationBlock -> GeneratedImage (field 1) when completed GIF is delivered as image/gif:
 *     - field 1: preview url, field 2: full-res download_url, field 8: file_attachment (12: mime_type),
 *       field 11: content_metadata (1: generated_animated_image URI), field 13: download/attachment metadata, field 14: image_size (1: w, 2: h)
 */
export interface GeneratedVideo {
  url: string;
  mimeType: string;
  thumbnailUrl?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  durationMs?: number | undefined;
  veoMode?: number | undefined;
}

export interface GeneratedGif {
  url: string;
  mimeType: string;
  filename?: string | undefined;
  thumbnailUrl?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  durationMs?: number | undefined;
}

export interface PendingVideo {
  statusMessage: string | null;
}

export interface VideoGenerationError {
  errorType: number;
  errorName: string;
  userMessage: string | null;
}

export interface DecodedGeneratedVideos {
  videos: GeneratedVideo[];
  gifs: GeneratedGif[];
  pending: PendingVideo[];
  errors: VideoGenerationError[];
  malformed: boolean;
  sawVideoBlock: boolean;
  hasGeneratedVideoEvidence: boolean;
}

export function decodeGeneratedVideosDetailed(fields: readonly ProtoField[]): DecodedGeneratedVideos {
  const videos: GeneratedVideo[] = [];
  const gifs: GeneratedGif[] = [];
  const pending: PendingVideo[] = [];
  const errors: VideoGenerationError[] = [];
  const seenUrls = new Set<string>();
  const seenGifUrls = new Set<string>();
  const r = createStrictReader();
  let sawVideoBlock = false;
  let hasGeneratedVideoEvidence = false;

  r.nodes(fields, (nodeFields) => {
    for (const blockField of nodeFields) {
      if (blockField.number === 21) {
        if (blockField.wire !== 2) { r.malformed = true; continue; }
        const imgBlock = r.parse(blockField.payload);
        if (!imgBlock) continue;
        r.sub(imgBlock, 1, (gf) => {
          const preview = r.str(gf, 1);
          const download = r.str(gf, 2);
          const att8 = r.msg(gf, 8);
          const att8Mime = r.str(att8, 12);
          const att8Name = r.str(att8, 3);
          const att8Url = r.str(att8, 4);
          const contentUri = r.str(r.msg(gf, 11), 1) || '';
          const att1324 = r.msg(r.msg(r.msg(gf, 13), 2), 4);
          const att1324Name = r.str(att1324, 3);
          const att1324Url = r.str(att1324, 4);
          const att1324Mime = r.str(att1324, 12);
          const size14 = r.msg(gf, 14);
          const mimeRaw = (att8Mime || att1324Mime || '').trim().toLowerCase();
          const isGifArtifact =
            mimeRaw === 'image/gif' ||
            contentUri.startsWith('http://googleusercontent.com/generated_animated_image/') ||
            contentUri.startsWith('https://googleusercontent.com/generated_animated_image/');
          if (!isGifArtifact) return;
          sawVideoBlock = true;
          hasGeneratedVideoEvidence = true;
          const gifUrl = download || att8Url || att1324Url || preview;
          if (!gifUrl || seenGifUrls.has(gifUrl)) return;
          seenGifUrls.add(gifUrl);
          const width = optionalScalar(size14, 1);
          const height = optionalScalar(size14, 2);
          const gifFilename = att8Name || att1324Name || null;
          gifs.push({
            url: gifUrl,
            mimeType: 'image/gif',
            ...(gifFilename ? { filename: gifFilename } : {}),
            ...(isPositiveSafeInt(width) ? { width } : {}),
            ...(isPositiveSafeInt(height) ? { height } : {}),
          });
        });
        continue;
      }
      if (blockField.number !== 38) continue;
      sawVideoBlock = true;
      if (blockField.wire !== 2) { r.malformed = true; continue; }
      const blockFields = r.parse(blockField.payload);
      if (!blockFields) continue;
      r.sub(blockFields, 1, (vidFields) => {
        for (const stateField of vidFields) {
          if (stateField.number === 1) {
            if (stateField.wire !== 2) { r.malformed = true; continue; }
            const av = r.parse(stateField.payload);
            if (!av) continue;
            const servingUrl = r.str(av, 1);
            const thumbnailUrl = r.str(av, 2);
            const meta3 = r.msg(av, 3);
            const dur31 = r.msg(meta3, 1);
            const genMeta4 = r.msg(av, 4);
            const animAtt91 = r.msg(r.msg(av, 9), 1);
            const animUrl = r.str(animAtt91, 4);
            const animName = r.str(animAtt91, 3);
            const animMime = (r.str(animAtt91, 12) || '').trim().toLowerCase();
            const durationMs = decodeDurationMs(dur31);
            const width = optionalScalar(meta3, 2);
            const height = optionalScalar(meta3, 3);
            const veoMode = optionalScalar(genMeta4, 2);
            if (
              servingUrl ||
              thumbnailUrl ||
              animUrl ||
              isPositiveSafeInt(durationMs) ||
              isPositiveSafeInt(width) ||
              isPositiveSafeInt(height)
            ) {
              hasGeneratedVideoEvidence = true;
            }
            if (animUrl && (!animMime || animMime === 'image/gif') && !seenGifUrls.has(animUrl)) {
              seenGifUrls.add(animUrl);
              gifs.push({
                url: animUrl,
                mimeType: 'image/gif',
                ...(animName ? { filename: animName } : {}),
                ...(thumbnailUrl ? { thumbnailUrl } : {}),
                ...(isPositiveSafeInt(width) ? { width } : {}),
                ...(isPositiveSafeInt(height) ? { height } : {}),
                ...(isPositiveSafeInt(durationMs) ? { durationMs } : {}),
              });
            }
            if (!servingUrl || seenUrls.has(servingUrl)) continue;
            seenUrls.add(servingUrl);
            videos.push({
              url: servingUrl,
              mimeType: 'video/mp4',
              ...(thumbnailUrl ? { thumbnailUrl } : {}),
              ...(isPositiveSafeInt(width) ? { width } : {}),
              ...(isPositiveSafeInt(height) ? { height } : {}),
              ...(isPositiveSafeInt(durationMs) ? { durationMs } : {}),
              ...(isPositiveSafeInt(veoMode) ? { veoMode } : {}),
            });
          } else if (stateField.number === 2) {
            if (stateField.wire !== 2) { r.malformed = true; continue; }
            hasGeneratedVideoEvidence = true;
            const pendFields = r.parse(stateField.payload);
            pending.push({ statusMessage: pendFields ? r.str(pendFields, 1) || null : null });
          } else if (stateField.number === 3) {
            if (stateField.wire !== 2) { r.malformed = true; continue; }
            hasGeneratedVideoEvidence = true;
            const errFields = r.parse(stateField.payload);
            if (!errFields) {
              errors.push({ errorType: 0, errorName: 'UNSPECIFIED', userMessage: null });
            } else {
              const errorType = optionalScalar(errFields, 1) ?? 0;
              errors.push({
                errorType,
                errorName: VIDEO_ERROR_TYPES[errorType] || 'UNSPECIFIED',
                userMessage: r.str(errFields, 2) || null,
              });
            }
          }
        }
      });
    }
  });

  return { videos, gifs, pending, errors, malformed: r.malformed, sawVideoBlock, hasGeneratedVideoEvidence };
}

/** Decode ClientGetConversationTurnResponse (field 1 = ConversationTurn -> field 4 = response)
 * into Veo video/GIF blocks + attribution/text metadata.
 */
export interface DecodedConversationTurnVideos extends DecodedGeneratedVideos {
  unexpectedTool?: boolean | undefined;
  attribution: string | null;
  modelDisplayName: string | null;
  text: string;
}

export function decodeConversationTurnVideosDetailed(bytes: Buffer): DecodedConversationTurnVideos {
  const empty = (malformed: boolean): DecodedConversationTurnVideos => ({
    videos: [], gifs: [], pending: [], errors: [], malformed, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '',
  });
  const r = createStrictReader();
  const top = r.parse(bytes);
  if (!top) return empty(true);
  const turn = r.msg(top, 1);
  const resp = turn.length ? r.msg(turn, 4) : [];
  if (r.malformed) return empty(true);
  if (!resp.length) return empty(false);
  // A saved response has different status tags than a live generation. Never
  // release its text, download links or media after an unexpected invocation.
  let unsafe: boolean;
  try {
    unsafe = inspectNativeToolReports(resp, 'video_generation', 256, { saved: true }).unexpected > 0;
  } catch {
    unsafe = true;
  }
  if (unsafe) return { ...empty(false), unexpectedTool: true };
  const detailed = decodeGeneratedVideosDetailed(resp);
  const attribution = optionalString(resp, 17);
  const modelDisplayName = optionalString(resp, 30);
  const textReader = createStrictReader();
  const display = textReader.msg(textReader.msg(resp, 1), 2);
  const text = textReader.malformed ? '' : (optionalString(display, 1) || '');
  return {
    ...detailed,
    attribution: attribution || null,
    modelDisplayName: modelDisplayName || null,
    text,
  };
}

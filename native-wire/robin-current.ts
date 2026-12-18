/** Gemini native HTTP/2 protobuf wire codec (ROBINRequestMetadata & ClientGenerate).
 * Pure message framing and field serialization; zero network, credential or IPC I/O.
 */
import { lengthDelimited as message, varintField, varint, parse, decodeVarint, decodeSafeUint, findUniqueField, MAX_MESSAGE_BYTES, type ProtoField } from './protobuf.ts';
import { TextDecoder } from 'node:util';
import { hasControlChars } from '../src/text-guards.ts';

export const NATIVE_VERSION = '1.135.1.1291';
export const GATEWAY_USER_AGENT = 'node';
const utf8 = new TextDecoder('utf-8', { fatal: true });
/**
 * 输入：未知值；输出：UTF-8 Buffer；预期：非字符串抛 TypeError、超限抛 RangeError。
 * well-formed 检查：输入字符串须无孤立代理对，孤立代理返回 false、合法字符串返回 true。
 */
export function isWellFormedString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function text(value: unknown): Buffer {
  if (typeof value !== 'string') throw new TypeError('Expected string');
  const bytes = Buffer.from(value);
  if (bytes.length > MAX_MESSAGE_BYTES) throw new RangeError('Text exceeds message budget');
  return bytes;
}
const string = (field: number, value: unknown): Buffer => message(field, text(value));
function field(fields: readonly ProtoField[], number: number): Buffer | undefined {
  const first = findUniqueField(fields, number, () => {
    throw new Error(`Duplicate message ${String(number)}`);
  });
  if (first && first.wire !== 2) throw new Error(`Invalid message wire type ${String(number)}`);
  return first?.payload;
}
const stringValue = (fields: readonly ProtoField[], number: number): string | null => {
  const value = field(fields, number);
  return value === undefined ? null : utf8.decode(value);
};
export const IMAGE_GENERATION_CAPABILITIES = Object.freeze([1, 374, 579]);
export const MUSIC_GENERATION_CAPABILITIES = Object.freeze([1, 374, 579, 615, 647]);
export const VIDEO_GENERATION_CAPABILITIES = Object.freeze([
  1, 346, 363, 374, 418, 429, 430, 435, 455, 529, 550, 579, 591, 639, 641, 667, 705, 732, 738, 822, 824,
]);
export const VIDEO_ASPECT_RATIO_COMPANION_IDS: Readonly<Record<string, number>> = Object.freeze({
  '16:9': 16,
  '9:16': 17,
});
export const VIDEO_FORMAT_COMPANION_IDS: Readonly<Record<string, number | null>> = Object.freeze({
  mp4: null,
  gif: 66,
});
export const VIDEO_AUTO_MODEL_ID = '8c46e95b1a07cecc';
export const FEATURE_MODE_MUSIC_GENERATION = 21;
export const MUSIC_DESKTOP_CAPABILITIES = Object.freeze([362, 373]);

/** Native ROBINRequestMetadata subset. No device IDs or hardware attestation. */
export interface RequestMetadataOptions {
  clientType?: number | undefined;
  languageCode?: string | undefined;
  interfaceLanguageCode?: string | undefined;
  clientVersion?: string | undefined;
  clientInstanceId?: string | undefined;
  triggerType?: number | undefined;
  uiSource?: number | undefined;
  clientFunctionCapabilities?: boolean | undefined;
  subscriptionTierCapability?: boolean | undefined;
  imageGenerationCapabilities?: boolean | undefined;
  musicGenerationCapabilities?: boolean | undefined;
  videoGenerationCapabilities?: boolean | undefined;
}

export function buildRequestMetadata({ clientType, languageCode, interfaceLanguageCode, clientVersion, clientInstanceId, triggerType, uiSource, clientFunctionCapabilities = false, subscriptionTierCapability = false, imageGenerationCapabilities = false, musicGenerationCapabilities = false, videoGenerationCapabilities = false }: RequestMetadataOptions = {}): Buffer {
  if (clientType === undefined || !Number.isSafeInteger(clientType) || clientType < 0 || clientType > 255) throw new Error('Explicit client type required');
  if (typeof clientFunctionCapabilities !== 'boolean') throw new TypeError('Invalid client-function capabilities');
  if (typeof subscriptionTierCapability !== 'boolean') throw new TypeError('Invalid subscription-tier capability');
  if (typeof imageGenerationCapabilities !== 'boolean') throw new TypeError('Invalid image-generation capabilities');
  if (typeof musicGenerationCapabilities !== 'boolean') throw new TypeError('Invalid music-generation capabilities');
  if (typeof videoGenerationCapabilities !== 'boolean') throw new TypeError('Invalid video-generation capabilities');
  const fields: Buffer[] = [];
  if (triggerType !== undefined) {if (!Number.isSafeInteger(triggerType)||triggerType<0)throw new Error('Invalid trigger');fields.push(message(1,varintField(1,triggerType)));}
  if (interfaceLanguageCode !== undefined) fields.push(message(2, string(1, interfaceLanguageCode)));
  if (clientVersion !== undefined) fields.push(message(3, string(1, clientVersion)));
  fields.push(varintField(4, clientType));
  if (languageCode !== undefined) fields.push(string(7, languageCode));
  if (uiSource !== undefined) {if (!Number.isSafeInteger(uiSource)||uiSource<0)throw new Error('Invalid UI source');fields.push(varintField(5,uiSource));}
  // Metadata CapabilityType values (field 6.2), distinct from DesktopInfo capability enum (362/373/379).
  // 1/374/579 = IMAGE_GENERATION / IMAGE_GENERATION_ASPECT_RATIO / IMAGE_GENERATION_GEMPIX2;
  // 346/429/435/550/705 = VIDEO_GENERATION / VEO3 / GENERIC_ASYNC_HANDLING / INPUT_COMPANIONS / AI_CREDITS;
  // 529 = ENABLE_USER_SUBSCRIPTION_TIER; 615/647 = KALLO / KALLO_DOWNLOAD_OPTIONS (Lyria music gen);
  // 668/669 = CLIENT_TOOLS / ROBIN_OP_CLIENT_FUNCTION_CALL.
  const capabilities: number[] = [];
  const pushCap = (cap: number): void => { if (!capabilities.includes(cap)) capabilities.push(cap); };
  if (imageGenerationCapabilities) for (const cap of IMAGE_GENERATION_CAPABILITIES) pushCap(cap);
  if (musicGenerationCapabilities) for (const cap of MUSIC_GENERATION_CAPABILITIES) pushCap(cap);
  if (videoGenerationCapabilities) for (const cap of VIDEO_GENERATION_CAPABILITIES) pushCap(cap);
  if (subscriptionTierCapability) pushCap(529);
  if (clientFunctionCapabilities) { pushCap(668); pushCap(669); }
  if (capabilities.length) fields.push(message(6, message(2, Buffer.concat(capabilities.map(varint)))));
  if (clientInstanceId !== undefined) fields.push(string(23, clientInstanceId));
  return Buffer.concat(fields);
}
// Query.attachments (field 3) -> Attachment.blob (field 1), name (field 2).
// Blob fields: ID (1), type (2 = 1), MIME (3), source (4 = 1).
// Upload completes beforehand; raw media bytes are never inline-encoded here.
export const MAX_NATIVE_IMAGE_ATTACHMENTS = 256;
export type NativeAttachmentKind = 'image' | 'audio' | 'video' | 'document';
export interface NativeImageAttachmentInput {
  mimeType?: unknown;
  blobId?: unknown;
  data?: unknown;
  [key: string]: unknown;
}
export const NATIVE_ATTACHMENT_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/mpeg': 'mpeg',
  'application/pdf': 'pdf',
});
export function attachmentKindForMime(mimeType: unknown): NativeAttachmentKind | null {
  if (typeof mimeType !== 'string' || !Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType)) return null;
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType === 'application/pdf') return 'document';
  return null;
}
function imageAttachments(images: readonly unknown[]): Buffer[] {
  if (!Array.isArray(images) || images.length > MAX_NATIVE_IMAGE_ATTACHMENTS) throw new TypeError('Invalid native images');
  return images.map((image: unknown, index: number): Buffer => {
    const record: Readonly<Record<string, unknown>> = typeof image === 'object' && image !== null ? image as Readonly<Record<string, unknown>> : {};
    const mimeType = record.mimeType;
    const extension = typeof mimeType === 'string' && Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType) ? NATIVE_ATTACHMENT_EXTENSIONS[mimeType] : null;
    const kind = attachmentKindForMime(mimeType);
    const id = record.blobId;
    if (!extension || !kind || Object.hasOwn(record, 'data') || typeof id !== 'string' || !id.length || Buffer.byteLength(id) > 4096 || /\s/.test(id) || hasControlChars(id) || !isWellFormedString(id)) throw new TypeError('Invalid native image');
    // Verified UserQueryAttachment.Blob.FileType: image=1, video=2, audio=4, PDF=11.
    const fileType = kind === 'image' ? 1 : kind === 'video' ? 2 : kind === 'audio' ? 4 : 11;
    const blob = Buffer.concat([string(1, id), varintField(2, fileType), string(3, mimeType), varintField(4, 1)]);
    return message(3, Buffer.concat([message(1, blob), string(2, `${kind}-${String(index + 1)}.${extension}`)]));
  });
}

/** Construct a fresh inner ClientGenerateRequest payload.
 * Model IDs and mode numbers are passed explicitly by caller policy.
 * Built-in tools, overage credits and smart model selection default off.
 */
export interface ClientGenerateIdentifiers {
  conversationId?: string | undefined;
  parentRequestId?: string | undefined;
  parentResponseId?: string | undefined;
}

export interface ClientGenerateOptions {
  userText?: string | undefined;
  images?: readonly NativeImageAttachmentInput[] | undefined;
  systemText?: string | undefined;
  modelId?: string | undefined;
  identifiers?: ClientGenerateIdentifiers | undefined;
  clientMetadata?: RequestMetadataOptions | undefined;
  includePolicyFlags?: boolean | undefined;
  temporaryChat?: boolean | undefined;
  smartModelSelection?: boolean | undefined;
  disableNativeTools?: boolean | undefined;
  generateMessageTree?: boolean | undefined;
  musicGeneration?: boolean | undefined;
  videoGeneration?: boolean | undefined;
  videoAspectRatio?: string | undefined;
  videoFormat?: string | undefined;
}

export function buildClientGenerate({ userText, images = [], systemText, modelId, identifiers, clientMetadata, includePolicyFlags = true, temporaryChat = false, smartModelSelection = false, disableNativeTools = true, generateMessageTree = false, musicGeneration = false, videoGeneration = false, videoAspectRatio = '16:9', videoFormat = 'mp4' }: ClientGenerateOptions = {}): Buffer {
  if (typeof smartModelSelection !== 'boolean') throw new TypeError('Invalid smart model selection');
  if (typeof disableNativeTools !== 'boolean') throw new TypeError('Invalid native tools flag');
  if (typeof generateMessageTree !== 'boolean') throw new TypeError('Invalid generate message tree flag');
  if (typeof musicGeneration !== 'boolean') throw new TypeError('Invalid music generation flag');
  if (typeof videoGeneration !== 'boolean') throw new TypeError('Invalid video generation flag');
  if (musicGeneration && videoGeneration) throw new Error('Cannot enable both musicGeneration and videoGeneration');
  let videoCompanionIds: number[] | null = null;
  if (videoGeneration) {
    if (!Object.hasOwn(VIDEO_ASPECT_RATIO_COMPANION_IDS, videoAspectRatio)) {
      throw new RangeError(`Unsupported video aspect ratio: ${videoAspectRatio}`);
    }
    if (!Object.hasOwn(VIDEO_FORMAT_COMPANION_IDS, videoFormat)) {
      throw new RangeError(`Unsupported video format: ${videoFormat}`);
    }
    const aspectCompanionId = VIDEO_ASPECT_RATIO_COMPANION_IDS[videoAspectRatio];
    videoCompanionIds = aspectCompanionId === undefined ? [] : [aspectCompanionId];
    const formatCompanionId = VIDEO_FORMAT_COMPANION_IDS[videoFormat];
    if (formatCompanionId !== null && formatCompanionId !== undefined) videoCompanionIds.push(formatCompanionId);
  }
  const queryParts: Buffer[] = [string(1, userText), ...imageAttachments(images)];
  // Query.user_query_attached_context (5) -> media_gen_context (5) -> music_gen (3) or video_gen (1) + source (11=3)
  if (musicGeneration) {
    queryParts.push(message(5, message(5, message(3, Buffer.alloc(0)))));
  } else if (videoGeneration) {
    queryParts.push(message(5, message(5, Buffer.concat([message(1, Buffer.alloc(0)), varintField(11, 3)]))));
  }
  const fields: Buffer[] = [message(1, Buffer.concat(queryParts))];
  const effectiveModelId = modelId !== undefined ? modelId : (videoGeneration ? VIDEO_AUTO_MODEL_ID : undefined);
  if (effectiveModelId !== undefined) fields.push(message(3, string(2, effectiveModelId)));
  if (identifiers !== undefined) {
    const ids: Buffer[] = [];
    for (const [name, number] of [['conversationId', 1], ['parentRequestId', 2], ['parentResponseId', 3]] as const) {
      if (identifiers[name] !== undefined) ids.push(string(number, identifiers[name]));
    }
    fields.push(message(4, Buffer.concat(ids)));
  }
  fields.push(varintField(5, 1));
  if (generateMessageTree) fields.push(message(8, varintField(1, 1)));
  if (clientMetadata !== undefined) fields.push(message(13, buildRequestMetadata(clientMetadata)));
  fields.push(varintField(15, disableNativeTools ? 1 : 0));
  if (videoGeneration) {
    // Verified mobile Veo wire contract: requested_bard_mode (17)=2, robin_mode (18)=1 (CLASSIC),
    // client_input_companion_selection (35)={1: [16|17]} (Landscape/Portrait), intentionally omitting field 26.
    fields.push(varintField(17, 2), varintField(18, 1));
  }
  if (musicGeneration) fields.push(varintField(26, FEATURE_MODE_MUSIC_GENERATION));
  if (systemText !== undefined) fields.push(message(29, string(4, systemText)));
  // Temporary chat keeps the turn out of the account's saved conversation history.
  if (temporaryChat) fields.push(varintField(31, 1));
  if (videoCompanionIds !== null) fields.push(message(35, message(1, Buffer.concat(videoCompanionIds.map(varint)))));
  if (includePolicyFlags) fields.push(varintField(55, 0), varintField(56, smartModelSelection ? 1 : 0));
  const output = Buffer.concat(fields);
  if (output.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds budget');
  return output;
}

export interface DecodedModelResponse {
  responseId: string | null;
  text: string | null;
}

export interface DecodedClientGenerateResponse {
  models: DecodedModelResponse[];
  conversationId: string | null;
  requestId: string | null;
  completed: boolean;
  fallback: number | bigint | null;
  attribution: string | null;
  downgradeReason: number | bigint | null;
  resolvedModeCategory: number | bigint | null;
  thinkingLevel: number | bigint | null;
  modeVariantId: string | null;
  routingVariantId: string | null;
  hasToolOperations: boolean;
  unknownFieldNumbers: number[];
}

const KNOWN_CLIENT_GENERATE_RESPONSE_FIELDS = new Set([1, 2, 7, 9, 11, 30, 31, 39, 40, 41, 42]);

/** Decode already-parsed ClientGenerateResponse fields (single-pass helper). */
export function decodeClientGenerateResponseFields(fields: readonly ProtoField[], { includeModels = true }: { includeModels?: boolean | undefined } = {}): DecodedClientGenerateResponse {
  let idsPayload: Buffer | undefined;
  let completedVal: number | bigint | null = null;
  let fallback: number | bigint | null = null;
  let attribution: string | null = null;
  let downgradeReason: number | bigint | null = null;
  let resolvedModeCategory: number | bigint | null = null;
  let thinkingLevel: number | bigint | null = null;
  let modeVariantId: string | null = null;
  let routingVariantId: string | null = null;
  let hasToolOperations = false;
  const models: DecodedModelResponse[] = [];
  const unknownFieldNumbers: number[] = [];

  const readScalarField = (current: number | bigint | null, entry: ProtoField): number | bigint => {
    if (current !== null) throw new Error(`Duplicate scalar ${String(entry.number)}`);
    if (entry.wire !== 0) throw new Error(`Invalid scalar wire type ${String(entry.number)}`);
    return decodeVarint(entry.payload);
  };
  const readStringField = (current: string | null, entry: ProtoField): string => {
    if (current !== null) throw new Error(`Duplicate message ${String(entry.number)}`);
    if (entry.wire !== 2) throw new Error(`Invalid message wire type ${String(entry.number)}`);
    return utf8.decode(entry.payload);
  };

  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry === undefined) continue;
    if (!KNOWN_CLIENT_GENERATE_RESPONSE_FIELDS.has(entry.number)) {
      unknownFieldNumbers.push(entry.number);
      continue;
    }
    switch (entry.number) {
      case 1:
        if (includeModels) {
          if (entry.wire !== 2) throw new Error('Invalid model response');
          const item = parse(entry.payload);
          const display = field(item, 2);
          models.push({
            responseId: stringValue(item, 1),
            text: display === undefined ? null : stringValue(parse(display), 1),
          });
        }
        break;
      case 2:
        if (idsPayload !== undefined) throw new Error('Duplicate message 2');
        if (entry.wire !== 2) throw new Error('Invalid message wire type 2');
        idsPayload = entry.payload;
        break;
      case 7:
        hasToolOperations = true;
        break;
      case 9:
        completedVal = readScalarField(completedVal, entry);
        break;
      case 11:
        fallback = readScalarField(fallback, entry);
        break;
      case 30:
        attribution = readStringField(attribution, entry);
        break;
      case 31:
        downgradeReason = readScalarField(downgradeReason, entry);
        break;
      case 39:
        modeVariantId = readStringField(modeVariantId, entry);
        break;
      case 40:
        routingVariantId = readStringField(routingVariantId, entry);
        break;
      case 41:
        resolvedModeCategory = readScalarField(resolvedModeCategory, entry);
        break;
      case 42:
        thinkingLevel = readScalarField(thinkingLevel, entry);
        break;
    }
  }
  const responseIds = idsPayload === undefined ? [] : parse(idsPayload);
  return {
    models,
    conversationId: stringValue(responseIds, 1),
    requestId: stringValue(responseIds, 2),
    completed: completedVal === 1,
    fallback,
    attribution,
    downgradeReason,
    resolvedModeCategory,
    thinkingLevel,
    modeVariantId,
    routingVariantId,
    hasToolOperations,
    unknownFieldNumbers,
  };
}

/** Decode inner ClientGenerateResponse. Thought contents are not exported.
 * Model identity fields are recorded as evidence and verified by caller policy.
 */
export function decodeClientGenerateResponse(bytes: Buffer): DecodedClientGenerateResponse {
  return decodeClientGenerateResponseFields(parse(bytes));
}

export function optionalString(fields: readonly ProtoField[], number: number): string | null {
  const found = fields.find(f => f.number === number && f.wire === 2);
  if (!found || !found.payload.length) return null;
  try { return utf8.decode(found.payload); } catch { return null; }
}

export interface StrictStringResult {
  value: string | null;
  malformed: boolean;
}

export function optionalStringStrict(fields: readonly ProtoField[], number: number): StrictStringResult {
  const found = fields.find(f => f.number === number);
  if (!found) return { value: null, malformed: false };
  if (found.wire !== 2) return { value: null, malformed: true };
  if (!found.payload.length) return { value: null, malformed: false };
  try {
    return { value: utf8.decode(found.payload), malformed: false };
  } catch {
    return { value: null, malformed: true };
  }
}

export function optionalScalar(fields: readonly ProtoField[], number: number): number | null {
  const found = fields.find(f => f.number === number && f.wire === 0);
  return found ? decodeSafeUint(found.payload) : null;
}

export interface StrictMessageResult {
  fields: ProtoField[];
  malformed: boolean;
}

export function parseMessageStrict(bytes: Buffer | null | undefined): StrictMessageResult {
  if (!bytes || !bytes.length) return { fields: [], malformed: false };
  try { return { fields: parse(bytes), malformed: false }; } catch { return { fields: [], malformed: true }; }
}

export function firstMessageFieldsStrict(fields: readonly ProtoField[], number: number): StrictMessageResult {
  const found = fields.find(f => f.number === number && f.wire === 2);
  return found ? parseMessageStrict(found.payload) : { fields: [], malformed: false };
}

/** Extract generated images from ClientGenerateResponse -> ModelResponse.message_tree (field 5)
 * -> MessageNode (field 1) -> ImageGenerationBlock (field 21) -> GeneratedImage (field 1).
 * Distinguishes absent fields from malformed nested protobuf payloads.
 */
export interface GeneratedImage {
  url: string;
  mimeType?: string | undefined;
  imageId?: string | undefined;
  generator?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  fileSize?: number | undefined;
}

export interface DecodedGeneratedImages {
  images: GeneratedImage[];
  malformed: boolean;
  hasGeneratedImageEvidence: boolean;
}

export function decodeGeneratedImagesDetailed(fields: readonly ProtoField[]): DecodedGeneratedImages {
  const images: GeneratedImage[] = [];
  const seenUrls = new Set<string>();
  let malformed = false;
  let hasGeneratedImageEvidence = false;
  for (const model of fields) {
    if (model.number !== 1 || model.wire !== 2) continue;
    const modelParsed = parseMessageStrict(model.payload);
    if (modelParsed.malformed) { malformed = true; continue; }
    for (const treeField of modelParsed.fields) {
      if (treeField.number !== 5 || treeField.wire !== 2) continue;
      const treeParsed = parseMessageStrict(treeField.payload);
      if (treeParsed.malformed) { malformed = true; continue; }
      for (const nodeField of treeParsed.fields) {
        if (nodeField.number !== 1 || nodeField.wire !== 2) continue;
        const nodeParsed = parseMessageStrict(nodeField.payload);
        if (nodeParsed.malformed) { malformed = true; continue; }
        for (const blockField of nodeParsed.fields) {
          if (blockField.number !== 21 || blockField.wire !== 2) continue;
          const blockParsed = parseMessageStrict(blockField.payload);
          if (blockParsed.malformed) { malformed = true; continue; }
          for (const imgField of blockParsed.fields) {
            if (imgField.number !== 1 || imgField.wire !== 2) continue;
            const imgParsed = parseMessageStrict(imgField.payload);
            if (imgParsed.malformed) { malformed = true; continue; }
            const img = imgParsed.fields;
            const payload3 = firstMessageFieldsStrict(img, 3);
            const content31 = firstMessageFieldsStrict(payload3.fields, 1);
            const wrap311 = firstMessageFieldsStrict(content31.fields, 1);
            const asset3114 = firstMessageFieldsStrict(wrap311.fields, 4);
            const meta314 = firstMessageFieldsStrict(content31.fields, 4);
            const dims = firstMessageFieldsStrict(asset3114.fields, 16);
            const fileMeta8 = firstMessageFieldsStrict(img, 8);
            if (
              payload3.malformed ||
              content31.malformed ||
              wrap311.malformed ||
              asset3114.malformed ||
              meta314.malformed ||
              dims.malformed ||
              fileMeta8.malformed
            ) {
              malformed = true;
            }
            const url = optionalString(img, 1) || optionalString(asset3114.fields, 4);
            const altDownloadUrl = optionalString(img, 2);
            const mimeType = optionalString(fileMeta8.fields, 12) || optionalString(asset3114.fields, 12);
            const imageId = optionalString(img, 10) || optionalString(content31.fields, 9);
            const generator = optionalString(meta314.fields, 19);
            const width = optionalScalar(dims.fields, 1);
            const height = optionalScalar(dims.fields, 2);
            const fileSize = optionalScalar(dims.fields, 3);
            // Any recognized non-empty image attribute proves upstream started/committed
            // an image generation (even if URL is absent or in an unrecognized field),
            // preventing quota double-burn on transient retry.
            if (
              url ||
              altDownloadUrl ||
              imageId ||
              generator ||
              mimeType ||
              (width !== null && Number.isSafeInteger(width) && width > 0) ||
              (height !== null && Number.isSafeInteger(height) && height > 0) ||
              (fileSize !== null && Number.isSafeInteger(fileSize) && fileSize > 0)
            ) {
              hasGeneratedImageEvidence = true;
            }
            if (!url || seenUrls.has(url)) continue;
            seenUrls.add(url);
            images.push({
              url,
              ...(mimeType ? { mimeType } : {}),
              ...(imageId ? { imageId } : {}),
              ...(generator ? { generator } : {}),
              ...(width !== null && Number.isSafeInteger(width) && width > 0 ? { width } : {}),
              ...(height !== null && Number.isSafeInteger(height) && height > 0 ? { height } : {}),
              ...(fileSize !== null && Number.isSafeInteger(fileSize) && fileSize > 0 ? { fileSize } : {}),
            });
          }
        }
      }
    }
  }
  return { images, malformed, hasGeneratedImageEvidence };
}

export function decodeGeneratedImagesFromResponseFields(fields: readonly ProtoField[]): GeneratedImage[] {
  return decodeGeneratedImagesDetailed(fields).images;
}

export function decodeGeneratedImagesFromClientGenerateResponse(bytes: Buffer): GeneratedImage[] {
  return decodeGeneratedImagesDetailed(parse(bytes)).images;
}

/** Extract generated music tracks (Lyria / KALLO) from ClientGenerateResponse ->
 * ModelResponse.message_tree (field 5) -> MessageNode (field 1) -> MusicGenerationBlock (field 38)
 * -> wrapper (field 1) -> track (field 1).
 * Distinguishes absent fields from malformed nested protobuf payloads.
 */
export interface GeneratedMusicTrack {
  audioUrl?: string | undefined;
  audioMimeType?: string | undefined;
  audioFilename?: string | undefined;
  videoUrl?: string | undefined;
  videoMimeType?: string | undefined;
  videoFilename?: string | undefined;
  coverUrl?: string | undefined;
  coverWidth?: number | undefined;
  coverHeight?: number | undefined;
  durationMs?: number | undefined;
}

export interface DecodedGeneratedMusic {
  tracks: GeneratedMusicTrack[];
  malformed: boolean;
  hasGeneratedTrackEvidence: boolean;
}

interface MusicDownloadOption {
  url: string;
  mimeType: string;
  filename: string | null;
}

export function decodeGeneratedMusicDetailed(fields: readonly ProtoField[]): DecodedGeneratedMusic {
  const tracks: GeneratedMusicTrack[] = [];
  const seenKeys = new Set<string>();
  let malformed = false;
  let hasGeneratedTrackEvidence = false;
  for (const model of fields) {
    if (model.number !== 1 || model.wire !== 2) continue;
    const modelParsed = parseMessageStrict(model.payload);
    if (modelParsed.malformed) { malformed = true; continue; }
    for (const treeField of modelParsed.fields) {
      if (treeField.number !== 5 || treeField.wire !== 2) continue;
      const treeParsed = parseMessageStrict(treeField.payload);
      if (treeParsed.malformed) { malformed = true; continue; }
      for (const nodeField of treeParsed.fields) {
        if (nodeField.number !== 1 || nodeField.wire !== 2) continue;
        const nodeParsed = parseMessageStrict(nodeField.payload);
        if (nodeParsed.malformed) { malformed = true; continue; }
        for (const blockField of nodeParsed.fields) {
          if (blockField.number !== 38) continue;
          if (blockField.wire !== 2) { malformed = true; continue; }
          const blockParsed = parseMessageStrict(blockField.payload);
          if (blockParsed.malformed) { malformed = true; continue; }
          for (const wrapField of blockParsed.fields) {
            if (wrapField.number !== 1) continue;
            if (wrapField.wire !== 2) { malformed = true; continue; }
            const wrapParsed = parseMessageStrict(wrapField.payload);
            if (wrapParsed.malformed) { malformed = true; continue; }
            for (const trackField of wrapParsed.fields) {
              if (trackField.number !== 1) continue;
              if (trackField.wire !== 2) { malformed = true; continue; }
              const trackParsed = parseMessageStrict(trackField.payload);
              if (trackParsed.malformed) { malformed = true; continue; }
              const trk = trackParsed.fields;
              const primaryUrlRes = optionalStringStrict(trk, 1);
              const coverUrlRes = optionalStringStrict(trk, 2);
              const primaryUrl = primaryUrlRes.value;
              const coverUrl = coverUrlRes.value;
              if (primaryUrlRes.malformed || coverUrlRes.malformed) malformed = true;
              const meta3Field = trk.find(f => f.number === 3);
              const meta3 = !meta3Field
                ? { fields: [], malformed: false }
                : meta3Field.wire === 2
                  ? parseMessageStrict(meta3Field.payload)
                  : { fields: [], malformed: true };
              const dur31 = firstMessageFieldsStrict(meta3.fields, 1);
              const opts8Field = trk.find(f => f.number === 8);
              const opts8 = !opts8Field
                ? { fields: [], malformed: false }
                : opts8Field.wire === 2
                  ? parseMessageStrict(opts8Field.payload)
                  : { fields: [], malformed: true };
              if (meta3.malformed || dur31.malformed || opts8.malformed) {
                malformed = true;
              }
              const durationSec = optionalScalar(dur31.fields, 1);
              const durationNanos = optionalScalar(dur31.fields, 2);
              const hasValidSec = durationSec !== null && Number.isSafeInteger(durationSec) && durationSec >= 0;
              const hasValidNanos = durationNanos !== null && Number.isSafeInteger(durationNanos) && durationNanos >= 0;
              const durationMs = hasValidSec || hasValidNanos
                ? Math.round((hasValidSec ? durationSec : 0) * 1000 + (hasValidNanos ? durationNanos / 1e6 : 0))
                : null;
              const coverWidth = optionalScalar(meta3.fields, 2);
              const coverHeight = optionalScalar(meta3.fields, 3);

              // Any recognized non-empty track attribute proves upstream generated a track
              // (even if download options are malformed or missing), preventing quota double-burn.
              const trackHasRecognizedFields = Boolean(
                primaryUrl ||
                coverUrl ||
                (durationMs !== null && Number.isSafeInteger(durationMs) && durationMs > 0) ||
                (coverWidth !== null && Number.isSafeInteger(coverWidth) && coverWidth > 0) ||
                (coverHeight !== null && Number.isSafeInteger(coverHeight) && coverHeight > 0) ||
                opts8.fields.some(f => f.number === 1),
              );
              if (trackHasRecognizedFields) {
                hasGeneratedTrackEvidence = true;
              }

              let exactAudio: MusicDownloadOption | null = null;
              let kindAudio: MusicDownloadOption | null = null;
              let exactVideo: MusicDownloadOption | null = null;
              let kindVideo: MusicDownloadOption | null = null;

              for (const optField of opts8.fields) {
                if (optField.number !== 1) continue;
                if (optField.wire !== 2) { malformed = true; continue; }
                const optParsed = parseMessageStrict(optField.payload);
                if (optParsed.malformed) { malformed = true; continue; }
                const opt = optParsed.fields;
                const optUrlRes = optionalStringStrict(opt, 1);
                if (optUrlRes.malformed) { malformed = true; continue; }
                const optUrl = optUrlRes.value;
                const optMime = optionalString(opt, 6);
                const optKind = optionalScalar(opt, 7);
                const optFilename = optionalString(opt, 8);
                if (!optUrl) continue;
                const mimeLower = typeof optMime === 'string' ? optMime.trim().toLowerCase() : '';
                // Exact MIME match always wins; optKind is only a fallback when MIME is absent.
                // Never let an explicit incompatible MIME (e.g. audio/wav) clobber audio/mpeg.
                if (mimeLower === 'audio/mpeg') {
                  if (!exactAudio) exactAudio = { url: optUrl, mimeType: 'audio/mpeg', filename: optFilename };
                } else if (mimeLower === 'video/mp4') {
                  if (!exactVideo) exactVideo = { url: optUrl, mimeType: 'video/mp4', filename: optFilename };
                } else if (!mimeLower) {
                  if (optKind === 2 && !kindAudio) {
                    kindAudio = { url: optUrl, mimeType: 'audio/mpeg', filename: optFilename };
                  } else if (optKind === 1 && !kindVideo) {
                    kindVideo = { url: optUrl, mimeType: 'video/mp4', filename: optFilename };
                  }
                }
              }

              const chosenAudio = exactAudio || kindAudio;
              const chosenVideo = exactVideo || kindVideo;
              const audioUrl = chosenAudio?.url || null;
              const audioMimeType = chosenAudio?.mimeType || null;
              const audioFilename = chosenAudio?.filename || null;
              let videoUrl = chosenVideo?.url || null;
              let videoMimeType = chosenVideo?.mimeType || null;
              const videoFilename = chosenVideo?.filename || null;

              if (!videoUrl && primaryUrl) {
                videoUrl = primaryUrl;
                videoMimeType = 'video/mp4';
              }

              const dedupeKey = audioUrl || videoUrl;
              if (!dedupeKey || seenKeys.has(dedupeKey)) continue;
              seenKeys.add(dedupeKey);
              tracks.push({
                ...(audioUrl ? { audioUrl, audioMimeType: audioMimeType || 'audio/mpeg' } : {}),
                ...(audioFilename ? { audioFilename } : {}),
                ...(videoUrl ? { videoUrl, videoMimeType: videoMimeType || 'video/mp4' } : {}),
                ...(videoFilename ? { videoFilename } : {}),
                ...(coverUrl ? { coverUrl } : {}),
                ...(coverWidth !== null && Number.isSafeInteger(coverWidth) && coverWidth > 0 ? { coverWidth } : {}),
                ...(coverHeight !== null && Number.isSafeInteger(coverHeight) && coverHeight > 0 ? { coverHeight } : {}),
                ...(durationMs !== null && Number.isSafeInteger(durationMs) && durationMs > 0 ? { durationMs } : {}),
              });
            }
          }
        }
      }
    }
  }
  return { tracks, malformed, hasGeneratedTrackEvidence };
}

export function decodeGeneratedMusicFromResponseFields(fields: readonly ProtoField[]): GeneratedMusicTrack[] {
  return decodeGeneratedMusicDetailed(fields).tracks;
}

export function decodeGeneratedMusicFromClientGenerateResponse(bytes: Buffer): GeneratedMusicTrack[] {
  return decodeGeneratedMusicDetailed(parse(bytes)).tracks;
}

/** Extension 1014 wrapper field 1 -> streaming ContinuationIdentifiers
 * consumed by InitialRequest field 6. Treat opaque token bytes as private session state.
 */
export interface DecodedContinuation {
  conversationId: string;
  sessionContinuationToken: Buffer | null;
  bytes: Buffer;
}

export function decodeContinuationResponse(bytes: Buffer): DecodedContinuation | null {
  const wrapper = parse(bytes), raw = field(wrapper, 1);
  if (raw === undefined) return null;
  const ids = parse(raw), conversationId = stringValue(ids, 1), token = field(ids, 2);
  if (!conversationId) return null;
  // Proto fields are optional: a conversation-only continuation is valid.
  return { conversationId, sessionContinuationToken: token === undefined ? null : Buffer.from(token), bytes: Buffer.from(raw) };
}

export function frameGrpcMessage(bytes: Buffer): Buffer {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Expected Buffer');
  if (bytes.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds budget');
  const header = Buffer.alloc(5); header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

/** Portable streaming frame reader. No network, token, App or IPC dependencies. */
export class GrpcMessageReader {
  maxBytes: number;
  header: Buffer;
  headerBytes: number;
  expectedLength: number | null;
  payloadBuf: Buffer | null;
  payloadBytes: number;
  closed: boolean;

  constructor({ maxBytes = MAX_MESSAGE_BYTES }: { maxBytes?: number | undefined } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_MESSAGE_BYTES) throw new RangeError('Invalid frame budget');
    this.maxBytes = maxBytes;
    this.header = Buffer.allocUnsafe(5);
    this.headerBytes = 0;
    this.expectedLength = null;
    this.payloadBuf = null;
    this.payloadBytes = 0;
    this.closed = false;
  }
  push(bytes: Buffer): Buffer[] {
    if (this.closed) throw new Error('Reader already closed');
    if (!Buffer.isBuffer(bytes)) throw new TypeError('Expected Buffer');
    const frames: Buffer[] = [];
    let offset = 0;
    while (offset < bytes.length) {
      if (this.expectedLength === null) {
        const take = Math.min(5 - this.headerBytes, bytes.length - offset);
        bytes.copy(this.header, this.headerBytes, offset, offset + take);
        this.headerBytes += take;
        offset += take;
        if (this.headerBytes < 5) continue;
        if (this.header[0] !== 0) throw new Error('Compressed gRPC messages not supported');
        const length = this.header.readUInt32BE(1);
        if (length > this.maxBytes) throw new RangeError('gRPC frame exceeds budget');
        if (length === 0) {
          frames.push(Buffer.alloc(0));
          this.headerBytes = 0;
          continue;
        }
        this.expectedLength = length;
        continue;
      }
      const needed = this.expectedLength - this.payloadBytes;
      const take = Math.min(needed, bytes.length - offset);
      if (this.payloadBuf === null && take === this.expectedLength) {
        const owned = Buffer.allocUnsafe(take);
        bytes.copy(owned, 0, offset, offset + take);
        offset += take;
        frames.push(owned);
        this.headerBytes = 0;
        this.expectedLength = null;
        this.payloadBytes = 0;
        continue;
      }
      if (this.payloadBuf === null) {
        this.payloadBuf = Buffer.allocUnsafe(this.expectedLength);
      }
      bytes.copy(this.payloadBuf, this.payloadBytes, offset, offset + take);
      offset += take;
      this.payloadBytes += take;
      if (this.payloadBytes === this.expectedLength) {
        frames.push(this.payloadBuf);
        this.payloadBuf = null;
        this.headerBytes = 0;
        this.expectedLength = null;
        this.payloadBytes = 0;
      }
    }
    return frames;
  }
  finish(): void {
    this.closed = true;
    this.payloadBuf = null;
    if (this.headerBytes > 0 || this.expectedLength !== null) throw new Error('Truncated gRPC stream');
  }
}

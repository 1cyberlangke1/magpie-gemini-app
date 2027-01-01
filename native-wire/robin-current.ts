/** Gemini native HTTP/2 protobuf wire codec (ROBINRequestMetadata & ClientGenerate).
 * Pure message framing and field serialization; zero network, credential or IPC I/O.
 */
import { lengthDelimited as message, varintField, packedVarintField, parse, decodeVarint, decodeSafeUint, findUniqueField, MAX_MESSAGE_BYTES, type ProtoField } from './protobuf.ts';
import { TextDecoder } from 'node:util';
import zlib from 'node:zlib';
import { hasControlChars, hasNonWhitespaceControlChars } from '../src/text-guards.ts';

export const NATIVE_VERSION = '1.159.4.1815';
const utf8 = new TextDecoder('utf-8', { fatal: true });
export function stringField(number: number, value: unknown, checkWellFormed = false): Buffer {
  if (typeof value !== 'string') throw new TypeError('Expected string');
  if (checkWellFormed && !value.isWellFormed()) throw new Error('Invalid UTF-16');
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > MAX_MESSAGE_BYTES) throw new RangeError('Text exceeds message budget');
  return message(number, bytes);
}
const string = stringField;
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
  subscriptionTierCapability?: boolean | undefined;
  imageGenerationCapabilities?: boolean | undefined;
  musicGenerationCapabilities?: boolean | undefined;
  videoGenerationCapabilities?: boolean | undefined;
}

export function buildRequestMetadata({ clientType, languageCode, interfaceLanguageCode, clientVersion, clientInstanceId, triggerType, uiSource, subscriptionTierCapability = false, imageGenerationCapabilities = false, musicGenerationCapabilities = false, videoGenerationCapabilities = false }: RequestMetadataOptions = {}): Buffer {
  if (clientType === undefined || !Number.isSafeInteger(clientType) || clientType < 0 || clientType > 255) throw new Error('Explicit client type required');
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
  if (capabilities.length) fields.push(message(6, packedVarintField(2, capabilities)));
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
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
  'text/html': 'html',
  'application/xml': 'xml',
  'text/xml': 'xml',
});
export function attachmentKindForMime(mimeType: unknown): NativeAttachmentKind | null {
  if (typeof mimeType !== 'string' || !Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType)) return null;
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  return 'document';
}
function imageAttachments(images: readonly unknown[]): Buffer[] {
  if (!Array.isArray(images) || images.length > MAX_NATIVE_IMAGE_ATTACHMENTS) throw new TypeError('Invalid native images');
  return images.map((image: unknown, index: number): Buffer => {
    const record: Readonly<Record<string, unknown>> = typeof image === 'object' && image !== null ? image as Readonly<Record<string, unknown>> : {};
    const mimeType = record.mimeType;
    const kind = attachmentKindForMime(mimeType);
    const extension = kind && typeof mimeType === 'string' ? NATIVE_ATTACHMENT_EXTENSIONS[mimeType] : null;
    const id = record.blobId;
    if (!extension || !kind || Object.hasOwn(record, 'data') || typeof id !== 'string' || !id.length || Buffer.byteLength(id) > 4096 || /\s/.test(id) || hasControlChars(id) || !id.isWellFormed()) throw new TypeError('Invalid native image');
    // Verified UserQueryAttachment.Blob.FileType: image=1, video=2, audio=4, PDF/XLSX=11, other documents=1.
    const fileType = kind === 'image'
      ? 1
      : kind === 'video'
        ? 2
        : kind === 'audio'
          ? 4
          : (mimeType === 'application/pdf' || mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ? 11 : 1);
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
  userTextBytes?: Buffer | undefined;
  images?: readonly NativeImageAttachmentInput[] | undefined;
  systemText?: string | undefined;
  modelId?: string | undefined;
  identifiers?: ClientGenerateIdentifiers | undefined;
  clientMetadata?: RequestMetadataOptions | undefined;
  temporaryChat?: boolean | undefined;
  smartModelSelection?: boolean | undefined;
  disableNativeTools?: boolean | undefined;
  generateMessageTree?: boolean | undefined;
  musicGeneration?: boolean | undefined;
  videoGeneration?: boolean | undefined;
  videoAspectRatio?: string | undefined;
  videoFormat?: string | undefined;
}

export function buildClientGenerate({ userText, userTextBytes, images = [], systemText, modelId, identifiers, clientMetadata, temporaryChat = false, smartModelSelection = false, disableNativeTools = true, generateMessageTree = false, musicGeneration = false, videoGeneration = false, videoAspectRatio = '16:9', videoFormat = 'mp4' }: ClientGenerateOptions = {}): Buffer {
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
  const queryParts: Buffer[] = [userTextBytes !== undefined ? message(1, userTextBytes) : string(1, userText), ...imageAttachments(images)];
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
  if (videoCompanionIds !== null) fields.push(message(35, packedVarintField(1, videoCompanionIds)));
  // Request-scoped protection, independent of temporary chat, tools and account preferences.
  fields.push(varintField(39, 1)); // isPersonalContextDisabled
  fields.push(varintField(55, 0), varintField(56, smartModelSelection ? 1 : 0));
  const output = Buffer.concat(fields);
  if (output.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds budget');
  return output;
}

const MAX_THOUGHT_SUMMARY_BYTES = 16384;
// Gemini 4 Neon emits non-tool thought-summary entries on field 6/8 when answering
// without invoking a tool: strictly { 1: <utf8 text>, 6: { 1: <identical utf8 text> } }
// with no field-2 ToolInvocation. Recognize only that exact benign shape where supported.
function extractThoughtSummaryText(statusFields: readonly ProtoField[]): string | null {
  if (statusFields.length !== 2) return null;
  const label = statusFields.find((f) => f.number === 1 && f.wire === 2);
  const wrapper = statusFields.find((f) => f.number === 6 && f.wire === 2);
  if (
    !label ||
    label.payload.length === 0 ||
    label.payload.length > MAX_THOUGHT_SUMMARY_BYTES ||
    !wrapper ||
    wrapper.payload.length > label.payload.length + 16
  ) {
    return null;
  }
  try {
    const text = utf8.decode(label.payload);
    if (
      !text.trim() ||
      !Buffer.from(text, 'utf8').equals(label.payload) ||
      hasNonWhitespaceControlChars(text) ||
      !/[^\s\p{Cf}]/u.test(text)
    ) {
      return null;
    }
    const wrapped = parse(wrapper.payload);
    const wrappedField = wrapped[0];
    const matches =
      wrapped.length === 1 &&
      wrappedField !== undefined &&
      wrappedField.number === 1 &&
      wrappedField.wire === 2 &&
      wrappedField.payload.equals(label.payload);
    return matches ? text.trim() : null;
  } catch {
    return null;
  }
}

function isThoughtSummaryStatus(statusFields: readonly ProtoField[]): boolean {
  return extractThoughtSummaryText(statusFields) !== null;
}

// ClientGenerateResponse uses 6/8. SavedGenerateResponse (Veo polling) uses repeated 5/6.
// No permission is inferred from the requested model, mode or a human-readable label.
const VIDEO_TOOL_IDS = new Set(['video_generation', 'veo', 'veo_tool', 'generate_video']);
function expectedInvocation(
  mode: string | null,
  toolId: string,
  final: boolean,
  { allowDataAnalysis = false }: { allowDataAnalysis?: boolean } = {},
): boolean {
  switch (mode) {
    case 'google':
      return toolId === 'google' || (allowDataAnalysis && toolId === 'data_analysis_tool');
    case 'youtube_tool':
      return toolId === mode;
    case 'video_generation':
      return VIDEO_TOOL_IDS.has(toolId);
    case 'music_generation':
      return toolId === 'music_gen';
    // Nano Banana 3 reports data_analysis_tool progress, not a final invocation.
    // A validated generated image is still required; never accept a final analysis call.
    case 'image_generation':
      return !final && toolId === 'data_analysis_tool';
    default:
      return false;
  }
}

export interface NativeToolReportEvent {
  channel: 'statusUpdate' | 'finalToolInvocations';
  toolId?: string | undefined;
  stateEnum: number | null;
}

export interface InspectedNativeToolReports {
  count: number;
  unexpected: number;
  unexpectedToolInvocations: number;
  events: NativeToolReportEvent[];
  thoughtSummaries?: string[] | undefined;
}

export const MAX_NATIVE_TOOL_STATUS_REPORTS = 256;

export function inspectNativeToolReports(
  fields: readonly ProtoField[],
  mode: string | null = null,
  remaining = MAX_NATIVE_TOOL_STATUS_REPORTS,
  { saved = false, hasImage = false, allowDataAnalysis = false }: { saved?: boolean; hasImage?: boolean; allowDataAnalysis?: boolean } = {},
): InspectedNativeToolReports {
  const progressField = saved ? 5 : 6;
  const finalField = saved ? 6 : 8;
  const events: NativeToolReportEvent[] = [];
  const thoughtSummaries: string[] = [];
  let count = 0;
  let unexpected = 0;
  let unexpectedToolInvocations = 0;
  const invalid = (): never => {
    throw Object.assign(new Error(), { code: 'INVALID_NATIVE_RESPONSE' });
  };
  const unique = (list: readonly ProtoField[], n: number, wire = 2): ProtoField | undefined =>
    findUniqueField(list, n, invalid, wire);
  if (!saved) unique(fields, progressField);
  for (const status of fields) {
    if (status.number !== progressField && status.number !== finalField) continue;
    if (++count > remaining) throw Object.assign(new Error(), { code: 'NATIVE_TOOL_STATUS_LIMIT' });
    if (status.wire !== 2) invalid();
    const final = status.number === finalField;
    const parts = parse(status.payload);
    const mutation = unique(parts, 4, 0); // LAMDAStatusUpdateResponse.mutatingOpStarted
    if (mutation && (mutation.payload.length !== 1 || mutation.payload[0] !== 0)) {
      unexpected++;
      if (mutation.payload.length === 1 && mutation.payload[0] === 1) unexpectedToolInvocations++;
    }
    const invocation = unique(parts, 2);
    if (!invocation) {
      // Nano Banana 3 ends its asset frame with an empty text marker (8.1).
      // No tool identity or other status field can be hidden in this exact shape.
      const firstPart = parts[0];
      const imageEnd =
        mode === 'image_generation' &&
        hasImage &&
        parts.length === 1 &&
        firstPart !== undefined &&
        firstPart.number === 1 &&
        firstPart.wire === 2 &&
        firstPart.payload.length === 0;
      if (final && !imageEnd && (mode === 'youtube_tool' || !isThoughtSummaryStatus(parts))) unexpected++;
      else if (!final && !saved && mode !== 'youtube_tool') {
        const summary = extractThoughtSummaryText(parts);
        if (summary !== null) thoughtSummaries.push(summary);
      }
      continue;
    }
    const tool = parse(invocation.payload);
    const id = unique(tool, 1);
    const state = unique(tool, 3, 0);
    if (id && id.payload.length > 128) invalid();
    const toolId = id ? utf8.decode(id.payload) : null;
    const validToolId = Boolean(toolId && id && Buffer.from(toolId, 'utf8').equals(id.payload));
    if (!validToolId || !toolId || !expectedInvocation(mode, toolId, final, { allowDataAnalysis })) {
      unexpected++;
      if (validToolId) unexpectedToolInvocations++;
      continue;
    }
    const rawState = state ? decodeVarint(state.payload) : null;
    const stateEnum = rawState === null ? null : typeof rawState === 'bigint' ? Number(rawState) : rawState;
    if (state && (stateEnum === null || !Number.isSafeInteger(stateEnum) || stateEnum > 0x7fffffff)) invalid();
    events.push({ channel: final ? 'finalToolInvocations' : 'statusUpdate', toolId, stateEnum });
  }
  return thoughtSummaries.length > 0
    ? { count, unexpected, unexpectedToolInvocations, events, thoughtSummaries }
    : { count, unexpected, unexpectedToolInvocations, events };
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
      default:
        unknownFieldNumbers.push(entry.number);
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
  const found = fields.find(f => f.number === number);
  if (!found) return { fields: [], malformed: false };
  if (found.wire !== 2) return { fields: [], malformed: true };
  return parseMessageStrict(found.payload);
}

/** Extract generated images from ClientGenerateResponse -> ModelResponse.message_tree (field 5)
 * -> MessageNode (field 1) -> ImageGenerationBlock (field 21) -> GeneratedImage (field 1).
 * Distinguishes absent fields from malformed nested protobuf payloads.
 */
export interface GeneratedImageSize {
  width: number;
  height: number;
}

export interface GeneratedImage {
  url: string;
  imageSize?: GeneratedImageSize | undefined;
  displaySize?: GeneratedImageSize | undefined;
  downloadSize?: GeneratedImageSize | undefined;
  distinctDownloadUrl?: boolean | undefined;
  mimeType?: string | undefined;
  imageId?: string | undefined;
  generator?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  fileSize?: number | undefined;
}

/** Traverse ModelResponse(1) -> message_tree(5) -> MessageNode(1) with strict malformed tracking. */
export const isPositiveSafeInt = (v: number | null): v is number =>
  v !== null && Number.isSafeInteger(v) && v > 0;

export interface StrictProtoReader {
  malformed: boolean;
  str(fields: readonly ProtoField[], number: number): string | null;
  msg(fields: readonly ProtoField[], number: number): readonly ProtoField[];
  parse(payload: Buffer): readonly ProtoField[] | null;
  sub(fields: readonly ProtoField[], number: number, onFields: (subFields: readonly ProtoField[]) => void, strictWire?: boolean): void;
  nodes(fields: readonly ProtoField[], onNode: (nodeFields: readonly ProtoField[]) => void): void;
}

export function createStrictReader(): StrictProtoReader {
  const reader: StrictProtoReader = {
    malformed: false,
    str(fields, number) {
      const res = optionalStringStrict(fields, number);
      if (res.malformed) reader.malformed = true;
      return res.value;
    },
    msg(fields, number) {
      const res = firstMessageFieldsStrict(fields, number);
      if (res.malformed) reader.malformed = true;
      return res.fields;
    },
    parse(payload) {
      const res = parseMessageStrict(payload);
      if (res.malformed) { reader.malformed = true; return null; }
      return res.fields;
    },
    sub(fields, number, onFields, strictWire = true) {
      if (forEachSubMessage(fields, number, onFields, strictWire)) reader.malformed = true;
    },
    nodes(fields, onNode) {
      if (forEachMessageNode(fields, onNode)) reader.malformed = true;
    },
  };
  return reader;
}

export function forEachSubMessage(
  fields: readonly ProtoField[],
  number: number,
  onFields: (subFields: readonly ProtoField[]) => void,
  strictWire = true,
): boolean {
  let malformed = false;
  for (const f of fields) {
    if (f.number !== number) continue;
    if (f.wire !== 2) {
      if (strictWire) malformed = true;
      continue;
    }
    const parsed = parseMessageStrict(f.payload);
    if (parsed.malformed) { malformed = true; continue; }
    onFields(parsed.fields);
  }
  return malformed;
}

export function forEachMessageNode(
  fields: readonly ProtoField[],
  onNode: (nodeFields: readonly ProtoField[]) => void,
): boolean {
  const r = createStrictReader();
  r.sub(fields, 1, (modelFields) => {
    r.sub(modelFields, 5, (treeFields) => {
      r.sub(treeFields, 1, onNode, false);
    }, false);
  }, false);
  return r.malformed;
}

/** Decode google.protobuf.Duration (seconds=1, nanos=2) into rounded milliseconds. */
export function decodeDurationMs(durationFields: readonly ProtoField[]): number | null {
  const durationSec = optionalScalar(durationFields, 1);
  const durationNanos = optionalScalar(durationFields, 2);
  const hasValidSec = durationSec !== null && Number.isSafeInteger(durationSec) && durationSec >= 0;
  const hasValidNanos = durationNanos !== null && Number.isSafeInteger(durationNanos) && durationNanos >= 0;
  return hasValidSec || hasValidNanos
    ? Math.round((hasValidSec ? durationSec : 0) * 1000 + (hasValidNanos ? durationNanos / 1e6 : 0))
    : null;
}

export interface DecodedGeneratedImages {
  images: GeneratedImage[];
  malformed: boolean;
  hasGeneratedImageEvidence: boolean;
}

function generatedImageSize(fields: readonly ProtoField[], ...path: number[]): GeneratedImageSize | null {
  let current: readonly ProtoField[] = fields;
  for (const n of path) {
    const found = current.find(f => f.number === n && f.wire === 2);
    if (!found) return null;
    const parsed = parseMessageStrict(found.payload);
    if (parsed.malformed) return null;
    current = parsed.fields;
  }
  const width = optionalScalar(current, 1);
  const height = optionalScalar(current, 2);
  return width !== null && height !== null && width > 0 && height > 0 && width <= 65535 && height <= 65535
    ? { width, height }
    : null;
}

// Opaque, turn-local Google download tickets must not end up in public assets,
// telemetry or serialized error objects. Only retain a bounded copy of field 3.
const imageDownloadTickets = new WeakMap<GeneratedImage, Buffer>();
export const imageDownloadTicket = (asset: GeneratedImage): Buffer | undefined => imageDownloadTickets.get(asset);

export function decodeGeneratedImagesDetailed(fields: readonly ProtoField[]): DecodedGeneratedImages {
  const images: GeneratedImage[] = [];
  const seenUrls = new Set<string>();
  const r = createStrictReader();
  let hasGeneratedImageEvidence = false;
  r.nodes(fields, (nodeFields) => {
    r.sub(nodeFields, 21, (blockFields) => {
      r.sub(blockFields, 1, (img) => {
        const payload3 = r.msg(img, 3);
        const content31 = r.msg(payload3, 1);
        const wrap311 = r.msg(content31, 1);
        const asset3114 = r.msg(wrap311, 4);
        const meta314 = r.msg(content31, 4);
        const dims = r.msg(asset3114, 16);
        const fileMeta8 = r.msg(img, 8);
        const url = optionalString(img, 1) || optionalString(asset3114, 4);
        const altDownloadUrl = optionalString(img, 2);
        const mimeType = optionalString(fileMeta8, 12) || optionalString(asset3114, 12);
        const imageId = optionalString(img, 10) || optionalString(content31, 9);
        const generator = optionalString(meta314, 19);
        const width = optionalScalar(dims, 1);
        const height = optionalScalar(dims, 2);
        const fileSize = optionalScalar(dims, 3);
        // Any recognized non-empty image attribute proves upstream started/committed
        // an image generation (even if URL is absent or in an unrecognized field),
        // preventing quota double-burn on transient retry.
        if (
          url ||
          altDownloadUrl ||
          imageId ||
          generator ||
          mimeType ||
          isPositiveSafeInt(width) ||
          isPositiveSafeInt(height) ||
          isPositiveSafeInt(fileSize)
        ) {
          hasGeneratedImageEvidence = true;
        }
        if (!url || seenUrls.has(url)) return;
        seenUrls.add(url);
        const imageSize = generatedImageSize(img, 14);
        const displaySize = generatedImageSize(fileMeta8, 16);
        const downloadSize = generatedImageSize(img, 9, 16);
        const entry: GeneratedImage = {
          url,
          ...(imageSize ? { imageSize } : {}),
          ...(displaySize ? { displaySize } : {}),
          ...(downloadSize ? { downloadSize } : {}),
          ...(altDownloadUrl && altDownloadUrl !== url ? { distinctDownloadUrl: true } : {}),
          ...(mimeType ? { mimeType } : {}),
          ...(imageId ? { imageId } : {}),
          ...(generator ? { generator } : {}),
          ...(isPositiveSafeInt(width) ? { width } : {}),
          ...(isPositiveSafeInt(height) ? { height } : {}),
          ...(isPositiveSafeInt(fileSize) ? { fileSize } : {}),
        };
        images.push(entry);
        const tickets = img.filter(f => f.number === 3);
        const ticket = tickets[0];
        if (tickets.length === 1 && ticket && ticket.wire === 2 && ticket.payload.length > 0 && ticket.payload.length <= 128 * 1024) {
          imageDownloadTickets.set(entry, Buffer.from(ticket.payload));
        }
      }, false);
    }, false);
  });
  return { images, malformed: r.malformed, hasGeneratedImageEvidence };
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
  const r = createStrictReader();
  let hasGeneratedTrackEvidence = false;
  r.nodes(fields, (nodeFields) => {
    r.sub(nodeFields, 38, (blockFields) => {
      r.sub(blockFields, 1, (wrapFields) => {
        r.sub(wrapFields, 1, (trk) => {
          const primaryUrl = r.str(trk, 1);
          const coverUrl = r.str(trk, 2);
          const meta3 = r.msg(trk, 3);
          const dur31 = r.msg(meta3, 1);
          const opts8 = r.msg(trk, 8);
          const durationMs = decodeDurationMs(dur31);
          const coverWidth = optionalScalar(meta3, 2);
          const coverHeight = optionalScalar(meta3, 3);

          // Any recognized non-empty track attribute proves upstream generated a track
          // (even if download options are malformed or missing), preventing quota double-burn.
          if (
            primaryUrl ||
            coverUrl ||
            isPositiveSafeInt(durationMs) ||
            isPositiveSafeInt(coverWidth) ||
            isPositiveSafeInt(coverHeight) ||
            opts8.some(f => f.number === 1)
          ) {
            hasGeneratedTrackEvidence = true;
          }

          const picked: Record<'exactAudio' | 'kindAudio' | 'exactVideo' | 'kindVideo', MusicDownloadOption | null> = {
            exactAudio: null, kindAudio: null, exactVideo: null, kindVideo: null,
          };

          r.sub(opts8, 1, (opt) => {
            const optUrlRes = optionalStringStrict(opt, 1);
            if (optUrlRes.malformed) { r.malformed = true; return; }
            const optUrl = optUrlRes.value;
            const optMime = optionalString(opt, 6);
            const optKind = optionalScalar(opt, 7);
            const optFilename = optionalString(opt, 8);
            if (!optUrl) return;
            const mimeLower = typeof optMime === 'string' ? optMime.trim().toLowerCase() : '';
            // Exact MIME match always wins; optKind is only a fallback when MIME is absent.
            // Never let an explicit incompatible MIME (e.g. audio/wav) clobber audio/mpeg.
            if (mimeLower === 'audio/mpeg') {
              if (!picked.exactAudio) picked.exactAudio = { url: optUrl, mimeType: 'audio/mpeg', filename: optFilename };
            } else if (mimeLower === 'video/mp4') {
              if (!picked.exactVideo) picked.exactVideo = { url: optUrl, mimeType: 'video/mp4', filename: optFilename };
            } else if (!mimeLower) {
              if (optKind === 2 && !picked.kindAudio) picked.kindAudio = { url: optUrl, mimeType: 'audio/mpeg', filename: optFilename };
              else if (optKind === 1 && !picked.kindVideo) picked.kindVideo = { url: optUrl, mimeType: 'video/mp4', filename: optFilename };
            }
          });

          const chosenAudio = picked.exactAudio || picked.kindAudio;
          const chosenVideo = picked.exactVideo || picked.kindVideo;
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
          if (!dedupeKey || seenKeys.has(dedupeKey)) return;
          seenKeys.add(dedupeKey);
          tracks.push({
            ...(audioUrl && audioMimeType ? { audioUrl, audioMimeType } : {}),
            ...(audioFilename ? { audioFilename } : {}),
            ...(videoUrl && videoMimeType ? { videoUrl, videoMimeType } : {}),
            ...(videoFilename ? { videoFilename } : {}),
            ...(coverUrl ? { coverUrl } : {}),
            ...(isPositiveSafeInt(coverWidth) ? { coverWidth } : {}),
            ...(isPositiveSafeInt(coverHeight) ? { coverHeight } : {}),
            ...(isPositiveSafeInt(durationMs) ? { durationMs } : {}),
          });
        });
      });
    });
  });
  return { tracks, malformed: r.malformed, hasGeneratedTrackEvidence };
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
  maxDecodedBytes: number;
  header: Buffer;
  headerBytes: number;
  expectedLength: number | null;
  expectedCompressed: boolean;
  payloadBuf: Buffer | null;
  payloadBytes: number;
  closed: boolean;

  constructor({ maxBytes = MAX_MESSAGE_BYTES, maxDecodedBytes = maxBytes }: { maxBytes?: number | undefined; maxDecodedBytes?: number | undefined } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_MESSAGE_BYTES) throw new RangeError('Invalid frame budget');
    if (!Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes < 1 || maxDecodedBytes > MAX_MESSAGE_BYTES) throw new RangeError('Invalid decoded frame budget');
    this.maxBytes = maxBytes;
    this.maxDecodedBytes = maxDecodedBytes;
    this.header = Buffer.allocUnsafe(5);
    this.headerBytes = 0;
    this.expectedLength = null;
    this.expectedCompressed = false;
    this.payloadBuf = null;
    this.payloadBytes = 0;
    this.closed = false;
  }
  push(bytes: Buffer): Buffer[] {
    if (this.closed) throw new Error('Reader already closed');
    if (!Buffer.isBuffer(bytes)) throw new TypeError('Expected Buffer');
    const frames: Buffer[] = [];
    let decodedBytes = 0;
    const decode = (payload: Buffer): Buffer => {
      const out = this.#decodeFrame(payload, this.maxDecodedBytes - decodedBytes);
      if (this.expectedCompressed) decodedBytes += out.length;
      return out;
    };
    let offset = 0;
    while (offset < bytes.length) {
      if (this.expectedLength === null) {
        const take = Math.min(5 - this.headerBytes, bytes.length - offset);
        bytes.copy(this.header, this.headerBytes, offset, offset + take);
        this.headerBytes += take;
        offset += take;
        if (this.headerBytes < 5) continue;
        const flag = this.header[0];
        if (flag !== 0 && flag !== 1) throw new Error('Invalid gRPC frame flag');
        this.expectedCompressed = flag === 1;
        const length = this.header.readUInt32BE(1);
        if (length > this.maxBytes) throw new RangeError('gRPC frame exceeds budget');
        if (length === 0) {
          frames.push(decode(Buffer.alloc(0)));
          this.headerBytes = 0;
          this.expectedCompressed = false;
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
        frames.push(decode(owned));
        this.headerBytes = 0;
        this.expectedLength = null;
        this.expectedCompressed = false;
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
        frames.push(decode(this.payloadBuf));
        this.payloadBuf = null;
        this.headerBytes = 0;
        this.expectedLength = null;
        this.expectedCompressed = false;
        this.payloadBytes = 0;
      }
    }
    return frames;
  }
  /** gzip-compressed gRPC message payloads stay bounded per frame and per push() output budget. */
  #decodeFrame(payload: Buffer, remainingBytes: number): Buffer {
    if (!this.expectedCompressed) return payload;
    if (payload.length === 0) throw new Error('Compressed gRPC frame is empty');
    if (remainingBytes < 1) throw new RangeError('gRPC decoded frame budget exceeded');
    return zlib.gunzipSync(payload, { maxOutputLength: remainingBytes });
  }
  finish(): void {
    this.closed = true;
    this.payloadBuf = null;
    if (this.headerBytes > 0 || this.expectedLength !== null) throw new Error('Truncated gRPC stream');
  }
}

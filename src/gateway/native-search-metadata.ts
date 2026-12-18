// Bounded native search/citation metadata decoder for inner ROBINModelResponse bytes.
// Safe pure decoding only: does NOT enable, advertise, or execute search.
// No network access, no HTML execution, no SSRF fetching.

import { parse } from "../../native-wire/protobuf.ts";
import { isSafeWebUrl } from "../image-url.ts";
export { isSafeWebUrl };

/** Budget and length limits for metadata parsing. */
export const METADATA_LIMITS = Object.freeze({
  MAX_INPUT_BYTES: 1024 * 1024, // 1 MiB default maximum input
  MAX_CITATIONS: 64, // <= 64 citations
  MAX_SOURCES: 64, // <= 64 renderable sources
  MAX_URL_LENGTH: 4096, // <= 4096 bytes for URLs
  MAX_TITLE_LENGTH: 1024, // bounded title string length
  MAX_SNIPPET_LENGTH: 4096, // bounded snippet string length
  MAX_ID_LENGTH: 512, // bounded id string length
  MAX_CATEGORY_LENGTH: 256, // bounded category name length
});

/** Standard fixed safe error codes (no raw payloads leaked). */
export const METADATA_ERROR_CODES = Object.freeze({
  MALFORMED_SEARCH_METADATA: "MALFORMED_SEARCH_METADATA",
  INPUT_TOO_LARGE: "METADATA_INPUT_TOO_LARGE",
  INVALID_WIRE_TYPE: "METADATA_INVALID_WIRE_TYPE",
  DUPLICATE_FIELD: "METADATA_DUPLICATE_FIELD",
  INVALID_UTF8: "METADATA_INVALID_UTF8",
  INVALID_RANGE: "METADATA_INVALID_RANGE",
  COUNT_EXCEEDED: "METADATA_COUNT_EXCEEDED",
  STRING_TOO_LONG: "METADATA_STRING_TOO_LONG",
});

/** 输入：固定错误码与通用消息；输出：安全错误对象；行为：不透传原始载荷。 */
export class NativeSearchMetadataError extends Error {
  code: string;
  constructor(
    code: string = METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA,
    message: string = "Malformed native search metadata",
  ) {
    super(message);
    this.name = "NativeSearchMetadataError";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new NativeSearchMetadataError(code, message);
}

type ProtoFieldList = ReturnType<typeof parse>;

export interface NativeSearchCitation {
  startIndex: number | null;
  endIndex: number | null;
  indexUnits: string;
  indexProvenance: string;
  link: string | null;
  citationType: number | null;
  untrustedHtmlTitle: string | null;
  citationId: string | null;
  faviconURL: string | null;
}
export type DecodedWebAction = { url: string; forceAccount: boolean | null } | { excludedUrl: string; forceAccount: true };
export interface NativeSearchWebSource {
  sourceId: string | null;
  url: string;
  sourceTitle: string | null;
  snippet: string | null;
  attributionTitle: string | null;
  attributionSubtitle: string | null;
  categoryName: string | null;
  iconURL: string | null;
  forceAccount: boolean | null;
}
export type RenderableSourceResult = NativeSearchWebSource | { excludedUrl: string; forceAccount: true } | null;
export interface NativeSearchMetadataResult {
  citations: NativeSearchCitation[];
  webSources: NativeSearchWebSource[];
  excludedUrls?: string[];
  counts: { citations: number; webSources: number; totalRawCitations: number; totalRawSources: number };
  evidenceLevel: string;
  searchEvidence: {
    evidenceLevel: string;
    metadataPresent: boolean;
    searchExecuted: null;
    executionProof: boolean;
    provenance: string;
    note: string;
  };
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/** Decode a varint from raw varint bytes (<= 10 bytes, no uint64 overflow or trailing bytes). */
function decodeVarint(bytes: Buffer): bigint {
  if (!bytes.length) fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Empty varint payload");
  let value = 0n;
  let shift = 0n;
  for (let i = 0; i < bytes.length; i++) {
    if (i > 9) fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Varint exceeds 10 bytes");
    const b = bytes[i] as number;
    if (i === 9 && b > 1) fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Varint overflows uint64");
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      if (i !== bytes.length - 1) fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Trailing bytes in varint payload");
      return value;
    }
    shift += 7n;
  }
  return fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Unterminated varint payload");
}

/** Decode a non-negative int32 varint (rejecting negative two's complement and > 2147483647). */
function decodeNonNegativeInt32(bytes: Buffer, label: string): number {
  const len = bytes.length;
  if (len >= 1 && len <= 4 && ((bytes[len - 1] as number) & 0x80) === 0) {
    let val = 0;
    for (let i = 0; i < len - 1; i++) {
      const b = bytes[i] as number;
      if ((b & 0x80) === 0) fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Trailing bytes in varint payload");
      val |= (b & 0x7f) << (i * 7);
    }
    return val | (((bytes[len - 1] as number) & 0x7f) << ((len - 1) * 7));
  }
  const raw = decodeVarint(bytes);
  if (BigInt.asIntN(64, raw) < 0n || raw > 2147483647n) {
    fail(METADATA_ERROR_CODES.INVALID_RANGE, `${label} is negative or exceeds int32 range`);
  }
  return Number(raw);
}

/** Decode a boolean varint (must be 0 or 1). */
function decodeBool(bytes: Buffer): boolean {
  if (bytes.length === 1 && (bytes[0] as number) <= 1) return bytes[0] === 1;
  const raw = decodeVarint(bytes);
  if (raw === 0n) return false;
  if (raw === 1n) return true;
  return fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Invalid boolean varint value");
}

/** Decode a UTF-8 string with fatal validation and byte length check. */
function decodeString(bytes: Buffer, maxLength: number, fieldName: string): string {
  if (bytes.length > maxLength) {
    fail(METADATA_ERROR_CODES.STRING_TOO_LONG, `${fieldName} exceeds maximum byte length`);
  }
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return fail(METADATA_ERROR_CODES.INVALID_UTF8, `Invalid UTF-8 sequence in ${fieldName}`);
  }
}

function decodeSafeUrl(bytes: Buffer, fieldName: string): string | null {
  const decoded = decodeString(bytes, METADATA_LIMITS.MAX_URL_LENGTH, fieldName);
  return isSafeWebUrl(decoded) ? decoded : null;
}

/** Canonicalize HTTP(S) URL identity for internal exclusion, title lookup, and dedup. */
export function canonicalWebUrlKey(urlString: unknown, { stripHash = false }: { stripHash?: boolean | undefined } = {}): string {
  if (typeof urlString !== "string") return "";
  const trimmed = urlString.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return trimmed;
    parsed.username = "";
    parsed.password = "";
    const trimmedHost = parsed.hostname.replace(/\.+$/, "");
    if (trimmedHost) parsed.hostname = trimmedHost;
    if (stripHash) parsed.hash = "";
    return parsed.href;
  } catch {
    return trimmed;
  }
}

export interface FieldSchemaRule { name: string; expectedWire: number; maxCount: number }
export type FieldSchema = Record<number, FieldSchemaRule | undefined>;

const CITATION_FIELD_SCHEMA: FieldSchema = Object.freeze({
  1: { name: "startIndex", expectedWire: 0, maxCount: 1 },
  2: { name: "endIndex", expectedWire: 0, maxCount: 1 },
  3: { name: "link", expectedWire: 2, maxCount: 1 },
  4: { name: "citationType", expectedWire: 0, maxCount: 1 },
  5: { name: "htmlTitle", expectedWire: 2, maxCount: 1 },
  6: { name: "citationId", expectedWire: 2, maxCount: 1 },
  7: { name: "faviconURL", expectedWire: 2, maxCount: 1 },
});

const SOURCE_FIELD_SCHEMA: FieldSchema = Object.freeze({
  1: { name: "sourceId", expectedWire: 2, maxCount: 1 },
  2: { name: "iconURL", expectedWire: 2, maxCount: 1 },
  3: { name: "attributionTitle", expectedWire: 2, maxCount: 1 },
  4: { name: "attributionSubtitle", expectedWire: 2, maxCount: 1 },
  5: { name: "sourceTitle", expectedWire: 2, maxCount: 1 },
  6: { name: "snippet", expectedWire: 2, maxCount: 1 },
  7: { name: "categoryName", expectedWire: 2, maxCount: 1 },
  8: { name: "webAction", expectedWire: 2, maxCount: 1 },
  9: { name: "openConversation", expectedWire: 2, maxCount: 1 },
  10: { name: "previewUploadedFile", expectedWire: 2, maxCount: 1 },
  11: { name: "openGmailAction", expectedWire: 2, maxCount: 1 },
  12: { name: "openByAppFunctionsAction", expectedWire: 2, maxCount: 1 },
  18: { name: "navigateToGeminiManageExtensions", expectedWire: 2, maxCount: 1 },
  25: { name: "openPersonalCurationDocumentAction", expectedWire: 2, maxCount: 1 },
});

const WEB_ACTION_FIELD_SCHEMA: FieldSchema = Object.freeze({
  1: { name: "URL", expectedWire: 2, maxCount: 1 },
  2: { name: "forceAccount", expectedWire: 0, maxCount: 1 },
});

const NON_WEB_ACTION_FIELD_NUMBERS = new Set([9, 10, 11, 12, 18, 25]);

/** Parse protobuf bytes and validate known field wire types and duplicates; tolerate unknown fields. */
function parseAndValidate(payload: Buffer, schema: FieldSchema, containerName: string, parseErrorMessage: string): ProtoFieldList {
  let fields!: ProtoFieldList;
  try {
    fields = parse(payload);
  } catch {
    fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, parseErrorMessage);
  }
  let seen = 0;
  for (const f of fields) {
    const rule = schema[f.number];
    if (!rule) continue;
    if (f.wire !== rule.expectedWire) {
      fail(
        METADATA_ERROR_CODES.INVALID_WIRE_TYPE,
        `Field ${rule.name} (number ${String(f.number)}) in ${containerName} has invalid wire type ${String(f.wire)}, expected ${String(rule.expectedWire)}`,
      );
    }
    const bit = 1 << f.number;
    if (seen & bit) {
      fail(METADATA_ERROR_CODES.DUPLICATE_FIELD, `Duplicate field ${rule.name} (number ${String(f.number)}) in ${containerName}`);
    }
    seen |= bit;
  }
  return fields;
}

function decodeCitation(payload: Buffer): NativeSearchCitation {
  const fields = parseAndValidate(payload, CITATION_FIELD_SCHEMA, "ROBINCitation", "Failed to parse citation protobuf message");
  let startIndex: number | null = null;
  let endIndex: number | null = null;
  let link: string | null = null;
  let citationType: number | null = null;
  let untrustedHtmlTitle: string | null = null;
  let citationId: string | null = null;
  let faviconURL: string | null = null;

  for (const f of fields) {
    switch (f.number) {
      case 1: startIndex = decodeNonNegativeInt32(f.payload, "Offset"); break;
      case 2: endIndex = decodeNonNegativeInt32(f.payload, "Offset"); break;
      case 3: link = decodeSafeUrl(f.payload, "citation link"); break;
      case 4: citationType = decodeNonNegativeInt32(f.payload, "Enum value"); break;
      case 5: untrustedHtmlTitle = decodeString(f.payload, METADATA_LIMITS.MAX_TITLE_LENGTH, "citation htmlTitle"); break;
      case 6: citationId = decodeString(f.payload, METADATA_LIMITS.MAX_ID_LENGTH, "citation citationId"); break;
      case 7: faviconURL = decodeSafeUrl(f.payload, "citation faviconURL"); break;
      default: break;
    }
  }

  if (startIndex !== null && endIndex !== null && endIndex < startIndex) {
    fail(METADATA_ERROR_CODES.INVALID_RANGE, "endIndex cannot be less than startIndex");
  }

  return {
    startIndex,
    endIndex,
    indexUnits: "unknown",
    indexProvenance: "raw_native_unknown_units",
    link,
    citationType,
    untrustedHtmlTitle,
    citationId,
    faviconURL,
  };
}

function decodeWebAction(payload: Buffer): DecodedWebAction | null {
  const fields = parseAndValidate(payload, WEB_ACTION_FIELD_SCHEMA, "ROBINLinkAction_WebAction", "Failed to parse webAction protobuf message");
  let rawUrl: string | null = null;
  let forceAccount: boolean | null = null;

  for (const f of fields) {
    if (f.number === 1) rawUrl = decodeString(f.payload, METADATA_LIMITS.MAX_URL_LENGTH, "webAction URL");
    else if (f.number === 2) forceAccount = decodeBool(f.payload);
  }

  if (!rawUrl) return null;
  if (!isSafeWebUrl(rawUrl)) {
    return forceAccount === true ? { excludedUrl: rawUrl, forceAccount: true } : null;
  }
  return { url: rawUrl, forceAccount };
}

function decodeRenderableSource(payload: Buffer): RenderableSourceResult {
  const fields = parseAndValidate(payload, SOURCE_FIELD_SCHEMA, "ROBINRenderableSource", "Failed to parse renderable source protobuf message");
  let webActionField: ProtoFieldList[number] | null = null;
  let hasNonWebAction = false;
  let sourceId: string | null = null;
  let iconURL: string | null = null;
  let attributionTitle: string | null = null;
  let attributionSubtitle: string | null = null;
  let sourceTitle: string | null = null;
  let snippet: string | null = null;
  let categoryName: string | null = null;

  for (const f of fields) {
    if (f.number === 8) {
      webActionField = f;
    } else if (NON_WEB_ACTION_FIELD_NUMBERS.has(f.number)) {
      hasNonWebAction = true;
    } else {
      switch (f.number) {
        case 1: sourceId = decodeString(f.payload, METADATA_LIMITS.MAX_ID_LENGTH, "sourceId"); break;
        case 2: iconURL = decodeSafeUrl(f.payload, "iconURL"); break;
        case 3: attributionTitle = decodeString(f.payload, METADATA_LIMITS.MAX_TITLE_LENGTH, "attributionTitle"); break;
        case 4: attributionSubtitle = decodeString(f.payload, METADATA_LIMITS.MAX_TITLE_LENGTH, "attributionSubtitle"); break;
        case 5: sourceTitle = decodeString(f.payload, METADATA_LIMITS.MAX_TITLE_LENGTH, "sourceTitle"); break;
        case 6: snippet = decodeString(f.payload, METADATA_LIMITS.MAX_SNIPPET_LENGTH, "snippet"); break;
        case 7: categoryName = decodeString(f.payload, METADATA_LIMITS.MAX_CATEGORY_LENGTH, "categoryName"); break;
        default: break;
      }
    }
  }

  if (!webActionField) return null;
  if (hasNonWebAction) {
    try {
      const mixedAction = decodeWebAction(webActionField.payload);
      if (mixedAction?.forceAccount === true) {
        const excludedUrl = "excludedUrl" in mixedAction ? mixedAction.excludedUrl : mixedAction.url;
        if (excludedUrl) return { excludedUrl, forceAccount: true };
      }
    } catch {
      // Mixed/non-web actions continue to be ignored on malformed web subfields.
    }
    return null;
  }

  const webAction = decodeWebAction(webActionField.payload);
  if (!webAction) return null;
  if ("excludedUrl" in webAction) return { excludedUrl: webAction.excludedUrl, forceAccount: true };

  return {
    sourceId,
    url: webAction.url,
    sourceTitle,
    snippet,
    attributionTitle,
    attributionSubtitle,
    categoryName,
    iconURL,
    forceAccount: webAction.forceAccount,
  };
}

export interface BoundedNativeSearchMetadataOptions {
  maxInputBytes: number;
  maxCitations: number;
  maxSources: number;
}

const DEFAULT_METADATA_OPTIONS: Readonly<BoundedNativeSearchMetadataOptions> = Object.freeze({
  maxInputBytes: METADATA_LIMITS.MAX_INPUT_BYTES,
  maxCitations: METADATA_LIMITS.MAX_CITATIONS,
  maxSources: METADATA_LIMITS.MAX_SOURCES,
});

function boundedOptions(optionsInput: unknown): BoundedNativeSearchMetadataOptions {
  if (optionsInput === undefined) return DEFAULT_METADATA_OPTIONS;
  if (!optionsInput || typeof optionsInput !== "object" || Array.isArray(optionsInput)) {
    fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Invalid metadata limits");
  }
  const optionsRecord = optionsInput as Record<string, unknown>;
  let result: BoundedNativeSearchMetadataOptions | null = null;
  for (const key of Object.keys(optionsRecord)) {
    if (!Object.hasOwn(DEFAULT_METADATA_OPTIONS, key)) {
      fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Invalid metadata limits");
    }
    const k = key as keyof BoundedNativeSearchMetadataOptions;
    const value = optionsRecord[k];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > DEFAULT_METADATA_OPTIONS[k]) {
      fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Invalid metadata limits");
    }
    result ??= { ...DEFAULT_METADATA_OPTIONS };
    result[k] = value;
  }
  return result ?? DEFAULT_METADATA_OPTIONS;
}

/** 输入：模型响应字节与上限选项；输出：引用/来源元数据；行为：纯解码不执行搜索。 */
export function decodeNativeSearchMetadata(
  modelResponseBytes: unknown,
  optionsInput?: unknown,
): NativeSearchMetadataResult {
  return decodeNativeSearchMetadataInternal(modelResponseBytes, null, optionsInput);
}

/** 输入：模型响应字节与已解析字段列表；输出：引用/来源元数据；行为：复用已解析字段避免重复解码。 */
export function decodeNativeSearchMetadataFromFields(
  modelResponseBytes: unknown,
  preParsedFields: ProtoFieldList,
  optionsInput?: unknown,
): NativeSearchMetadataResult {
  return decodeNativeSearchMetadataInternal(modelResponseBytes, preParsedFields, optionsInput);
}

function decodeNativeSearchMetadataInternal(
  modelResponseBytes: unknown,
  preParsedFields: ProtoFieldList | null,
  optionsInput?: unknown,
): NativeSearchMetadataResult {
  const options = boundedOptions(optionsInput);
  let bytes: Buffer;
  if (Buffer.isBuffer(modelResponseBytes)) {
    bytes = modelResponseBytes;
  } else if (modelResponseBytes instanceof Uint8Array) {
    bytes = Buffer.from(modelResponseBytes.buffer, modelResponseBytes.byteOffset, modelResponseBytes.byteLength);
  } else {
    return fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Expected Buffer or Uint8Array for modelResponseBytes");
  }

  if (bytes.length > options.maxInputBytes) {
    fail(METADATA_ERROR_CODES.INPUT_TOO_LARGE, "Input exceeds maximum byte budget");
  }

  let fields!: ProtoFieldList;
  if (preParsedFields !== null) {
    fields = preParsedFields;
  } else {
    try {
      fields = parse(bytes);
    } catch {
      fail(METADATA_ERROR_CODES.MALFORMED_SEARCH_METADATA, "Failed to parse model response protobuf wire format");
    }
  }

  let rawCitationCount = 0;
  let rawSourceCount = 0;

  // Pre-count repeated fields to enforce limits before expensive decoding
  for (const f of fields) {
    if (f.number === 6) {
      if (f.wire !== 2) {
        fail(METADATA_ERROR_CODES.INVALID_WIRE_TYPE, `ModelResponse citation field 6 has invalid wire type ${String(f.wire)}, expected 2`);
      }
      if (++rawCitationCount > options.maxCitations) {
        fail(METADATA_ERROR_CODES.COUNT_EXCEEDED, "Citation count exceeds maximum allowed limit");
      }
    } else if (f.number === 14) {
      if (f.wire !== 2) {
        fail(METADATA_ERROR_CODES.INVALID_WIRE_TYPE, `ModelResponse renderable source field 14 has invalid wire type ${String(f.wire)}, expected 2`);
      }
      if (++rawSourceCount > options.maxSources) {
        fail(METADATA_ERROR_CODES.COUNT_EXCEEDED, "Renderable source count exceeds maximum allowed limit");
      }
    }
  }

  const citations: NativeSearchCitation[] = [];
  const webSources: NativeSearchWebSource[] = [];
  const excludedUrls: string[] = [];
  let excludedSeen: Set<string> | null = null;

  if (rawCitationCount > 0 || rawSourceCount > 0) {
    for (const f of fields) {
      if (f.number === 6) {
        citations.push(decodeCitation(f.payload));
      } else if (f.number === 14) {
        const source = decodeRenderableSource(f.payload);
        if (source === null) continue;
        if ("excludedUrl" in source) {
          const canonicalExcluded = canonicalWebUrlKey(source.excludedUrl);
          if (canonicalExcluded) {
            excludedSeen ??= new Set<string>();
            if (!excludedSeen.has(canonicalExcluded)) {
              excludedSeen.add(canonicalExcluded);
              excludedUrls.push(canonicalExcluded);
            }
          }
        } else {
          webSources.push(source);
        }
      }
    }
  }

  const hasMetadata = citations.length > 0 || webSources.length > 0;

  return {
    citations,
    webSources,
    ...(excludedUrls.length ? { excludedUrls } : {}),
    counts: {
      citations: citations.length,
      webSources: webSources.length,
      totalRawCitations: rawCitationCount,
      totalRawSources: rawSourceCount,
    },
    evidenceLevel: "METADATA_DESCRIPTOR_ONLY",
    searchEvidence: {
      evidenceLevel: "METADATA_DESCRIPTOR_ONLY",
      metadataPresent: hasMetadata,
      searchExecuted: null,
      executionProof: false,
      provenance: "passive_metadata_descriptor_only",
      note: "Presence of citations or renderable sources is passive metadata evidence only and does NOT constitute proof that an external search was executed.",
    },
  };
}

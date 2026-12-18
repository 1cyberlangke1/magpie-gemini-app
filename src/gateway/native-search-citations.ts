import { canonicalWebUrlKey, isSafeWebUrl } from './native-search-metadata.ts';
import { isRecord } from './native-evidence.ts';
import { stripGroundingSpanMarkers } from '../tool-protocol.ts';
import { replaceControlCharsWithSpace } from '../text-guards.ts';

export const INTERNAL_RAW_ANSWER = Symbol('nativeSearchInternalRawAnswer');

export const CITATION_LIMITS = Object.freeze({
  MAX_ANNOTATIONS: 64,
  MAX_TITLE_CHARS: 512,
});

/** 输入：文本与上限；输出：安全截断文本；行为：不切开代理对高位。 */
function sliceCodeUnitsSafe(text: string, maxChars: number = CITATION_LIMITS.MAX_TITLE_CHARS): string {
  if (text.length <= maxChars) return text;
  let cut = text.slice(0, maxChars);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

function cleanPlainTitle(value: unknown, { stripHtml = false }: { stripHtml?: boolean | undefined } = {}): string {
  if (typeof value !== 'string' || !value.isWellFormed()) return '';
  let text = stripHtml ? value.replace(/<[^>]*>/g, '') : value;
  text = replaceControlCharsWithSpace(text).replace(/\s+/g, ' ').trim();
  return sliceCodeUnitsSafe(text, CITATION_LIMITS.MAX_TITLE_CHARS);
}

function hostnameFallback(url: string): string {
  try {
    return sliceCodeUnitsSafe(new URL(url).hostname, CITATION_LIMITS.MAX_TITLE_CHARS) || 'source';
  } catch {
    return 'source';
  }
}

/** 输入：报告对象；输出：过滤后的引用/来源/标题映射；行为：排除强制账户与不安全 URL。 */
export interface NativeSearchCitationInput {
  link: string;
  title?: unknown;
  untrustedHtmlTitle?: unknown;
  startIndex?: unknown;
  endIndex?: unknown;
  frameIndex?: unknown;
  [key: string]: unknown;
}
export interface NativeSearchWebSourceInput {
  url: string;
  sourceTitle?: unknown;
  title?: unknown;
  attributionTitle?: unknown;
  frameIndex?: unknown;
  forceAccount?: unknown;
  [key: string]: unknown;
}
interface FilteredReportMetadata {
  citations: NativeSearchCitationInput[];
  webSources: NativeSearchWebSourceInput[];
  sourceTitles: Map<string, string>;
}
type CanonicalUrlKeyFn = (url: string, options?: { stripHash?: boolean | undefined }) => string;

function createCanonicalUrlMemo(): CanonicalUrlKeyFn {
  const fullCache = new Map<string, string>();
  const baseCache = new Map<string, string>();
  return (url: string, options?: { stripHash?: boolean | undefined }): string => {
    const stripHash = options?.stripHash === true;
    const cache = stripHash ? baseCache : fullCache;
    const cached = cache.get(url);
    if (cached !== undefined) return cached;
    const computed = canonicalWebUrlKey(url, stripHash ? { stripHash: true } : undefined);
    cache.set(url, computed);
    return computed;
  };
}

/** Single O(L) forward scan mapping sorted unique UTF-8 byte offsets in `buf` to UTF-16 code-unit lengths. */
function buildUtf8ToUtf16Map(buf: Buffer, offsets: Iterable<number>): Map<number, number> {
  const unique = Array.from(new Set(offsets))
    .filter((n) => Number.isSafeInteger(n) && n >= 0 && n <= buf.length)
    .sort((a, b) => a - b);
  const map = new Map<number, number>();
  if (!unique.length) return map;

  let targetIdx = 0;
  let bytePos = 0;
  let utf16Pos = 0;

  while (targetIdx < unique.length && unique[targetIdx] === 0) {
    map.set(0, 0);
    targetIdx++;
  }

  while (bytePos < buf.length && targetIdx < unique.length) {
    const b0 = buf[bytePos] as number;
    let seqLen = 1;
    let utf16Step = 1;
    if (b0 < 0x80) {
      seqLen = 1;
      utf16Step = 1;
    } else if ((b0 & 0xe0) === 0xc0) {
      seqLen = 2;
      utf16Step = 1;
    } else if ((b0 & 0xf0) === 0xe0) {
      seqLen = 3;
      utf16Step = 1;
    } else if ((b0 & 0xf8) === 0xf0) {
      seqLen = 4;
      utf16Step = 2;
    }
    const complete = bytePos + seqLen <= buf.length;
    const nextBytePos = complete ? bytePos + seqLen : buf.length;
    while (targetIdx < unique.length && (unique[targetIdx] as number) < nextBytePos) {
      map.set(unique[targetIdx] as number, utf16Pos + 1);
      targetIdx++;
    }
    bytePos = nextBytePos;
    utf16Pos += complete ? utf16Step : 1;
    while (targetIdx < unique.length && unique[targetIdx] === bytePos) {
      map.set(bytePos, utf16Pos);
      targetIdx++;
    }
  }
  return map;
}

function collectCitationOffsets(citations: readonly NativeSearchCitationInput[], maxByteLen: number): number[] {
  const offsets: number[] = [];
  for (const citation of citations) {
    const start = citation.startIndex;
    const end = citation.endIndex;
    if (
      typeof start === 'number' &&
      typeof end === 'number' &&
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      start >= 0 &&
      end >= start &&
      end <= maxByteLen
    ) {
      offsets.push(start, end);
    }
  }
  return offsets;
}

function filterReportMetadata(report: unknown, canonicalUrl: CanonicalUrlKeyFn = createCanonicalUrlMemo()): FilteredReportMetadata {
  const reportRecord: Record<string, unknown> = isRecord(report) ? report : {};
  const lastTextFrameIndex = reportRecord.lastTextFrameIndex;
  const minFrame = Number.isInteger(lastTextFrameIndex) && typeof lastTextFrameIndex === 'number' ? lastTextFrameIndex : 0;
  const frameOk = (item: unknown): boolean => {
    const itemRecord: Record<string, unknown> = isRecord(item) ? item : {};
    const frameIndex = itemRecord.frameIndex;
    return minFrame === 0
      ? (frameIndex === undefined || (Number.isInteger(frameIndex) && typeof frameIndex === 'number' && frameIndex >= 0))
      : (Number.isInteger(frameIndex) && typeof frameIndex === 'number' && frameIndex >= minFrame);
  };

  const rawSources: unknown[] = Array.isArray(reportRecord.webSources) ? reportRecord.webSources : [];
  const excludedUrls = new Set<string>();
  const excludedBaseUrls = new Set<string>();
  const addExcludedUrl = (url: unknown): void => {
    if (typeof url !== 'string' || !url) return;
    excludedUrls.add(canonicalUrl(url));
    let parsed: URL;
    try { parsed = new URL(url.trim()); } catch { return; }
    if (!parsed.hash) excludedBaseUrls.add(canonicalUrl(url, { stripHash: true }));
  };
  for (const srcRaw of rawSources) {
    const src: Record<string, unknown> = isRecord(srcRaw) ? srcRaw : {};
    if (typeof src.url === 'string' && src.forceAccount === true) {
      addExcludedUrl(src.url);
    }
  }
  for (const url of Array.isArray(reportRecord.excludedUrls) ? reportRecord.excludedUrls : []) {
    addExcludedUrl(url);
  }
  const isExcludedUrl = (url: string): boolean => (
    excludedUrls.has(canonicalUrl(url))
    || excludedBaseUrls.has(canonicalUrl(url, { stripHash: true }))
  );

  const webSources: NativeSearchWebSourceInput[] = [];
  for (const srcRaw of rawSources) {
    const src: Record<string, unknown> = isRecord(srcRaw) ? srcRaw : {};
    if (!frameOk(src) || typeof src.url !== 'string') continue;
    if (src.forceAccount === true || isExcludedUrl(src.url)) continue;
    if (isSafeWebUrl(src.url)) webSources.push(src as NativeSearchWebSourceInput);
  }

  const citations: NativeSearchCitationInput[] = [];
  for (const citRaw of Array.isArray(reportRecord.citations) ? reportRecord.citations : []) {
    const cit: Record<string, unknown> = isRecord(citRaw) ? citRaw : {};
    if (!frameOk(cit) || typeof cit.link !== 'string' || !isSafeWebUrl(cit.link) || isExcludedUrl(cit.link)) continue;
    citations.push(cit as NativeSearchCitationInput);
  }

  const sourceTitles = new Map<string, string>();
  for (const src of webSources) {
    const key = canonicalUrl(src.url);
    if (sourceTitles.has(key)) continue;
    const title = cleanPlainTitle(src.sourceTitle)
      || cleanPlainTitle(src.title)
      || cleanPlainTitle(src.attributionTitle);
    if (title) sourceTitles.set(key, title);
  }

  return { citations, webSources, sourceTitles };
}

function resolveTitle(
  url: string,
  { sourceTitles, directTitle, untrustedHtmlTitle, canonicalUrl = canonicalWebUrlKey }: {
    sourceTitles?: Map<string, string> | undefined;
    directTitle?: unknown;
    untrustedHtmlTitle?: unknown;
    canonicalUrl?: CanonicalUrlKeyFn | undefined;
  } = {},
): string {
  return cleanPlainTitle(directTitle)
    || sourceTitles?.get(canonicalUrl(url))
    || cleanPlainTitle(untrustedHtmlTitle, { stripHtml: true })
    || hostnameFallback(url);
}

export interface RawSpanMapper {
  mode: string;
  remap: ((start: number, end: number) => [number, number] | null) | null;
}
function buildRawSpanMapper(answerText: string, report: unknown, citations: readonly NativeSearchCitationInput[] = []): RawSpanMapper {
  const rawAnswer = isRecord(report) ? (report as { [key: symbol]: unknown })[INTERNAL_RAW_ANSWER] : undefined;
  if (typeof rawAnswer !== 'string' || rawAnswer === answerText) {
    return { mode: 'identity', remap: null };
  }
  let stripped;
  try {
    stripped = stripGroundingSpanMarkers(rawAnswer);
  } catch {
    return { mode: 'unmappable', remap: null };
  }
  if (stripped.text !== answerText || !stripped.strippedRanges.length) {
    return { mode: 'unmappable', remap: null };
  }
  const rawBuf = Buffer.from(rawAnswer, 'utf8');
  const rawByteLen = rawBuf.length;
  const rawIsAscii = rawByteLen === rawAnswer.length;
  const rawOffsetMap = rawIsAscii ? null : buildUtf8ToUtf16Map(rawBuf, collectCitationOffsets(citations, rawByteLen));
  const ranges = stripped.strippedRanges;
  const rangeCount = ranges.length;
  const prefixRemoved = new Int32Array(rangeCount + 1);
  for (let i = 0; i < rangeCount; i++) {
    const [rStart, rEnd] = ranges[i] as [number, number];
    prefixRemoved[i + 1] = (prefixRemoved[i] as number) + (rEnd - rStart);
  }
  const isUtf8Boundary = (offset: number): boolean => offset === 0 || offset === rawByteLen || ((rawBuf[offset] as number) & 0xc0) !== 0x80;
  const mapRawChar = (rawIdx: number): number => {
    let lo = 0, hi = rangeCount;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((ranges[mid] as [number, number])[0] < rawIdx) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return rawIdx;
    const prevIdx = lo - 1;
    const [rStart, rEnd] = ranges[prevIdx] as [number, number];
    const removed = rawIdx < rEnd
      ? (prefixRemoved[prevIdx] as number) + (rawIdx - rStart)
      : (prefixRemoved[lo] as number);
    return rawIdx - removed;
  };
  return {
    mode: 'mapped',
    remap(start: number, end: number): [number, number] | null {
      if (end > rawByteLen || !isUtf8Boundary(start) || !isUtf8Boundary(end)) return null;
      const rawStartChar = rawIsAscii ? start : (rawOffsetMap?.get(start) ?? rawBuf.subarray(0, start).toString('utf8').length);
      const rawEndChar = rawIsAscii ? end : (rawOffsetMap?.get(end) ?? rawBuf.subarray(0, end).toString('utf8').length);
      const startUtf16 = mapRawChar(rawStartChar);
      const endUtf16 = mapRawChar(rawEndChar);
      if (startUtf16 < 0 || endUtf16 < startUtf16 || endUtf16 > answerText.length) return null;
      return [startUtf16, endUtf16];
    },
  };
}

function resolveSpan(
  answerText: string,
  answerBuf: Buffer,
  citation: { startIndex?: unknown; endIndex?: unknown } | null,
  url: string,
  spanMapper: RawSpanMapper | null = null,
  utf16OffsetMap: Map<number, number> | null = null,
  findUrlOffset: ((targetUrl: string) => number) | null = null,
): [number, number] {
  const fallback = (): [number, number] => {
    const literalIndex = findUrlOffset ? findUrlOffset(url) : answerText.indexOf(url);
    return literalIndex >= 0
      ? [literalIndex, literalIndex + url.length]
      : [answerText.length, answerText.length];
  };

  const start = citation?.startIndex;
  const end = citation?.endIndex;
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return fallback();
  }

  if (spanMapper?.mode === 'unmappable') {
    return fallback();
  }
  if (spanMapper?.mode === 'mapped') {
    return spanMapper.remap?.(start, end) ?? fallback();
  }

  const byteLen = answerBuf.length;
  if (byteLen === answerText.length) {
    return end <= answerText.length ? [start, end] : fallback();
  }

  if (end > byteLen) return fallback();
  const isUtf8Boundary = (offset: number): boolean => offset === 0 || offset === byteLen || ((answerBuf[offset] as number) & 0xc0) !== 0x80;
  if (!isUtf8Boundary(start) || !isUtf8Boundary(end)) return fallback();

  const startUtf16 = utf16OffsetMap?.get(start) ?? answerBuf.subarray(0, start).toString('utf8').length;
  const endUtf16 = utf16OffsetMap?.get(end) ?? answerBuf.subarray(0, end).toString('utf8').length;
  if (endUtf16 < startUtf16 || endUtf16 > answerText.length) return fallback();
  return [startUtf16, endUtf16];
}

/** Map safe, final-frame native_search citations and webSources to bounded OpenAI url_citation objects. */
export interface NativeSearchAnnotation {
  type: string;
  url: string;
  title: string;
  start_index: number;
  end_index: number;
}
export interface NativeSearchSourceEntry { url: string; title: string }

/** Single-pass extraction of both url_citation annotations and unique web sources from final-frame metadata. */
export function extractNativeSearchAnnotationsAndSources(
  answerText: unknown,
  report: unknown,
): { annotations: NativeSearchAnnotation[]; sources: NativeSearchSourceEntry[] } {
  const text = typeof answerText === 'string' ? answerText : '';
  const answerBuf = Buffer.from(text, 'utf8');
  const canonicalUrl = createCanonicalUrlMemo();
  const { citations, webSources, sourceTitles } = filterReportMetadata(report, canonicalUrl);
  const spanMapper = citations.length ? buildRawSpanMapper(text, report, citations) : null;
  const utf16OffsetMap =
    citations.length && spanMapper?.mode === 'identity' && answerBuf.length !== text.length
      ? buildUtf8ToUtf16Map(answerBuf, collectCitationOffsets(citations, answerBuf.length))
      : null;

  const annotations: NativeSearchAnnotation[] = [];
  const sources: NativeSearchSourceEntry[] = [];
  const seenAnnotations = new Set<string>();
  const citedUrls = new Set<string>();
  const seenSourceUrls = new Set<string>();

  const pushAnnotation = (url: string, title: string, [start_index, end_index]: [number, number]): void => {
    if (annotations.length >= CITATION_LIMITS.MAX_ANNOTATIONS) return;
    const canonical = canonicalUrl(url);
    const key = `${canonical}\0${String(start_index)}\0${String(end_index)}`;
    if (seenAnnotations.has(key)) return;
    seenAnnotations.add(key);
    citedUrls.add(canonical);
    annotations.push({ type: 'url_citation', url, title, start_index, end_index });
  };

  const pushSource = (url: string, title: string): void => {
    if (sources.length >= CITATION_LIMITS.MAX_ANNOTATIONS) return;
    const canonical = canonicalUrl(url);
    if (seenSourceUrls.has(canonical)) return;
    seenSourceUrls.add(canonical);
    sources.push({ url, title });
  };

  for (const citation of citations) {
    const needAnn = annotations.length < CITATION_LIMITS.MAX_ANNOTATIONS;
    const needSrc = sources.length < CITATION_LIMITS.MAX_ANNOTATIONS;
    if (!needAnn && !needSrc) break;
    const url = citation.link;
    const title = resolveTitle(url, {
      sourceTitles,
      directTitle: citation.title,
      untrustedHtmlTitle: citation.untrustedHtmlTitle,
      canonicalUrl,
    });
    if (needAnn) pushAnnotation(url, title, resolveSpan(text, answerBuf, citation, url, spanMapper, utf16OffsetMap));
    if (needSrc) pushSource(url, title);
  }

  let urlIndex: Map<string, number[]> | null = null;
  const originEndRe = /[/?#]/;
  const originScanRe = /https?:\/\/[^/?#\s<>()[\]{}"'`,;]+/g;
  const findUrlOffset = (targetUrl: string): number => {
    if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
      return text.indexOf(targetUrl);
    }
    const schemeEnd = targetUrl.indexOf('://') + 3;
    const relEnd = originEndRe.exec(targetUrl.slice(schemeEnd));
    const origin = relEnd ? targetUrl.slice(0, schemeEnd + relEnd.index) : targetUrl;
    if (/[\s<>()[\]{}"'`,;]/.test(origin)) {
      return text.indexOf(targetUrl);
    }
    if (urlIndex === null) {
      urlIndex = new Map<string, number[]>();
      originScanRe.lastIndex = 0;
      for (let m = originScanRe.exec(text); m !== null; m = originScanRe.exec(text)) {
        const key = m[0];
        let bucket = urlIndex.get(key);
        if (!bucket) { bucket = []; urlIndex.set(key, bucket); }
        bucket.push(m.index);
      }
    }
    const bucket = urlIndex.get(origin);
    if (!bucket) return -1;
    for (let i = 0; i < bucket.length; i++) {
      const pos = bucket[i] as number;
      if (text.startsWith(targetUrl, pos)) return pos;
    }
    return -1;
  };
  for (const src of webSources) {
    const needAnn = annotations.length < CITATION_LIMITS.MAX_ANNOTATIONS;
    const needSrc = sources.length < CITATION_LIMITS.MAX_ANNOTATIONS;
    if (!needAnn && !needSrc) break;
    const canonical = canonicalUrl(src.url);
    const wantAnn = needAnn && !citedUrls.has(canonical);
    const wantSrc = needSrc && !seenSourceUrls.has(canonical);
    if (!wantAnn && !wantSrc) continue;
    const title = resolveTitle(src.url, {
      sourceTitles,
      directTitle: src.sourceTitle || src.title || src.attributionTitle,
      canonicalUrl,
    });
    if (wantAnn) pushAnnotation(src.url, title, resolveSpan(text, answerBuf, null, src.url, null, null, findUrlOffset));
    if (wantSrc) pushSource(src.url, title);
  }

  return { annotations, sources };
}


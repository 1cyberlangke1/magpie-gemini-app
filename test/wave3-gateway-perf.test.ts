import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lengthDelimited, parse, varintField } from '../native-wire/protobuf.ts';
import { decodeNativeSearchMetadata, decodeNativeSearchMetadataFromFields } from '../src/gateway/native-search-metadata.ts';
import { inspectNativeToolReports } from '../native-wire/robin-current.ts';
import {
  INTERNAL_RAW_ANSWER,
  extractNativeSearchAnnotationsAndSources,
} from '../src/gateway/native-search-citations.ts';
import { startNativeVideoGeneration } from '../src/gateway/native-video-generation.ts';
import type { NormalizedVideoGenerationRequest } from '../src/gateway/native-video-request.ts';
import { createImageBlobCache } from '../src/gateway/image-upload.ts';
import {
  createAttachmentByteBudget,
  loadLocalOrInlineImagePartsAsync,
  readLocalImageBoundedAsync,
} from '../extensions/mcp/media-attachments.ts';
import type { ValidatedImageCache } from '../extensions/mcp/media-attachments.ts';
import { createValidatedImageCache } from '../src/image-input.ts';
import { protocolError } from '../src/tool-protocol.ts';
import type { NativeTransportEvent } from '../src/gateway/native-transport.ts';

const strField = (n: number, value: string | Buffer): Buffer =>
  lengthDelimited(n, Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8'));

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// 1. Search-metadata pre-parsed fields & BOM / invalid UTF-8 rejection
void test('decodeNativeSearchMetadata reuses pre-parsed modelFields without re-parsing bytes', () => {
  const citation = lengthDelimited(
    6,
    Buffer.concat([
      varintField(1, 0),
      varintField(2, 5),
      strField(3, 'https://example.com/article'),
      strField(5, 'Example Article'),
    ]),
  );
  const webAction = lengthDelimited(8, strField(1, 'https://example.com/article'));
  const source = lengthDelimited(14, Buffer.concat([strField(5, 'Example Source'), webAction]));
  const modelBytes = Buffer.concat([strField(2, 'text'), citation, source]);
  const parsed = parse(modelBytes);

  const direct = decodeNativeSearchMetadata(modelBytes);
  const reused = decodeNativeSearchMetadataFromFields(modelBytes, parsed);

  assert.deepEqual(reused, direct);
  assert.equal(reused.citations.length, 1);
  assert.equal(reused.webSources.length, 1);

  // Passing an intentionally unparseable buffer alongside valid pre-parsed fields proves parse(bytes) was skipped.
  const reusedWithoutReparse = decodeNativeSearchMetadataFromFields(Buffer.from([0xff, 0xff]), parsed);
  assert.equal(reusedWithoutReparse.citations.length, 1);
  assert.equal(reusedWithoutReparse.webSources.length, 1);
});

void test('inspectNativeToolReports accepts valid UTF-8 thought summaries and rejects BOM or invalid UTF-8', () => {
  const buildResponseWithStatus = (labelBytes: Buffer) =>
    parse(
      lengthDelimited(
        8,
        Buffer.concat([lengthDelimited(1, labelBytes), lengthDelimited(6, lengthDelimited(1, labelBytes))]),
      ),
    );

  assert.equal(inspectNativeToolReports(buildResponseWithStatus(Buffer.from('Thinking about the answer', 'utf8'))).unexpected, 0);
  assert.equal(inspectNativeToolReports(buildResponseWithStatus(Buffer.from('思考中 🚀', 'utf8'))).unexpected, 0);

  // Leading 3-byte UTF-8 BOM must be rejected as unexpected tool report.
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Thinking', 'utf8')]);
  assert.equal(inspectNativeToolReports(buildResponseWithStatus(withBom)).unexpected, 1);

  // Invalid UTF-8 bytes must be rejected as unexpected tool report.
  const invalidUtf8 = Buffer.from([0x54, 0x68, 0xff, 0xfe]);
  assert.equal(inspectNativeToolReports(buildResponseWithStatus(invalidUtf8)).unexpected, 1);
});

// 3. Citation UTF-8 -> UTF-16 index parity (ASCII, 2-byte, 3-byte CJK, 4-byte emoji, mid-codepoint, grounding markers)
void test('mapNativeSearchAnnotations maintains exact UTF-8 to UTF-16 parity across ASCII, 2-byte, CJK, emoji, and mid-codepoint offsets', () => {
  const answer = 'Hello café 世界 🚀 end!';
  const buf = Buffer.from(answer, 'utf8');
  const expectedUtf16 = (byteOffset: number): number => buf.subarray(0, byteOffset).toString('utf8').length;

  // Compute exact byte spans for each segment
  const segments = ['Hello', 'café', '世界', '🚀', 'end!'];
  const citations = segments.map((seg, idx) => {
    const charStart = answer.indexOf(seg);
    const charEnd = charStart + seg.length;
    const startIndex = Buffer.byteLength(answer.slice(0, charStart), 'utf8');
    const endIndex = Buffer.byteLength(answer.slice(0, charEnd), 'utf8');
    return {
      link: `https://example.com/${String(idx)}`,
      title: `Source ${String(idx)}`,
      startIndex,
      endIndex,
    };
  });

  // Add a mid-codepoint citation (byte inside '🚀') which must fall back to [answer.length, answer.length]
  const emojiByteStart = Buffer.byteLength(answer.slice(0, answer.indexOf('🚀')), 'utf8');
  citations.push({
    link: 'https://example.com/mid',
    title: 'Mid Codepoint',
    startIndex: emojiByteStart + 1,
    endIndex: emojiByteStart + 3,
  });

  const annotations = extractNativeSearchAnnotationsAndSources(answer, { citations, webSources: [] }).annotations;
  assert.equal(annotations.length, segments.length + 1);

  for (let i = 0; i < segments.length; i++) {
    const cit = citations[i];
    const ann = annotations[i];
    assert.ok(cit);
    assert.ok(ann);
    assert.equal(ann.start_index, expectedUtf16(cit.startIndex));
    assert.equal(ann.end_index, expectedUtf16(cit.endIndex));
    assert.equal(answer.slice(ann.start_index, ann.end_index), segments[i]);
  }

  // Mid-codepoint citation falls back to end of answer text
  const midAnn = annotations[segments.length];
  assert.ok(midAnn);
  assert.equal(midAnn.start_index, answer.length);
  assert.equal(midAnn.end_index, answer.length);

  // Also test INTERNAL_RAW_ANSWER grounding-span remapping with multibyte CJK + emoji
  const rawAnswer = '前缀[span_1](start_span)中文🚀[span_1](end_span)后缀';
  const cleanAnswer = '前缀中文🚀后缀';
  const rawStart = Buffer.byteLength('前缀[span_1](start_span)', 'utf8');
  const rawEnd = Buffer.byteLength('前缀[span_1](start_span)中文🚀', 'utf8');
  const mappedReport: Record<string | symbol, unknown> = {
    citations: [
      { link: 'https://example.com/raw', title: 'Raw', startIndex: rawStart, endIndex: rawEnd },
    ],
    webSources: [],
    [INTERNAL_RAW_ANSWER]: rawAnswer,
  };
  const mappedAnns = extractNativeSearchAnnotationsAndSources(cleanAnswer, mappedReport).annotations;
  assert.equal(mappedAnns.length, 1);
  const mappedFirst = mappedAnns[0];
  assert.ok(mappedFirst);
  assert.equal(cleanAnswer.slice(mappedFirst.start_index, mappedFirst.end_index), '中文🚀');
});

// 4. readLocalImageBoundedAsync exact / shrink / TOCTOU-grow & single inline decode with imageCache
void test('readLocalImageBoundedAsync handles exact, shrink, and TOCTOU-grow files', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave3-media-'));
  const filePath = path.join(tmpDir, 'sample.png');
  try {
    await fs.promises.writeFile(filePath, TINY_PNG);

    // Exact size
    const asyncBytes = await readLocalImageBoundedAsync(filePath, createAttachmentByteBudget(1024));
    assert.deepEqual(asyncBytes, TINY_PNG);

    const realStats = await fs.promises.stat(filePath);
    const makeFakeStats = (reportedSize: number): fs.Stats => {
      const cloned = Object.create(Object.getPrototypeOf(realStats) as object) as fs.Stats;
      Object.assign(cloned, realStats, { size: reportedSize });
      return cloned;
    };

    // Mock FileHandle to deterministically simulate TOCTOU shrink and TOCTOU grow without filesystem race
    const originalOpen = fs.promises.open;
    const makeFakeHandle = (reportedSize: number, actualBytes: Buffer): fs.promises.FileHandle => {
      let pos = 0;
      return {
        stat: () => Promise.resolve(makeFakeStats(reportedSize)),
        read: (buffer: Buffer, offset: number, length: number) => {
          const remaining = actualBytes.length - pos;
          const n = Math.max(0, Math.min(length, remaining));
          if (n > 0) {
            actualBytes.copy(buffer, offset, pos, pos + n);
            pos += n;
          }
          return Promise.resolve({ bytesRead: n, buffer });
        },
        close: () => Promise.resolve(),
      } as unknown as fs.promises.FileHandle;
    };

    try {
      // Shrink case: stat reports 100 bytes, actual file only has 40 bytes
      const shrunk = TINY_PNG.subarray(0, 40);
      fs.promises.open = () => Promise.resolve(makeFakeHandle(100, shrunk));
      const readShrunk = await readLocalImageBoundedAsync(filePath, createAttachmentByteBudget(1024));
      assert.deepEqual(readShrunk, shrunk);

      // TOCTOU-grow within budget: stat reports 20 bytes, actual file has full TINY_PNG (67 bytes)
      fs.promises.open = () => Promise.resolve(makeFakeHandle(20, TINY_PNG));
      const readGrown = await readLocalImageBoundedAsync(filePath, createAttachmentByteBudget(1024));
      assert.deepEqual(readGrown, TINY_PNG);

      // TOCTOU-grow exceeding budget: stat reports 20 bytes, budget is 30 bytes, actual file is 67 bytes
      fs.promises.open = () => Promise.resolve(makeFakeHandle(20, TINY_PNG));
      await assert.rejects(
        () => readLocalImageBoundedAsync(filePath, createAttachmentByteBudget(30)),
        (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'IMAGES_TOO_LARGE',
      );
    } finally {
      fs.promises.open = originalOpen;
    }
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

void test('loadLocalOrInlineImagePartsAsync decodes inline data URL once via imageCache and tracks exact byte budget', async () => {
  const realCache = createValidatedImageCache();
  let decodeCalls = 0;
  const spyCache: ValidatedImageCache = {
    get size() { return realCache.size; },
    decodeDataUrl(url: string) {
      decodeCalls++;
      return realCache.decodeDataUrl(url);
    },
    encodeBytes(bytes: Buffer, mimeType: string) {
      return realCache.encodeBytes(bytes, mimeType);
    },
    encodeDocumentBytes(bytes: Buffer, mimeType: string) {
      return realCache.encodeDocumentBytes(bytes, mimeType);
    },
  };

  const dataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
  const budget = createAttachmentByteBudget(1024);
  const parts = await loadLocalOrInlineImagePartsAsync([{ url: dataUrl }], { imageCache: spyCache, byteBudget: budget });

  assert.equal(parts.length, 1);
  assert.equal(decodeCalls, 1);
  assert.equal(budget.usedBytes, TINY_PNG.length);
  const firstPart = parts[0];
  assert.ok(firstPart);
  assert.equal(firstPart.image_url?.url, dataUrl);
});

// 5. Veo resolveNativeImageAttachments dedup + retry + cache hit
void test('startNativeVideoGeneration uses resolveNativeImageAttachments for dedup, reset retry, and blobCache reuse', async () => {
  const blobCache = createImageBlobCache();
  const normalizedRequest: NormalizedVideoGenerationRequest = {
    model: 'veo',
    modelSpec: {
      id: 'veo',
      routingModel: 'veo',
      modeCategory: 6,
      thinkingLevel: 1,
      smartModelSelection: false,
    },
    prompt: 'A cat walking on clouds',
    effectivePrompt: 'A cat walking on clouds',
    aspectRatio: '16:9',
    format: 'mp4',
    mimeType: 'video/mp4',
    includeThumbnail: false,
    outputPath: null,
    thumbnailOutputPath: null,
    images: [
      { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 },
      { data: Buffer.from(TINY_PNG), mimeType: 'image/png', width: 1, height: 1 }, // duplicate image in same batch
    ],
  };

  let uploadCalls = 0;
  const batchSizes: number[] = [];
  const uploadImages = (
    _token: unknown,
    images: ReadonlyArray<{ data: Buffer; mimeType: string }>,
  ) => {
    uploadCalls++;
    batchSizes.push(images.length);
    if (uploadCalls === 1) {
      return Promise.reject(protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502));
    }
    return Promise.resolve(images.map((img, i) => ({ blobId: `blob-${String(i)}`, mimeType: img.mimeType })));
  };

  const makePendingFrame = (): Buffer => {
    const convIds = lengthDelimited(2, Buffer.concat([strField(1, 'c_testconv123'), strField(2, 'r_testreq123')]));
    const videoPending = lengthDelimited(2, strField(1, 'Generating your video...'));
    const generatedVideo = lengthDelimited(1, videoPending);
    const videoBlock = lengthDelimited(38, generatedVideo);
    const messageNode = lengthDelimited(1, videoBlock);
    const messageTree = lengthDelimited(5, messageNode);
    const modelResp = lengthDelimited(1, Buffer.concat([strField(1, 'rc_resp123'), messageTree]));
    const clientResp = lengthDelimited(1, Buffer.concat([modelResp, convIds]));
    return lengthDelimited(1003, clientResp);
  };

  const observedTurnImages: Array<Array<{ blobId: string; mimeType: string }>> = [];
  const openTurn = (_token: string, opts: { images?: Array<{ blobId: string; mimeType: string }> }) => {
    observedTurnImages.push(opts.images ?? []);
    const events: AsyncIterable<NativeTransportEvent> = {
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield { type: 'frame', bytes: makePendingFrame() };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      },
    };
    return { events, cancel: () => {} };
  };

  type StartOpts = NonNullable<Parameters<typeof startNativeVideoGeneration>[2]>;

  // Run 1: dedup (batch size 1 instead of 2) + NATIVE_IMAGE_UPLOAD_RESET retry (2 upload calls)
  const first = await startNativeVideoGeneration('test-access-token', normalizedRequest, {
    accountId: 'acct-1',
    blobCache,
    uploadImages,
    openTurn: openTurn as StartOpts['openTurn'],
  });
  assert.equal(first.pending.length, 1);
  assert.equal(uploadCalls, 2);
  assert.deepEqual(batchSizes, [1, 1]);
  const firstTurnImages = observedTurnImages[0];
  assert.ok(firstTurnImages);
  assert.deepEqual(firstTurnImages.map((img) => img.blobId), ['blob-0', 'blob-0']);

  // Run 2: same account + token + images -> 100% cache hit, 0 upload calls
  const second = await startNativeVideoGeneration('test-access-token', normalizedRequest, {
    accountId: 'acct-1',
    blobCache,
    uploadImages,
    openTurn: openTurn as StartOpts['openTurn'],
  });
  assert.equal(second.pending.length, 1);
  assert.equal(uploadCalls, 2);
  const secondTurnImages = observedTurnImages[1];
  assert.ok(secondTurnImages);
  assert.deepEqual(secondTurnImages.map((img) => img.blobId), ['blob-0', 'blob-0']);
});

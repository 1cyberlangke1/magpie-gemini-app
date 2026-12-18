import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lengthDelimited, parse, varintField } from '../native-wire/protobuf.ts';
import {
  compileConsumerTools,
  decodeConsumerOperation,
  ConsumerToolError,
} from '../native-wire/consumer-tool-codec.ts';
import { decodeNativeSearchMetadata } from '../src/gateway/native-search-metadata.ts';
import { isThoughtSummaryStatus } from '../src/gateway/native-evidence.ts';
import {
  INTERNAL_RAW_ANSWER,
  mapNativeSearchAnnotations,
} from '../src/gateway/native-search-citations.ts';
import { startNativeVideoGeneration } from '../src/gateway/native-video-generation.ts';
import type { NormalizedVideoGenerationRequest } from '../src/gateway/native-video-request.ts';
import { createImageBlobCache } from '../src/gateway/image-upload.ts';
import { createMcpDispatcher } from '../src/gateway/mcp-dispatcher.ts';
import {
  createAttachmentByteBudget,
  loadLocalOrInlineImageParts,
  readLocalImageBounded,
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
  const reused = decodeNativeSearchMetadata(modelBytes, parsed);

  assert.deepEqual(reused, direct);
  assert.equal(reused.citations.length, 1);
  assert.equal(reused.webSources.length, 1);

  // Passing an intentionally unparseable buffer alongside valid pre-parsed fields proves parse(bytes) was skipped.
  const reusedWithoutReparse = decodeNativeSearchMetadata(Buffer.from([0xff, 0xff]), parsed);
  assert.equal(reusedWithoutReparse.citations.length, 1);
  assert.equal(reusedWithoutReparse.webSources.length, 1);
});

void test('isThoughtSummaryStatus accepts valid UTF-8 and rejects BOM or invalid UTF-8', () => {
  const buildStatus = (labelBytes: Buffer) =>
    parse(Buffer.concat([lengthDelimited(1, labelBytes), lengthDelimited(6, lengthDelimited(1, labelBytes))]));

  assert.equal(isThoughtSummaryStatus(buildStatus(Buffer.from('Thinking about the answer', 'utf8'))), true);
  assert.equal(isThoughtSummaryStatus(buildStatus(Buffer.from('思考中 🚀', 'utf8'))), true);

  // Leading 3-byte UTF-8 BOM must be rejected.
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Thinking', 'utf8')]);
  assert.equal(isThoughtSummaryStatus(buildStatus(withBom)), false);

  // Invalid UTF-8 bytes must be rejected.
  const invalidUtf8 = Buffer.from([0x54, 0x68, 0xff, 0xfe]);
  assert.equal(isThoughtSummaryStatus(buildStatus(invalidUtf8)), false);
});

// 2. consumer-tool-codec round-trip + toolChoice: 'none'
void test('consumer-tool-codec round-trips nested arguments and short-circuits cloning for toolChoice none', () => {
  const nestedSchema = {
    type: 'object',
    properties: {
      mode: { anyOf: [{ type: 'string', const: 'fast' }, { type: 'string', const: 'deep' }] },
      count: { type: 'integer', minimum: 1, maximum: 10 },
      enabled: { type: 'boolean' },
      tags: { type: 'array', items: { type: 'string' } },
      meta: {
        type: 'object',
        properties: { note: { type: 'string', nullable: true } },
        required: ['note'],
        additionalProperties: false,
      },
    },
    required: ['mode', 'count', 'enabled', 'tags', 'meta'],
    additionalProperties: false,
  };
  let stringifyTraps = 0;
  Object.defineProperty(nestedSchema, 'toJSON', {
    enumerable: false,
    value() {
      stringifyTraps++;
      return { ...nestedSchema };
    },
  });

  const tools = [
    {
      type: 'function',
      function: {
        name: 'run_check',
        description: 'Run a structured check',
        parameters: nestedSchema,
      },
    },
  ];

  // toolChoice: 'none' validates schemas/duplicates without cloning via JSON.stringify.
  const noneRegistry = compileConsumerTools(tools, 'none');
  assert.equal(noneRegistry.size, 0);
  assert.equal(stringifyTraps, 0);

  // Duplicate tool name is still rejected even when toolChoice === 'none'.
  assert.throws(
    () => compileConsumerTools([tools[0], tools[0]], 'none'),
    (err: unknown) => err instanceof ConsumerToolError && err.code === 'INVALID_TOOL_DECLARATION',
  );

  // toolChoice: 'auto' compiles and clones schemas for runtime validation.
  const registry = compileConsumerTools(tools, 'auto');
  assert.equal(registry.size, 1);
  assert.equal(stringifyTraps, 1);

  const encodeDouble = (n: number): Buffer => {
    const buf = Buffer.allocUnsafe(8);
    buf.writeDoubleLE(n, 0);
    return Buffer.concat([Buffer.from([(2 << 3) | 1]), buf]);
  };
  const encodeStructEntry = (k: string, valMsg: Buffer): Buffer =>
    lengthDelimited(1, Buffer.concat([strField(1, k), lengthDelimited(2, valMsg)]));
  const encodeStringVal = (v: string): Buffer => strField(3, v);
  const encodeBoolVal = (b: boolean): Buffer => varintField(4, b ? 1 : 0);
  const encodeNullVal = (): Buffer => varintField(1, 0);
  const encodeListVal = (items: Buffer[]): Buffer =>
    lengthDelimited(6, Buffer.concat(items.map((item) => lengthDelimited(1, item))));
  const encodeStructVal = (entries: Buffer[]): Buffer =>
    lengthDelimited(5, Buffer.concat(entries));

  const argsStruct = Buffer.concat([
    encodeStructEntry('mode', encodeStringVal('deep')),
    encodeStructEntry('count', encodeDouble(3)),
    encodeStructEntry('enabled', encodeBoolVal(true)),
    encodeStructEntry('tags', encodeListVal([encodeStringVal('a'), encodeStringVal('b')])),
    encodeStructEntry('meta', encodeStructVal([encodeStructEntry('note', encodeNullVal())])),
  ]);
  const callEntry = lengthDelimited(
    1,
    Buffer.concat([
      strField(1, 'run_check'),
      strField(2, 'call-123'),
      lengthDelimited(3, argsStruct),
    ]),
  );
  const opId = lengthDelimited(1, Buffer.from([1, 2, 3, 4]));
  const opBytes = lengthDelimited(
    1,
    Buffer.concat([
      lengthDelimited(1, opId),
      lengthDelimited(3, lengthDelimited(1082, callEntry)),
    ]),
  );

  const decoded = decodeConsumerOperation(opBytes, registry);
  assert.equal(decoded.ended, false);
  assert.equal(decoded.calls.length, 1);
  const firstCall = decoded.calls[0];
  assert.ok(firstCall);
  assert.equal(firstCall.name, 'run_check');
  assert.equal(firstCall.functionId, 'call-123');
  assert.deepEqual(JSON.parse(firstCall.argumentsJson), {
    mode: 'deep',
    count: 3,
    enabled: true,
    tags: ['a', 'b'],
    meta: { note: null },
  });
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

  const annotations = mapNativeSearchAnnotations(answer, { citations, webSources: [] });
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
  const mappedAnns = mapNativeSearchAnnotations(cleanAnswer, mappedReport);
  assert.equal(mappedAnns.length, 1);
  const mappedFirst = mappedAnns[0];
  assert.ok(mappedFirst);
  assert.equal(cleanAnswer.slice(mappedFirst.start_index, mappedFirst.end_index), '中文🚀');
});

// 4. readLocalImageBoundedAsync exact / shrink / TOCTOU-grow & single inline decode with imageCache
void test('readLocalImageBounded and readLocalImageBoundedAsync handle exact, shrink, and TOCTOU-grow files', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave3-media-'));
  const filePath = path.join(tmpDir, 'sample.png');
  try {
    await fs.promises.writeFile(filePath, TINY_PNG);

    // Exact size (sync + async)
    const syncBytes = readLocalImageBounded(filePath, createAttachmentByteBudget(1024));
    const asyncBytes = await readLocalImageBoundedAsync(filePath, createAttachmentByteBudget(1024));
    assert.deepEqual(syncBytes, TINY_PNG);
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

void test('loadLocalOrInlineImageParts decodes inline data URL once via imageCache and tracks exact byte budget', () => {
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
  const parts = loadLocalOrInlineImageParts([{ url: dataUrl }], { imageCache: spyCache, byteBudget: budget });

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

// 6. mcp-dispatcher pre-aborted signal + initialize capability reset
void test('mcp-dispatcher skips callTool on pre-aborted signal and resets clientSupportsMcpApps on initialize', async () => {
  let callToolInvocations = 0;
  const dispatcher = createMcpDispatcher({
    toolHandlers: {
      tools: [
        { name: 'public_tool', description: 'Public', inputSchema: { type: 'object', properties: {} } },
        {
          name: 'app_only_tool',
          description: 'App only',
          inputSchema: { type: 'object', properties: {} },
          _meta: { ui: { visibility: ['app'] } },
        },
      ],
      callTool: () => {
        callToolInvocations++;
        return Promise.resolve({ content: [{ type: 'text', text: 'ok' }] });
      },
    },
  });

  // Pre-aborted signal must return null without calling toolHandlers.callTool
  const preAborted = new AbortController();
  preAborted.abort(new Error('already aborted'));
  const abortedResult = await dispatcher.handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'public_tool', arguments: {} } },
    { signal: preAborted.signal },
  );
  assert.equal(abortedResult, null);
  assert.equal(callToolInvocations, 0);

  // Initialize WITH MCP Apps capability -> app_only_tool visible
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } },
  });
  const listWithApps = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) as {
    result: { tools: Array<{ name: string }> };
  };
  assert.deepEqual(
    listWithApps.result.tools.map((t) => t.name),
    ['public_tool', 'app_only_tool'],
  );

  // Re-initialize WITHOUT MCP Apps capability -> resets clientSupportsMcpApps to false
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'initialize',
    params: { capabilities: {} },
  });
  const listAfterReset = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' }) as {
    result: { tools: Array<{ name: string }> };
  };
  assert.deepEqual(
    listAfterReset.result.tools.map((t) => t.name),
    ['public_tool'],
  );

  const blockedCall = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'app_only_tool', arguments: {} },
  }) as { result: { isError: boolean } };
  assert.equal(blockedCall.result.isError, true);
  assert.equal(callToolInvocations, 0);
});

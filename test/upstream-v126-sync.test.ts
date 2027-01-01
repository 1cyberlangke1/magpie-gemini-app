import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { MAX_IMAGE_GEN_REFERENCE_IMAGES } from '../src/gateway/native-image-reference.ts';
import { normalizeImageGenerationRequest } from '../src/gateway/native-image-generation.ts';
import { decodeDocumentDataUrl } from '../src/image-input.ts';
import { buildClientGenerate } from '../native-wire/robin-current.ts';
import { frameInfo } from '../src/native-response-frame.ts';
import { lengthDelimited, parse, varintField } from '../native-wire/protobuf.ts';
import { normalizeToolCallId } from '../src/prompt-tool-schema.ts';
import { normalizeChatRequest } from '../src/openai-contract.ts';
import { TINY_PNG_DATA_URL } from './native-image-fixture.ts';
import {
  buildToolInstruction,
  compileToolPolicy,
  createToolCallSplitter,
  extractLiteralSelfLinks,
  flattenMessages,
} from '../src/tool-protocol.ts';
import { TOOL_ERRORS, toolRecoveryInstruction } from '../src/gateway/automatic-recovery.ts';
import { fetchGoogleWatermark, updateGoogleWatermark } from '../src/gateway/subscription.ts';
import { formatOpenCodeErrorMessage } from '../extensions/opencode/fetch-request.ts';
import {
  parseOpenCodeSsePrefixBufferBytes,
  resolveOpenCodeSsePrefixBufferBytes,
} from '../extensions/opencode/fetch.ts';
import { startPageServer } from '../extensions/opencode/page-server.ts';
import { ContinuationCache } from '../src/gateway/continuation-cache.ts';

// Minimal valid ZIP bytes with local file header (PK\x03\x04) + EOCD (PK\x05\x06).
const MINIMAL_OOXML_ZIP = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  Buffer.alloc(16),
  Buffer.from([0x50, 0x4b, 0x05, 0x06]),
  Buffer.alloc(18),
]);

function faultCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
}

function grpcFrame(payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header[0] = 0;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function createFakeH2Connect(
  responsePayload: Buffer,
  onRequestBody?: (body: Buffer) => void,
) {
  return () => {
    const session = Object.assign(new EventEmitter(), {
      destroyed: false,
      closed: false,
      request() {
        const chunks: Buffer[] = [];
        const stream = Object.assign(new EventEmitter(), {
          destroyed: false,
          write(chunk: Buffer | Uint8Array) {
            chunks.push(Buffer.from(chunk));
            return true;
          },
          end(chunk?: Buffer | Uint8Array) {
            if (chunk) chunks.push(Buffer.from(chunk));
            const raw = Buffer.concat(chunks);
            if (onRequestBody && raw.length >= 5) {
              onRequestBody(raw.subarray(5));
            }
            queueMicrotask(() => {
              stream.emit('response', { ':status': 200, 'content-type': 'application/grpc' });
              stream.emit('data', grpcFrame(responsePayload));
              stream.emit('trailers', { 'grpc-status': '0' });
              stream.emit('end');
            });
          },
          close() {
            stream.destroyed = true;
          },
          destroy() {
            stream.destroyed = true;
          },
        });
        return stream;
      },
      close(cb?: () => void) {
        session.closed = true;
        cb?.();
      },
      destroy() {
        session.destroyed = true;
      },
    });
    return session as never;
  };
}

void test('v1.24 #87: Nano Banana reference image cap raised to 10', () => {
  assert.equal(MAX_IMAGE_GEN_REFERENCE_IMAGES, 10);
  const ok = normalizeImageGenerationRequest({
    prompt: 'Make a collage',
    images: Array(10).fill(TINY_PNG_DATA_URL),
  });
  assert.equal(ok.images.length, 10);
  assert.throws(
    () =>
      normalizeImageGenerationRequest({
        prompt: 'Too many',
        images: Array(11).fill(TINY_PNG_DATA_URL),
      }),
    (err) => faultCode(err) === 'IMAGE_COUNT_EXCEEDED',
  );
});

void test('v1.24 #89: tool-arg URL unlinking strips auto-linked URLs while preserving caller literals', () => {
  const policy = compileToolPolicy([
    {
      type: 'function',
      function: {
        name: 'fetch_page',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            note: { type: 'string' },
            items: { type: 'array', items: { type: 'string' } },
          },
          required: ['url'],
        },
      },
    },
  ]);

  const preserveSelfLinks = extractLiteralSelfLinks({
    messages: [
      {
        role: 'user',
        content: 'Keep literal [https://keep.example.com/doc](https://keep.example.com/doc) in note.',
      },
    ],
  });
  assert.ok(preserveSelfLinks !== null);
  assert.equal(preserveSelfLinks.has('[https://keep.example.com/doc](https://keep.example.com/doc)'), true);

  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const splitter = createToolCallSplitter({
    policy,
    preserveSelfLinks,
  });

  const payload = JSON.stringify({
    name: 'fetch_page',
    arguments: {
      url: '[https://auto.example.com/path](https://auto.example.com/path)',
      note: 'see [https://keep.example.com/doc](https://keep.example.com/doc) and [https://other.example.com](https://other.example.com)',
      items: ['[http://a.test/x](http://a.test/x)'],
    },
  });
  for (const ev of [...splitter.push(`\`\`\`tool_call\n${payload}\n\`\`\``), ...splitter.flush()]) {
    if (ev.type === 'call') {
      calls.push({
        name: ev.call.function.name,
        args: JSON.parse(ev.call.function.arguments) as Record<string, unknown>,
      });
    }
  }

  assert.equal(calls.length, 1);
  const firstCall = calls[0];
  assert.ok(firstCall !== undefined);
  assert.equal(firstCall.args.url, 'https://auto.example.com/path');
  assert.equal(
    firstCall.args.note,
    'see [https://keep.example.com/doc](https://keep.example.com/doc) and https://other.example.com',
  );
  assert.deepEqual(firstCall.args.items, ['http://a.test/x']);
});

void test('v1.24 #91: OpenCode error explanations and SSE prefix buffer parsing', () => {
  const quotaMsg = formatOpenCodeErrorMessage('NATIVE_QUOTA_INSUFFICIENT', {
    message: 'raw error',
  });
  assert.match(quotaMsg, /^\[NATIVE_QUOTA_INSUFFICIENT\]/);
  assert.match(quotaMsg, /not have enough quota/);

  const exhaustedMsg = formatOpenCodeErrorMessage('NATIVE_QUOTA_EXHAUSTED', {
    retryAfterSeconds: 120,
  });
  assert.match(exhaustedMsg, /^\[NATIVE_QUOTA_EXHAUSTED\]/);
  assert.match(exhaustedMsg, /Quota resets at/);

  const toolMsg = formatOpenCodeErrorMessage('TOOL_CALL_LIMIT', {
    toolProtocolReason: 'limit_exceeded',
  });
  assert.match(toolMsg, /^\[TOOL_CALL_LIMIT\]/);
  assert.match(toolMsg, /limit_exceeded/);

  assert.equal(parseOpenCodeSsePrefixBufferBytes(0), 0);
  assert.equal(parseOpenCodeSsePrefixBufferBytes('4096'), 4096);
  assert.equal(parseOpenCodeSsePrefixBufferBytes(65536), 65536);
  assert.equal(parseOpenCodeSsePrefixBufferBytes(-1), null);
  assert.equal(parseOpenCodeSsePrefixBufferBytes(65537), null);
  assert.equal(parseOpenCodeSsePrefixBufferBytes('abc'), null);

  assert.equal(resolveOpenCodeSsePrefixBufferBytes({}), 2048);
  assert.equal(
    resolveOpenCodeSsePrefixBufferBytes({ GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES: '0' }),
    0,
  );
  assert.equal(
    resolveOpenCodeSsePrefixBufferBytes({ GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES: '1024' }, '8192'),
    8192,
  );
});

void test('v1.25 #93: Office OOXML and UTF-8 text documents, FileType mapping, and allowDataAnalysis', () => {
  const docxUrl = `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${MINIMAL_OOXML_ZIP.toString('base64')}`;
  const xlsxUrl = `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${MINIMAL_OOXML_ZIP.toString('base64')}`;
  const txtUrl = `data:text/markdown;base64,${Buffer.from('# Title\n你好世界\n', 'utf8').toString('base64')}`;

  assert.equal(decodeDocumentDataUrl(docxUrl).kind, 'document');
  assert.equal(decodeDocumentDataUrl(xlsxUrl).kind, 'document');
  assert.equal(decodeDocumentDataUrl(txtUrl).kind, 'document');

  const badZipUrl = `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${Buffer.from('PK\x03\x04truncated').toString('base64')}`;
  assert.throws(() => decodeDocumentDataUrl(badZipUrl), (err) => faultCode(err) === 'INVALID_MEDIA_BYTES');

  const nulTxtUrl = `data:text/plain;base64,${Buffer.from('abc\0def').toString('base64')}`;
  assert.throws(() => decodeDocumentDataUrl(nulTxtUrl), (err) => faultCode(err) === 'INVALID_MEDIA_BYTES');

  const readFileType = (mimeType: string): number | undefined => {
    const req = buildClientGenerate({
      userText: 'read doc',
      images: [{ blobId: 'blob-1', mimeType }],
    });
    const top = parse(req);
    const query = top.find((f) => f.number === 1 && f.wire === 2)?.payload;
    assert.ok(query);
    const attachment = parse(query).find((f) => f.number === 3 && f.wire === 2)?.payload;
    assert.ok(attachment);
    const blob = parse(attachment).find((f) => f.number === 1 && f.wire === 2)?.payload;
    assert.ok(blob);
    const ft = parse(blob).find((f) => f.number === 2 && f.wire === 0)?.payload;
    return ft && ft.length > 0 ? ft[0] : undefined;
  };
  assert.equal(readFileType('application/pdf'), 11);
  assert.equal(readFileType('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), 11);
  assert.equal(readFileType('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 1);
  assert.equal(readFileType('text/plain'), 1);

  const dataAnalysisStatus = lengthDelimited(
    6,
    Buffer.concat([
      lengthDelimited(1, Buffer.from('Analyzing document', 'utf8')),
      lengthDelimited(2, lengthDelimited(1, Buffer.from('data_analysis_tool', 'utf8'))),
    ]),
  );
  const frameBytes = lengthDelimited(
    1003,
    lengthDelimited(1, dataAnalysisStatus),
  );
  assert.throws(
    () => frameInfo(frameBytes),
    (err) => faultCode(err) === 'UNSUPPORTED_NATIVE_TOOL_REPORT',
  );
  const allowedInfo = frameInfo(frameBytes, { allowDataAnalysis: true });
  assert.ok(allowedInfo !== null);
  assert.equal(allowedInfo.implicitGoogleReports ?? 0, 0);
});

void test('v1.25 #94: TOOL_CALL_LIMIT classification, instruction, and recovery', () => {
  assert.equal(TOOL_ERRORS.has('TOOL_CALL_LIMIT'), true);
  const recovery = toolRecoveryInstruction('TOOL_CALL_LIMIT');
  assert.ok(recovery !== null);
  assert.match(recovery, /32/);

  const tools = [
    {
      type: 'function' as const,
      function: {
        name: 'ping',
        parameters: { type: 'object', properties: {} },
      },
    },
  ];
  const policy = compileToolPolicy(tools);
  const instruction = buildToolInstruction(tools);
  assert.match(instruction, /at most 32 per turn/);

  const splitter = createToolCallSplitter({ policy });
  const oneCall = '```tool_call\n{"name":"ping","arguments":{}}\n```';
  assert.throws(
    () => {
      splitter.push(Array(33).fill(oneCall).join('\n'));
      splitter.flush();
    },
    (err) => faultCode(err) === 'TOOL_CALL_LIMIT',
  );
});

void test('v1.25 #95: normalizeToolCallId handles LiteLLM thought-signature IDs deterministically', () => {
  assert.equal(normalizeToolCallId('call_abc-123_XYZ'), 'call_abc-123_XYZ');

  const litellmId = 'call_12345__thought__EjQKMg==' + ':extra'.repeat(60);
  const normalized1 = normalizeToolCallId(litellmId);
  const normalized2 = normalizeToolCallId(litellmId);
  assert.equal(normalized1, normalized2);
  assert.match(normalized1, /^call_ext_[0-9a-f]{24}$/);

  const normalizedReq = normalizeChatRequest({
    model: 'gemini-auto',
    messages: [
      { role: 'user', content: 'run tool' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: litellmId,
            type: 'function',
            function: { name: 'ping', arguments: '{}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: litellmId,
        content: 'pong',
      },
    ],
  }, { allowAutoModel: true });
  const flattened = flattenMessages(normalizedReq.messages);
  assert.ok(flattened.userText.includes(normalized1));
  assert.ok(!flattened.userText.includes(litellmId));

  assert.throws(
    () => normalizeToolCallId('x'.repeat(70_000)),
    (err) => faultCode(err) === 'INVALID_TOOL_CALL_ID',
  );
});

void test('v1.26 #97: fetchGoogleWatermark, updateGoogleWatermark, and /api/privacy watermark target', async () => {
  const settingsPayload = lengthDelimited(1, varintField(185, 0));
  const readVal = await fetchGoogleWatermark('tok', {
    connect: createFakeH2Connect(settingsPayload),
  });
  assert.equal(readVal, false);

  const capturedBodies: Buffer[] = [];
  await updateGoogleWatermark('tok', true, {
    connect: createFakeH2Connect(varintField(1, 1), (body) => {
      capturedBodies.push(body);
    }),
  });
  const capturedWriteBody = capturedBodies[0];
  assert.ok(capturedWriteBody !== undefined);
  const writeTop = parse(capturedWriteBody);
  const field1 = writeTop.find((f) => f.number === 1 && f.wire === 2)?.payload;
  assert.ok(field1);
  const field185 = parse(field1).find((f) => f.number === 185 && f.wire === 0)?.payload;
  assert.ok(field185);
  assert.equal(field185[0], 1);

  let watermarkState = true;
  const server = await startPageServer({
    cache: new ContinuationCache(),
    isPrefixCacheEnabled: () => true,
    port: 0,
    accountPrivacy: {
      getStatus: () =>
        Promise.resolve({
          signedIn: true,
          accounts: [
            {
              accountId: 'acct-1',
              accountLabel: 'Account 1',
              history: true,
              memory: true,
              watermark: watermarkState,
            },
          ],
        }),
      setHistory: () => Promise.resolve({ signedIn: true, accounts: [] }),
      setMemory: () => Promise.resolve({ signedIn: true, accounts: [] }),
      setWatermark: (enabled) => {
        watermarkState = enabled;
        return Promise.resolve({
          signedIn: true,
          accounts: [
            {
              accountId: 'acct-1',
              accountLabel: 'Account 1',
              history: true,
              memory: true,
              watermark: watermarkState,
            },
          ],
        });
      },
    },
  });
  try {
    const res = await fetch(`${server.baseUrl}/api/privacy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'watermark', enabled: false, confirm: true, accountId: 'acct-1' }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { accounts: Array<{ watermark?: boolean | null }> };
    assert.equal(body.accounts[0]?.watermark, false);
  } finally {
    await server.close();
  }
});

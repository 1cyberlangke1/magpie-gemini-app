import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_MESSAGE_BYTES,
  decodeSafeUint,
  decodeVarint,
  findUniqueField,
  lengthDelimited,
  parse,
  varint,
  varintField,
} from '../native-wire/protobuf.ts';
import {
  GrpcMessageReader,
  decodeClientGenerateResponseFields,
  frameGrpcMessage,
  optionalScalar,
} from '../native-wire/robin-current.ts';
import { frameInfo } from '../src/native-response-frame.ts';
import { requestBudget } from '../src/openai-request-validation.ts';
import { createToolCallSplitter } from '../src/tool-protocol-splitter.ts';

function refVarint(value: number | bigint): Buffer {
  let n = BigInt(value);
  const out: number[] = [];
  do {
    out.push(Number(n & 127n) | (n > 127n ? 128 : 0));
    n >>= 7n;
  } while (n);
  return Buffer.from(out);
}

void describe('wave2 wire performance and consolidation', () => {
  void describe('OPT-6: protobuf varint fast path, BigInt fallback, and single-buffer encoders', () => {
    void it('decodes 1-4 byte varints on the 32-bit fast path and >=5 byte varints via BigInt fallback', () => {
      const cases: Array<number | bigint> = [
        0,
        1,
        127,
        128,
        16383,
        16384,
        2097151,
        2097152,
        0x0fffffff, // max 4-byte (28-bit) fast-path value
        0x10000000, // min 5-byte BigInt fallback value
        0xffffffff, // max uint32
        0x100000000, // 2^32
        Number.MAX_SAFE_INTEGER,
        BigInt(Number.MAX_SAFE_INTEGER) + 1n,
        0xffffffffffffffffn, // max uint64 (10 bytes)
      ];
      for (const value of cases) {
        const encoded = varint(value);
        assert.deepEqual(encoded, refVarint(value));
        const decoded = decodeVarint(encoded);
        const expected =
          typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(value)
            : value;
        assert.equal(decoded, expected);

        const fieldBuf = varintField(1, value);
        const parsed = parse(fieldBuf);
        assert.equal(parsed.length, 1);
        const first = parsed[0];
        assert.ok(first !== undefined);
        assert.equal(first.number, 1);
        assert.equal(first.wire, 0);
        assert.equal(decodeVarint(first.payload), expected);
      }

      // Non-canonical 5-byte zero falls through to BigInt fallback cleanly.
      const nonCanonicalZero = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x00]);
      assert.equal(decodeVarint(nonCanonicalZero), 0);
      assert.equal(decodeSafeUint(nonCanonicalZero), 0);
    });

    void it('rejects truncated and overlong varints with exact error semantics', () => {
      assert.throws(() => decodeVarint(Buffer.alloc(0)), /Truncated varint/);
      assert.throws(() => decodeVarint(Buffer.from([0x80])), /Truncated varint/);
      assert.throws(() => decodeVarint(Buffer.from([0x80, 0x80])), /Truncated varint/);
      assert.throws(() => decodeVarint(Buffer.from([0x80, 0x80, 0x80])), /Truncated varint/);
      assert.throws(() => decodeVarint(Buffer.from([0x80, 0x80, 0x80, 0x80])), /Truncated varint/);
      assert.throws(
        () => decodeVarint(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])),
        /Truncated varint/,
      );
      assert.throws(
        () => decodeVarint(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02])),
        /Varint overflows uint64/,
      );
      assert.throws(
        () => decodeVarint(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x80])),
        /Varint overflows uint64/,
      );

      // Truncated key/length in parse()
      assert.throws(() => parse(Buffer.from([0x80])), /Truncated varint/);
      assert.throws(() => parse(Buffer.from([0x0a, 0x80])), /Truncated varint/);
    });

    void it('produces byte-identical output for lengthDelimited and varintField across field ranges', () => {
      const fieldNumbers = [1, 15, 16, 2047, 2048, 262143, 262144, 0x1fffffff];
      const payloads = [Buffer.alloc(0), Buffer.from('a'), Buffer.alloc(128, 0x42), Buffer.alloc(16384, 0x7a)];
      for (const num of fieldNumbers) {
        for (const payload of payloads) {
          const actual = lengthDelimited(num, payload);
          const expected = Buffer.concat([refVarint(BigInt(num) * 8n + 2n), refVarint(payload.length), payload]);
          assert.deepEqual(actual, expected);
          const parsed = parse(actual);
          assert.equal(parsed.length, 1);
          const first = parsed[0];
          assert.ok(first !== undefined);
          assert.equal(first.number, num);
          assert.equal(first.wire, 2);
          assert.deepEqual(first.payload, payload);
        }
        for (const val of [0, 1, 127, 128, 0x0fffffff, 0xffffffff, 0x100000000, 0n, 42n, 0xffffffffffffffffn]) {
          const actual = varintField(num, val);
          const expected = Buffer.concat([refVarint(BigInt(num) * 8n), refVarint(val)]);
          assert.deepEqual(actual, expected);
        }
      }
      assert.throws(() => lengthDelimited(0, Buffer.alloc(0)), RangeError);
      assert.throws(() => lengthDelimited(0x20000000, Buffer.alloc(0)), RangeError);
      assert.throws(() => varintField(1, -1), RangeError);
      assert.throws(() => varintField(1, 0x10000000000000000n), RangeError);
      assert.throws(() => varintField(1, 1.5), RangeError);
      assert.throws(() => lengthDelimited(1, Buffer.alloc(MAX_MESSAGE_BYTES)), RangeError);
    });

    void it('exposes decodeSafeUint and findUniqueField with expected semantics', () => {
      assert.equal(decodeSafeUint(varint(0)), 0);
      assert.equal(decodeSafeUint(varint(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
      assert.equal(decodeSafeUint(varint(BigInt(Number.MAX_SAFE_INTEGER) + 1n)), null);
      assert.equal(decodeSafeUint(Buffer.from([0x80])), null);
      assert.equal(decodeSafeUint(Buffer.alloc(0)), null);

      const fields = parse(Buffer.concat([varintField(1, 10), varintField(2, 20), varintField(2, 21)]));
      assert.equal(findUniqueField(fields, 1)?.number, 1);
      assert.equal(findUniqueField(fields, 99), undefined);
      assert.throws(() => findUniqueField(fields, 2), /Duplicate field 2/);
      assert.throws(
        () =>
          findUniqueField(fields, 2, (n: number) => {
            throw new RangeError(`custom dup ${String(n)}`);
          }),
        /custom dup 2/,
      );
      assert.equal(optionalScalar(fields, 1), 10);
      assert.equal(optionalScalar(fields, 99), null);
    });
  });

  void describe('OPT-2: single-pass decodeClientGenerateResponseFields and frameInfo', () => {
    void it('decodes all known fields, preserves unknownFieldNumbers, and enforces duplicate/wire checks', () => {
      const model1 = Buffer.concat([
        lengthDelimited(1, Buffer.from('resp_1')),
        lengthDelimited(2, lengthDelimited(1, Buffer.from('hello'))),
      ]);
      const model2 = Buffer.concat([
        lengthDelimited(1, Buffer.from('resp_2')),
        lengthDelimited(2, lengthDelimited(1, Buffer.from('world'))),
      ]);
      const ids = Buffer.concat([
        lengthDelimited(1, Buffer.from('c_abc')),
        lengthDelimited(2, Buffer.from('r_xyz')),
      ]);
      const payload = Buffer.concat([
        lengthDelimited(1, model1),
        lengthDelimited(1, model2),
        lengthDelimited(2, ids),
        varintField(7, 1),
        varintField(9, 1),
        varintField(11, 0),
        lengthDelimited(30, Buffer.from('Used Neon')),
        varintField(31, 4),
        lengthDelimited(39, Buffer.from('mode-v1')),
        lengthDelimited(40, Buffer.from('route-v2')),
        varintField(41, 3),
        varintField(42, 2),
        varintField(99, 7),
        lengthDelimited(105, Buffer.from('extra')),
      ]);
      const fields = parse(payload);
      const decoded = decodeClientGenerateResponseFields(fields);
      assert.deepEqual(decoded.models, [
        { responseId: 'resp_1', text: 'hello' },
        { responseId: 'resp_2', text: 'world' },
      ]);
      assert.equal(decoded.conversationId, 'c_abc');
      assert.equal(decoded.requestId, 'r_xyz');
      assert.equal(decoded.completed, true);
      assert.equal(decoded.fallback, 0);
      assert.equal(decoded.attribution, 'Used Neon');
      assert.equal(decoded.downgradeReason, 4);
      assert.equal(decoded.modeVariantId, 'mode-v1');
      assert.equal(decoded.routingVariantId, 'route-v2');
      assert.equal(decoded.resolvedModeCategory, 3);
      assert.equal(decoded.thinkingLevel, 2);
      assert.equal(decoded.hasToolOperations, true);
      assert.deepEqual(decoded.unknownFieldNumbers, [99, 105]);

      const withoutModels = decodeClientGenerateResponseFields(fields, { includeModels: false });
      assert.deepEqual(withoutModels.models, []);
      assert.equal(withoutModels.completed, true);

      // Duplicate scalar & duplicate message rejections
      assert.throws(
        () => decodeClientGenerateResponseFields(parse(Buffer.concat([varintField(9, 1), varintField(9, 1)]))),
        /Duplicate scalar 9/,
      );
      assert.throws(
        () =>
          decodeClientGenerateResponseFields(
            parse(Buffer.concat([lengthDelimited(30, Buffer.from('a')), lengthDelimited(30, Buffer.from('b'))])),
          ),
        /Duplicate message 30/,
      );
      assert.throws(
        () => decodeClientGenerateResponseFields(parse(varintField(1, 1))),
        /Invalid model response/,
      );
    });

    void it('frameInfo validates unique fields, flags, attribution, and model text in single pass', () => {
      const wrapClient = (clientPayload: Buffer): Buffer =>
        lengthDelimited(1003, lengthDelimited(1, clientPayload));

      const model = Buffer.concat([
        lengthDelimited(1, Buffer.from('r_123')),
        lengthDelimited(2, lengthDelimited(1, Buffer.from('answer text'))),
      ]);
      const valid = wrapClient(
        Buffer.concat([
          lengthDelimited(1, model),
          varintField(9, 1),
          varintField(11, 0),
          lengthDelimited(30, Buffer.from('Used Neon')),
          varintField(41, 3),
          varintField(42, 2),
        ]),
      );
      const info = frameInfo(valid);
      assert.ok(info !== null);
      assert.equal(info.text, 'answer text');
      assert.equal(info.responseId, 'r_123');
      assert.equal(info.completed, true);
      assert.equal(info.fallback, 0);
      assert.equal(info.attribution, 'Used Neon');
      assert.equal(info.resolvedModeCategory, 3);
      assert.equal(info.thinkingLevel, 2);

      // Duplicate evidence field -> INVALID_NATIVE_RESPONSE
      const dup41 = wrapClient(Buffer.concat([varintField(41, 1), varintField(41, 2)]));
      assert.throws(() => frameInfo(dup41), { code: 'INVALID_NATIVE_RESPONSE', status: 502 });

      // Invalid flag value (> 1) -> INVALID_NATIVE_RESPONSE
      const badFlag = wrapClient(varintField(9, 2));
      assert.throws(() => frameInfo(badFlag), { code: 'INVALID_NATIVE_RESPONSE', status: 502 });

      // Tool operations -> UNSUPPORTED_NATIVE_TOOL_EVENT
      const toolOp = wrapClient(varintField(7, 1));
      assert.throws(() => frameInfo(toolOp), { code: 'UNSUPPORTED_NATIVE_TOOL_EVENT', status: 502 });
    });
  });

  void describe('OPT-3: GrpcMessageReader single-chunk and lazy multi-chunk assembly', () => {
    void it('handles single-chunk, multi-chunk, split-header, back-to-back, zero-length, and buffer-ownership cases', () => {
      // Single-chunk fast path with caller buffer mutation
      const singleReader = new GrpcMessageReader();
      const singleBuf = frameGrpcMessage(Buffer.from('single-frame'));
      const singleFrames = singleReader.push(singleBuf);
      singleBuf.fill(0x58);
      singleReader.finish();
      assert.equal(singleFrames.length, 1);
      assert.equal(singleFrames[0]?.toString('utf8'), 'single-frame');

      // Back-to-back frames in one chunk: zero-length + payload + zero-length + payload
      const b2bReader = new GrpcMessageReader();
      const combined = Buffer.concat([
        frameGrpcMessage(Buffer.alloc(0)),
        frameGrpcMessage(Buffer.from('first')),
        frameGrpcMessage(Buffer.alloc(0)),
        frameGrpcMessage(Buffer.from('second')),
      ]);
      const b2bFrames = b2bReader.push(combined);
      b2bReader.finish();
      assert.equal(b2bFrames.length, 4);
      assert.equal(b2bFrames[0]?.length, 0);
      assert.equal(b2bFrames[1]?.toString('utf8'), 'first');
      assert.equal(b2bFrames[2]?.length, 0);
      assert.equal(b2bFrames[3]?.toString('utf8'), 'second');

      // Split 5-byte header (2 + 3) and multi-chunk payload with scratch reuse
      const multiReader = new GrpcMessageReader();
      const payload = Buffer.from('0123456789abcdef');
      const framed = frameGrpcMessage(payload);
      const out: Buffer[] = [];
      const cuts = [0, 2, 5, 9, 13, framed.length];
      const scratch = Buffer.alloc(16);
      for (let i = 0; i < cuts.length - 1; i++) {
        const start = cuts[i] as number;
        const end = cuts[i + 1] as number;
        const len = end - start;
        framed.copy(scratch, 0, start, end);
        out.push(...multiReader.push(scratch.subarray(0, len)));
        scratch.fill(0x00);
      }
      multiReader.finish();
      assert.equal(out.length, 1);
      assert.deepEqual(out[0], payload);

      // Oversized, compressed, and truncated errors
      const budgetReader = new GrpcMessageReader({ maxBytes: 4 });
      assert.throws(() => budgetReader.push(frameGrpcMessage(Buffer.alloc(5))), RangeError);

      const badFlagReader = new GrpcMessageReader();
      assert.throws(() => badFlagReader.push(Buffer.from([2, 0, 0, 0, 1, 0x41])), /Invalid gRPC frame flag/);

      const truncReader = new GrpcMessageReader();
      truncReader.push(framed.subarray(0, 8));
      assert.throws(() => {
        truncReader.finish();
      }, /Truncated/);
    });
  });

  void describe('OPT-8: requestBudget and safePendingPreview edge-case equivalence', () => {
    void it('enforces requestBudget image/stripped/non-image slots identically after hoisting lookups', () => {
      // Valid request with user image and assistant stripped reasoning
      assert.doesNotThrow(() => {
        requestBudget({
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'describe this' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
              ],
            },
            {
              role: 'assistant',
              content: 'ok',
              reasoning_content: 'x'.repeat(1024),
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'f', arguments: '{}' },
                  extra_content: { google: { thought_signature: 'sig'.repeat(100) } },
                },
              ],
            },
          ],
        });
      });

      // Exceeding maxImages still rejects with 413
      assert.throws(
        () => {
          requestBudget(
            {
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'image_url', image_url: { url: 'https://example.com/1.png' } },
                    { type: 'image_url', image_url: { url: 'https://example.com/2.png' } },
                  ],
                },
              ],
            },
            { maxImages: 1 },
          );
        },
        { code: 'IMAGE_COUNT_EXCEEDED', status: 413 },
      );
    });

    void it('batches clean slices in safePendingPreview identically across chunking patterns and edge cases', () => {
      const inputs: string[] = [
        'Hello plain world without any special characters at all',
        'Before [span_12](start_span)inside[span_12](end_span) after',
        'Partial span at end [span_4',
        'Check https://example.com/path right here',
        'Check partial url htt',
        'Inline `code with https://example.com inside` then after',
        'Inline unclosed `code with https://example.com inside',
        'Inline `code with [span_1](start_span) inside` then plain',
        'Inline unclosed `code with [span_1](start_span) and [span_',
        'Escaped \\`backtick\\` and \\n literal and trailing \\',
        'Escaped trailing backticks \\```',
        'Mid-line fence start ```tool_call',
        '   ```tool_call',
        'Trailing single backtick `',
        'Inside `backticks ending with `',
        '~~~tool_call',
        '~~~js',
      ];

      for (const sample of inputs) {
        // Whole-string preview
        const whole = createToolCallSplitter();
        whole.push(sample);
        const wholePreview = whole.preview();

        // 1-char-at-a-time incremental preview must converge to the exact same final preview
        const charByChar = createToolCallSplitter();
        for (let i = 0; i < sample.length; i++) {
          charByChar.push(sample[i] as string);
          charByChar.preview();
        }
        assert.equal(charByChar.preview(), wholePreview, `char-by-char mismatch for: ${JSON.stringify(sample)}`);

        // 3-char chunks must also match
        const chunked = createToolCallSplitter();
        for (let i = 0; i < sample.length; i += 3) {
          chunked.push(sample.slice(i, i + 3));
          chunked.preview();
        }
        assert.equal(chunked.preview(), wholePreview, `chunked mismatch for: ${JSON.stringify(sample)}`);
      }

      // Specific semantic assertions
      const sSpan = createToolCallSplitter();
      sSpan.push('Hi [span_1](start_span)there[span_1](end_span)!');
      assert.equal(sSpan.preview(), 'Hi there!');

      const sUrl = createToolCallSplitter();
      sUrl.push('Visit https://example.com');
      assert.equal(sUrl.preview(), 'Visit ');

      const sClosedTickUrl = createToolCallSplitter();
      sClosedTickUrl.push('Run `https://example.com` now');
      assert.equal(sClosedTickUrl.preview(), 'Run `https://example.com` now');

      const sOpenTickUrl = createToolCallSplitter();
      sOpenTickUrl.push('Run `https://example.com');
      assert.equal(sOpenTickUrl.preview(), 'Run `');

      const sTrailingSlash = createToolCallSplitter();
      sTrailingSlash.push('abc\\');
      assert.equal(sTrailingSlash.preview(), 'abc\\');
      sTrailingSlash.push('`def');
      assert.equal(sTrailingSlash.preview(), 'abc\\`def');
    });
  });
});

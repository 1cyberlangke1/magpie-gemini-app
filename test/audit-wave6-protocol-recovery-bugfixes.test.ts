import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m, parse, varintField as v } from '../native-wire/protobuf.ts';
import { frameInfo } from '../src/native-response-frame.ts';
import { inspectNativeOutput } from '../src/gateway/output-recovery.ts';
import { selectIdleDeadline } from '../src/native-idle-deadline.ts';
import { createToolCallSplitter } from '../src/tool-protocol-splitter.ts';
import { EXECUTE_NATIVE_TURN, NativeDirectProvider } from '../src/native-provider.ts';
import { ProtocolError } from '../src/tool-protocol-errors.ts';
import type { CanonicalBody, ResponseWriterLike } from '../src/openai-contract.ts';
import type { NativeDeltaHandler, NativeTurnContext, NativeTurnResult } from '../src/native-turn-types.ts';

function isInvalidNativeResponse(err: unknown): boolean {
  return err instanceof ProtocolError && err.code === 'INVALID_NATIVE_RESPONSE' && err.status === 502;
}

function createMockResponse(): {
  res: ResponseWriterLike;
  getStatus: () => number | null;
  getBody: () => string;
} {
  let status: number | null = null;
  let body = '';
  const res: ResponseWriterLike = {
    writeHead(code: number): void {
      status = code;
    },
    write(chunk: string): boolean {
      body += chunk;
      return true;
    },
    end(chunk?: string): void {
      if (chunk) body += chunk;
    },
  };
  return {
    res,
    getStatus: () => status,
    getBody: () => body,
  };
}

void describe('audit wave6 protocol & recovery bugfixes', () => {
  void describe('bug 1: malformed protobuf / wire-type / UTF-8 maps to INVALID_NATIVE_RESPONSE (502)', () => {
    void it('frameInfo maps malformed outer and nested protobuf payloads to INVALID_NATIVE_RESPONSE (502)', () => {
      const malformedBytes = Buffer.from([0x80]); // truncated varint
      const cases: Array<[string, Buffer]> = [
        ['outer frame', malformedBytes],
        ['wrapper (1003) payload', m(1003, malformedBytes)],
        ['client (1) payload', m(1003, m(1, malformedBytes))],
        ['model (1) payload', m(1003, m(1, m(1, malformedBytes)))],
        ['display (2) payload', m(1003, m(1, m(1, m(2, malformedBytes))))],
      ];
      for (const [label, payload] of cases) {
        assert.throws(
          () => frameInfo(payload),
          isInvalidNativeResponse,
          `expected ProtocolError(INVALID_NATIVE_RESPONSE, 502) for ${label}`,
        );
      }
    });

    void it('frameInfo rejects non-length-delimited wrapper (1003) and client (1) fields with INVALID_NATIVE_RESPONSE (502)', () => {
      const badWrapperWire = v(1003, 1);
      const badClientWire = m(1003, v(1, 1));
      assert.throws(() => frameInfo(badWrapperWire), isInvalidNativeResponse);
      assert.throws(() => frameInfo(badClientWire), isInvalidNativeResponse);
    });

    void it('frameInfo maps invalid UTF-8 in responseId and text payloads to INVALID_NATIVE_RESPONSE (502)', () => {
      const badUtf8 = Buffer.from([0xff, 0xfe]);
      const badResponseIdFrame = m(1003, m(1, m(1, m(1, badUtf8))));
      const badTextFrame = m(1003, m(1, m(1, m(2, m(1, badUtf8)))));
      assert.throws(() => frameInfo(badResponseIdFrame), isInvalidNativeResponse);
      assert.throws(() => frameInfo(badTextFrame), isInvalidNativeResponse);
    });

    void it('inspectNativeOutput maps malformed model.payload and thoughts.payload to INVALID_NATIVE_RESPONSE (502)', () => {
      const malformedBytes = Buffer.from([0x80]);
      const badModelFields = parse(m(1, malformedBytes));
      const badThoughtsFields = parse(m(1, m(12, malformedBytes)));
      assert.throws(() => inspectNativeOutput(badModelFields), isInvalidNativeResponse);
      assert.throws(() => inspectNativeOutput(badThoughtsFields), isInvalidNativeResponse);
    });
  });

  void describe('bug 2: selectIdleDeadline handles omitted optional idle budgets without NaN', () => {
    const now = 10_000;

    void it('treats omitted postToolIdleMs as disabled on live and closed tool errors', () => {
      const liveErr = selectIdleDeadline(
        {
          verified: true,
          hasLiveToolError: true,
          liveToolErrorDeadline: now + 5_000,
        },
        now,
      );
      assert.deepEqual(liveErr, { kind: null, ms: null });

      const closedErr = selectIdleDeadline(
        {
          verified: true,
          hasClosedToolError: true,
          lastTextProgressAt: now - 250,
        },
        now,
      );
      assert.deepEqual(closedErr, { kind: null, ms: null });
    });

    void it('treats omitted postToolIdleMs as null for post_tool instead of NaN', () => {
      const result = selectIdleDeadline(
        {
          verified: true,
          hasLiveCalls: true,
          streamingTool: false,
          lastTextProgressAt: now - 250,
        },
        now,
      );
      assert.deepEqual(result, { kind: 'post_tool', ms: null });
    });

    void it('treats omitted postOutputIdleMs as null for post_output instead of NaN', () => {
      const result = selectIdleDeadline(
        {
          verified: true,
          cleanOutput: true,
          awaitingOptionalTool: false,
          lastTextProgressAt: now - 250,
        },
        now,
      );
      assert.deepEqual(result, { kind: 'post_output', ms: null });
    });
  });

  void describe('bug 3: safePendingPreview suppresses tilde fences that could be tool_call', () => {
    void it('holds empty, prefix, and tool_call tilde fences in preview while allowing unrelated info strings', () => {
      const heldCases = ['~~~', '~~~t', '~~~tool_', '~~~tool_call', '~~~tool_call_extra', '  ~~~  to'];
      for (const chunk of heldCases) {
        const fresh = createToolCallSplitter();
        fresh.push(chunk);
        assert.equal(fresh.preview(), '', `fresh splitter leaked preview for ${JSON.stringify(chunk)}`);

        const afterText = createToolCallSplitter();
        afterText.push('hello\n');
        afterText.push(chunk);
        assert.equal(afterText.preview(), '', `post-text splitter leaked preview for ${JSON.stringify(chunk)}`);
      }

      const unrelated = createToolCallSplitter();
      unrelated.push('~~~js');
      assert.equal(unrelated.preview(), '~~~js');

      const unrelatedT = createToolCallSplitter();
      unrelatedT.push('~~~ts');
      assert.equal(unrelatedT.preview(), '~~~ts');
    });
  });

  void describe('bug 4: NativeDirectProvider.executeChatCompletion forwards allowAutoModel and preNormalized', () => {
    function createTestProvider(allowAutoModel: boolean): {
      provider: NativeDirectProvider;
      getCaptured: () => { body: CanonicalBody | null; context: NativeTurnContext | null };
    } {
      let capturedBody: CanonicalBody | null = null;
      let capturedContext: NativeTurnContext | null = null;
      const provider = new NativeDirectProvider(
        {
          getValidAccessToken: () => Promise.resolve('test-token'),
        },
        {
          openTurn: () => {
            throw new Error('openTurn should not be called in stubbed EXECUTE_NATIVE_TURN test');
          },
          allowAutoModel,
        },
      );
      provider[EXECUTE_NATIVE_TURN] = (
        _accountId: string,
        body: CanonicalBody,
        _onDelta: NativeDeltaHandler,
        context: NativeTurnContext,
      ): Promise<NativeTurnResult> => {
        capturedBody = body;
        capturedContext = context;
        return Promise.resolve({
          id: 'chatcmpl-wave6',
          model: body.model ?? 'gemini-neon',
          content: 'ok',
          calls: [],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      };
      return {
        provider,
        getCaptured: () => ({ body: capturedBody, context: capturedContext }),
      };
    }

    void it('allows gemini-auto when allowAutoModel is true and passes preNormalized: true to runTurn', async () => {
      const { provider, getCaptured } = createTestProvider(true);
      const mock = createMockResponse();
      await provider.executeChatCompletion(
        'acct-auto',
        { model: 'gemini-auto', messages: [{ role: 'user', content: 'ping' }] },
        mock.res,
        { timeoutMs: 5_000 },
      );
      assert.equal(mock.getStatus(), 200);
      const { body, context } = getCaptured();
      assert.ok(body);
      assert.ok(context);
      assert.equal(body.model, 'gemini-auto');
      assert.equal(context.preNormalized, true);
      assert.equal(context.timeoutMs, 5_000);
      const parsed = JSON.parse(mock.getBody()) as { choices?: Array<{ message?: { content?: string } }> };
      assert.equal(parsed.choices?.[0]?.message?.content, 'ok');
    });

    void it('passes preNormalized: true to runTurn for standard models', async () => {
      const { provider, getCaptured } = createTestProvider(false);
      const mock = createMockResponse();
      await provider.executeChatCompletion(
        'acct-std',
        { model: 'gemini-neon', messages: [{ role: 'user', content: 'ping' }] },
        mock.res,
      );
      assert.equal(mock.getStatus(), 200);
      const { body, context } = getCaptured();
      assert.ok(body);
      assert.ok(context);
      assert.equal(body.model, 'gemini-neon');
      assert.equal(context.preNormalized, true);
    });
  });
});

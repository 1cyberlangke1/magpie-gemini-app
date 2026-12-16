// Scoped regression for maxPromptBytes. Synthetic gateway only, no old tests.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { requireIsolation, installNetworkGuard, gatewayFixture, type GatewayFixtureSession } from './offline-client-fixture.ts';
const scratch: string = requireIsolation(), guard = installNetworkGuard();
const output: string = path.join(scratch, 'prompt-byte-limit-offline-result.json');
interface PromptByteCaseResult {
  name: string;
  passed: boolean;
  bytes: number;
  utf16Units: number;
  limit: number;
  status: number;
  upstreamAttempts: number;
}
interface PromptByteReport {
  passed: boolean;
  syntheticOnly: boolean;
  realUpstreamRequests: number;
  cases: PromptByteCaseResult[];
  failure?: unknown;
  upstreamAttempts?: number | undefined;
}
const report: PromptByteReport = { passed: false, syntheticOnly: true, realUpstreamRequests: 0, cases: [] };
const body = (content: string): string => JSON.stringify({ model: 'gemini-argon', messages: [{ role: 'user', content }] });
const cjk = body('中'.repeat(200)), ascii = body('a'.repeat(200)), emoji = body('😀'.repeat(100));
const escaped = cjk.replaceAll('中', '\\u4e2d');
interface PromptByteLimitCase {
  name: string;
  raw: string;
  limit: number;
  status: number;
  chunked?: boolean | undefined;
}
const cases: PromptByteLimitCase[] = [
  { name: 'disabled', raw: cjk, limit: 0, status: 200 },
  { name: 'ascii_under', raw: ascii, limit: 400, status: 200 },
  { name: 'cjk_over', raw: cjk, limit: 400, status: 413 },
  { name: 'emoji_over', raw: emoji, limit: 400, status: 413 },
  { name: 'exact_utf8_boundary', raw: cjk, limit: Buffer.byteLength(cjk), status: 200 },
  { name: 'one_byte_over', raw: cjk, limit: Buffer.byteLength(cjk) - 1, status: 413 },
  { name: 'escaped_json_counts_raw_bytes', raw: escaped, limit: Buffer.byteLength(cjk), status: 413 },
  { name: 'escaped_json_exact', raw: escaped, limit: Buffer.byteLength(escaped), status: 200 },
  { name: 'chunked_cjk_exact', raw: cjk, limit: Buffer.byteLength(cjk), status: 200, chunked: true },
  { name: 'chunked_cjk_one_byte_over', raw: cjk, limit: Buffer.byteLength(cjk) - 1, status: 413, chunked: true },
];
let fixture: GatewayFixtureSession | undefined;
const timer = setTimeout(() => { report.failure = 'PROBE_TIMEOUT'; fs.writeFileSync(output, JSON.stringify(report)); process.exit(2); }, 30000);
try {
  let lastPromptChars = 0;
  const promptTokensByName = new Map<string, number>();
  fixture = await gatewayFixture({
    scratch,
    guard,
    maxRequests: cases.length,
    respond: (_req, _attempt, options) => {
      const messagesRaw: unknown = options.messages;
      const messagesList: readonly unknown[] = Array.isArray(messagesRaw) ? messagesRaw : [];
      lastPromptChars = messagesList.reduce((sum: number, m: unknown): number => {
        const content: unknown = (m as { content?: unknown } | null)?.content;
        return sum + (typeof content === 'string' ? content.length : 0);
      }, 0);
      return { text: 'OFFLINE_BYTE_OK' };
    },
  });
  for (const c of cases) {
    fixture.store.data.settings.maxPromptBytes = c.limit;
    const before: number = fixture.attempts;
    lastPromptChars = 0;
    const headers = { Authorization: 'Bearer ' + fixture.key, 'Content-Type': 'application/json' };
    interface PromptGatewayBody {
      error?: { code?: string | undefined } | undefined;
      choices?: Array<{ message: { content: string }; finish_reason: string }> | undefined;
      usage?: { estimated?: boolean | undefined; prompt_tokens?: number | undefined } | undefined;
    }
    interface PromptHttpResponse {
      status: number;
      body: PromptGatewayBody;
    }
    let response: PromptHttpResponse;
    if (c.chunked) {
      const fixtureBase: string = fixture.base;
      response = await new Promise<PromptHttpResponse>((resolve, reject) => {
        const req = http.request(fixtureBase + '/v1/chat/completions', { method: 'POST', headers }, res => {
          const chunks: Buffer[] = []; res.on('data', (b: Buffer) => chunks.push(b));
          res.on('end', () => { resolve({ status: res.statusCode as number, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as PromptGatewayBody }); });
        });
        req.on('error', reject);
        const bytes = Buffer.from(c.raw), at = bytes.indexOf(Buffer.from('中')) + 1;
        req.write(bytes.subarray(0, at));
        setTimeout(() => req.end(bytes.subarray(at)), 5);
      });
    } else {
      const res = await fetch(fixture.base + '/v1/chat/completions', { method: 'POST', headers, body: c.raw, signal: AbortSignal.timeout(5000) });
      response = { status: res.status, body: await res.json() as PromptGatewayBody };
    }
    assert.equal(response.status, c.status, c.name);
    if (c.status === 413) {
      assert.equal(response.body.error?.code, 'PROMPT_SIZE_LIMIT', c.name);
      assert.equal(fixture.attempts, before, 'reject before any upstream attempt');
    } else {
      const choice = response.body.choices?.[0];
      assert.ok(choice);
      assert.equal(choice.message.content, 'OFFLINE_BYTE_OK');
      assert.equal(choice.finish_reason, 'stop');
      assert.equal(fixture.attempts, before + 1);
      const usage = response.body.usage;
      assert.ok(usage);
      assert.equal(usage.estimated, true);
      assert.ok(lastPromptChars > 0, 'upstream must receive non-empty canonical prompt');
      const promptTokens = usage.prompt_tokens;
      if (promptTokens === undefined) throw new Error('usage.prompt_tokens missing');
      assert.equal(promptTokens, Math.ceil(lastPromptChars / 3.5), 'usage estimator must reflect actual upstream prompt chars');
      promptTokensByName.set(c.name, promptTokens);
    }
    report.cases.push({ name: c.name, passed: true, bytes: Buffer.byteLength(c.raw), utf16Units: c.raw.length,
      limit: c.limit, status: response.status, upstreamAttempts: fixture.attempts - before });
  }
  assert.equal(promptTokensByName.get('escaped_json_exact'), promptTokensByName.get('exact_utf8_boundary'), 'JSON escapes must not inflate usage.prompt_tokens');
  assert.equal(guard.blocked, 0);
  report.passed = true; report.upstreamAttempts = fixture.attempts;
} catch (error) {
  const errRecord: { name?: unknown; message?: unknown } = error as { name?: unknown; message?: unknown };
  report.failure = { name: errRecord.name, message: String(errRecord.message).slice(0, 240) };
  process.exitCode = 1;
}
finally {
  if (fixture) await fixture.close(); clearTimeout(timer);
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
}

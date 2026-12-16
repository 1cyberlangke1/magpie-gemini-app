import test from 'node:test';
import assert from 'node:assert/strict';




import { PassThrough } from 'node:stream';





import { MCP_TOOL_DEFINITIONS } from '../extensions/mcp/tools.ts';
import { createMcpServer } from '../extensions/mcp/server.ts';
import { runMcpCli } from '../extensions/mcp/cli.ts';


import { asParam } from "./gateway-fixture-types.ts";
import { must, parseJson, runAsync } from './strict-helpers.ts';

// JSON-RPC line shape emitted by the stdio server under test.
interface JsonRpcLine {
  id?: number | string | null;
  result?: { protocolVersion?: string; tools?: Array<{ name: string }>; [key: string]: unknown };
  error?: { code: number };
}

void test('MCP stdio server handles initialize, ping, tools/list, invalid JSON, unknown method, and cancellation', async () => {
  let aborted = false;
  let releaseTool: (() => void) | undefined;
  const toolHandlers = {
    tools: MCP_TOOL_DEFINITIONS,
    callTool: async (name: string, args: { prompt?: string }, { signal }: { signal: AbortSignal }) => {
      if (name === 'ask_gemini' && args.prompt === 'hang') {
        return await new Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve({ isError: true, content: [{ type: 'text', text: 'aborted' }] });
          }, { once: true });
          releaseTool = () => { resolve({ content: [{ type: 'text', text: 'done' }] }); };
        });
      }
      return { content: [{ type: 'text', text: `ok:${name}` }] };
    },
  };

  const server = createMcpServer(asParam<Parameters<typeof createMcpServer>[0]>({ toolHandlers, version: '0.1.0' }));
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: JsonRpcLine[] = [];
  output.on('data', (chunk: Buffer | string) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      lines.push(parseJson<JsonRpcLine>(line));
    }
  });

  const runner = server.startStdio(asParam<Parameters<ReturnType<typeof createMcpServer>['startStdio']>[0]>({ input, output }));
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'unknown/method' }) + '\n');
  input.write('{bad json\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask_gemini', arguments: { prompt: 'hang' } } }) + '\n');
  await new Promise((r) => setTimeout(r, 20));
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5, reason: 'user cancel' } }) + '\n');
  await new Promise((r) => setTimeout(r, 20));
  input.end();
  await runner.done;
  releaseTool?.();

  assert.equal(aborted, true);
  assert.equal(must(must(lines.find((l) => l.id === 1)).result).protocolVersion, '2025-03-26');
  assert.deepEqual(must(lines.find((l) => l.id === 2)).result, {});
  assert.deepEqual(
    must(must(must(lines.find((l) => l.id === 3)).result).tools).map((t) => t.name),
    ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account'],
  );
  assert.equal(must(must(lines.find((l) => l.id === 4)).error).code, -32601);
  assert.equal(must(must(lines.find((l) => l.id === null)).error).code, -32700);
  // Cancelled request id=5 must not emit a response.
  assert.equal(lines.find((l) => l.id === 5), undefined);
});


void test('MCP stdio server drops only an oversized line and continues serving subsequent lines in the same chunk', async () => {
  const server = createMcpServer(asParam<Parameters<typeof createMcpServer>[0]>({
    toolHandlers: { tools: MCP_TOOL_DEFINITIONS, callTool: () => runAsync(() => ({ content: [{ type: 'text', text: 'ok' }] })) },
  }));
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: JsonRpcLine[] = [];
  output.on('data', (c: Buffer | string) => {
    for (const l of c.toString('utf8').split('\n').filter(Boolean)) lines.push(parseJson<JsonRpcLine>(l));
  });
  const runner = server.startStdio(asParam<Parameters<ReturnType<typeof createMcpServer>['startStdio']>[0]>({ input, output, maxLineBytes: 128 }));
  const oversized = 'x'.repeat(200) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }) + '\n';
  input.end(oversized);
  await runner.done;
  assert.equal(lines.length, 2);
  assert.equal(must(must(lines[0]).error).code, -32600);
  assert.equal(must(lines[1]).id, 9);
  assert.deepEqual(must(lines[1]).result, {});
});

void test('MCP CLI --version, --help, and unknown command return expected exit codes', async () => {
  const run = async (argv: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '', err = '';
    stdout.on('data', (c: Buffer | string) => { out += c.toString('utf8'); });
    stderr.on('data', (c: Buffer | string) => { err += c.toString('utf8'); });
    const code = await runMcpCli(argv, asParam<Parameters<typeof runMcpCli>[1]>({ stdout, stderr, env: {} }));
    return { code, out, err };
  };
  const v = await run(['--version']);
  assert.equal(v.code, 0);
  assert.match(v.out.trim(), /^\d+\.\d+\.\d+$/);

  const h = await run(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /mcp-gemini-app/);

  const bad = await run(['bogus']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /Unknown command/);
});

void test('MCP CLI login validates flags strictly so malformed opt-out flags fail closed before OAuth', async () => {
  const calls: Array<{ remote: boolean | undefined; acceptTerms: boolean | undefined }> = [];
  const authManager = {
    login: (opts: { remote?: boolean; acceptTerms?: boolean }) => runAsync(() => {
      calls.push({ remote: opts.remote, acceptTerms: opts.acceptTerms });
      return { subscriptionTier: 'pro', accountEmail: 'dev@example.com', authPath: '/tmp/auth.json' };
    }),
  };
  const run = async (argv: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '', err = '';
    stdout.on('data', (c: Buffer | string) => { out += c.toString('utf8'); });
    stderr.on('data', (c: Buffer | string) => { err += c.toString('utf8'); });
    const code = await runMcpCli(argv, asParam<Parameters<typeof runMcpCli>[1]>({ stdout, stderr, env: {}, authManager }));
    return { code, out, err };
  };

  assert.equal((await run(['login'])).code, 0);
  assert.equal((await run(['login', '--no-accept-terms'])).code, 0);
  assert.equal((await run(['login', '--remote', '--accept-terms'])).code, 0);
  assert.deepEqual(calls, [
    { remote: false, acceptTerms: true },
    { remote: false, acceptTerms: false },
    { remote: true, acceptTerms: true },
  ]);

  const conflict = await run(['login', '--accept-terms', '--no-accept-terms']);
  assert.equal(conflict.code, 1);
  assert.match(conflict.err, /Cannot combine --accept-terms and --no-accept-terms/);

  for (const badArgv of [
    ['login', '--accept-terms=false'],
    ['login', '--no-accept-term'],
    ['login', '--no-accept-terms=true'],
    ['login', '--accept-terms', 'false'],
  ]) {
    const res = await run(badArgv);
    assert.equal(res.code, 1, `expected failure for ${badArgv.join(' ')}`);
    assert.match(res.err, /Unknown argument for `login`/);
  }
  assert.equal(calls.length, 3, 'invalid or conflicting login flags must never invoke auth.login');
});


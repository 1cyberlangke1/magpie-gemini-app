import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildMcpPackage,
  traceMcpRuntimeClosure,
  MCP_BUILD_MARKER,
  MCP_DOC_FILES,
} from './build-mcp-package.ts';

export interface VerifyMcpPackageResult {
  verified: boolean;
  package: string;
  version: string;
  unpackedFiles: number;
  unpackedBytes: number;
  stdioSmoke: string;
}

interface StagedPackageJson {
  name: string;
  version: string;
  type?: string | undefined;
  dependencies?: Record<string, unknown> | undefined;
  bin?: Record<string, string> | undefined;
}

interface McpRpcResponse {
  id?: number | undefined;
  result?: {
    protocolVersion?: string | undefined;
    serverInfo?: { name?: string | undefined; version?: string | undefined } | undefined;
    capabilities?: unknown;
    tools?: Array<{ name?: string | undefined }> | undefined;
    resources?: Array<{ uri?: string | undefined; mimeType?: string | undefined }> | undefined;
    contents?: Array<{ mimeType?: string | undefined; text?: string | undefined }> | undefined;
  } | undefined;
}

export function verifyMcpPackageStaging({ baseRoot }: { baseRoot?: string | undefined } = {}): Promise<VerifyMcpPackageResult> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gemini-app-check-'));
  try {
    const outDir = path.join(tempRoot, 'package');
    const packDir = path.join(tempRoot, 'pack');
    const built = buildMcpPackage({ baseRoot, outDir, packDir, clean: true, pack: true });
    assert.equal(built.built, true);
    assert.ok(built.tarball && fs.existsSync(built.tarball));

    const unpackDir = path.join(tempRoot, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true });
    execFileSync('tar', ['-xzf', built.tarball, '-C', unpackDir], { stdio: 'ignore' });
    const pkgDir = path.join(unpackDir, 'package');

    const pkg: StagedPackageJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as StagedPackageJson;
    assert.equal(pkg.name, 'mcp-gemini-app');
    assert.equal(pkg.type, 'module');
    assert.deepEqual(pkg.dependencies, {});
    assert.equal(pkg.bin?.['mcp-gemini-app'], './extensions/mcp/cli.ts');
    assert.equal(fs.existsSync(path.join(pkgDir, MCP_BUILD_MARKER)), false, 'build marker must not leak into tarball');

    const expectedRuntime = traceMcpRuntimeClosure({ baseRoot });
    const expectedFiles = new Set([
      'package.json',
      ...MCP_DOC_FILES.map((d) => d.target),
      ...expectedRuntime,
    ]);
    const actualFiles: string[] = [];
    let unpackedBytes = 0;
    function walk(dir: string): void {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        assert.equal(entry.isSymbolicLink(), false, `Unexpected symlink: ${entry.name}`);
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          actualFiles.push(path.relative(pkgDir, full).split(path.sep).join('/'));
          unpackedBytes += fs.statSync(full).size;
        }
      }
    }
    walk(pkgDir);
    assert.deepEqual(actualFiles.sort(), [...expectedFiles].sort());

    // Spawn the unpacked standalone CLI over stdio and verify initialize, ping, tools/list, and MCP App resources offline.
    const cliPath = path.join(pkgDir, 'extensions/mcp/cli.ts');
    const rpcInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'smoke', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } }),
    ].join('\n') + '\n';

    const smoke = spawnSync(process.execPath, [cliPath], {
      cwd: pkgDir,
      input: rpcInput,
      encoding: 'utf8',
      timeout: 10_000,
      env: { PATH: process.env.PATH, HOME: tempRoot },
    });
    assert.equal(smoke.status, 0, `Unpacked MCP CLI stdio smoke failed: ${smoke.stderr}`);
    const responses: McpRpcResponse[] = smoke.stdout.trim().split('\n').filter(Boolean).map((line: string): McpRpcResponse => JSON.parse(line) as McpRpcResponse);
    const response0: McpRpcResponse = responses[0] as McpRpcResponse;
    const response1: McpRpcResponse = responses[1] as McpRpcResponse;
    const response2: McpRpcResponse = responses[2] as McpRpcResponse;
    const response3: McpRpcResponse = responses[3] as McpRpcResponse;
    const response4: McpRpcResponse = responses[4] as McpRpcResponse;
    assert.equal(responses.length, 5);
    assert.equal(response0.id, 1);
    const result0 = response0.result;
    assert.ok(result0);
    assert.equal(result0.protocolVersion, '2025-03-26');
    const serverInfo = result0.serverInfo;
    assert.ok(serverInfo);
    assert.equal(serverInfo.name, 'mcp-gemini-app');
    assert.equal(serverInfo.version, pkg.version);
    assert.deepEqual(result0.capabilities, { tools: { listChanged: true }, resources: {} });
    assert.equal(response1.id, 2);
    assert.deepEqual(response1.result, {});
    assert.equal(response2.id, 3);
    const result2 = response2.result;
    assert.ok(result2);
    // Plain MCP client (without io.modelcontextprotocol/ui capability) must NOT see app-only UI action tools.
    assert.deepEqual(
      result2.tools?.map((t) => t.name),
      ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account'],
    );
    assert.equal(response3.id, 4);
    const result3 = response3.result;
    assert.ok(result3);
    const firstResource = result3.resources?.[0];
    assert.ok(firstResource);
    assert.equal(firstResource.uri, 'ui://gemini-app/account.html');
    assert.equal(firstResource.mimeType, 'text/html;profile=mcp-app');
    assert.equal(response4.id, 5);
    const result4 = response4.result;
    assert.ok(result4);
    const firstContent = result4.contents?.[0];
    assert.ok(firstContent);
    assert.equal(firstContent.mimeType, 'text/html;profile=mcp-app');
    assert.match(firstContent.text || '', /ui\/initialize/);

    return Promise.resolve({
      verified: true,
      package: pkg.name,
      version: pkg.version,
      unpackedFiles: actualFiles.length,
      unpackedBytes,
      stdioSmoke: 'passed',
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await verifyMcpPackageStaging();
  console.log(JSON.stringify(result));
}

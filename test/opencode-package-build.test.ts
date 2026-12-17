import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_OPENCODE_RUNTIME_FILES,
  assertSafeOpenCodeOutDir,
  traceOpenCodeRuntimeClosure,
} from '../scripts/build-opencode-package.ts';
import { verifyOpenCodePackageStaging } from '../scripts/check-opencode-package.ts';

void test('traceOpenCodeRuntimeClosure resolves zero-dependency ESM closure with no child_process or state.mjs', () => {
  const files: string[] = traceOpenCodeRuntimeClosure();
  assert.ok(files.includes('extensions/opencode/index.ts'));
  assert.ok(files.includes('extensions/opencode/v2.ts'));
  assert.ok(files.includes('extensions/opencode/models.ts'));
  assert.ok(files.includes('extensions/opencode/auth.ts'));
  assert.ok(files.includes('extensions/opencode/options.ts'));
  assert.ok(files.includes('extensions/opencode/tool-auth.ts'));
  assert.ok(files.includes('extensions/opencode/tool-hook.ts'));
  assert.ok(files.includes('extensions/opencode/fetch.ts'));
  assert.ok(files.includes('extensions/mcp/tool-types.ts'));
  assert.ok(files.includes('src/native-provider.ts'));
  assert.equal(files.includes('src/gateway/state.ts'), false);
  for (const removed of [
    'extensions/mcp/auth.ts',
    'extensions/mcp/auth-store.ts',
    'extensions/mcp/settings.ts',
    'extensions/mcp/settings-file.ts',
    'extensions/mcp/account-app.ts',
    'extensions/mcp/server.ts',
    'extensions/mcp/cli.ts',
  ]) {
    assert.equal(files.includes(removed), false, `Removed runtime file still in closure: ${removed}`);
  }
  for (const f of files) {
    assert.ok(ALLOWED_OPENCODE_RUNTIME_FILES.includes(f), `Unexpected runtime file: ${f}`);
  }
});

void test('assertSafeOpenCodeOutDir rejects repository root, protected subdirs, and symlinks', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  assert.throws(() => assertSafeOpenCodeOutDir(repoRoot, repoRoot), /Refusing repository root/);
  assert.throws(() => assertSafeOpenCodeOutDir(path.join(repoRoot, 'src'), repoRoot), /Refusing protected repository path/);
  assert.throws(() => assertSafeOpenCodeOutDir(os.homedir(), repoRoot), /Refusing unsafe output directory/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-out-safety-'));
  try {
    const link = path.join(tmp, 'sym-out');
    fs.symlinkSync(path.join(tmp, 'real-out'), link);
    assert.throws(() => assertSafeOpenCodeOutDir(link, repoRoot), /Refusing.*symlink/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

void test('verifyOpenCodePackageStaging packs, unpacks, and passes OpenCode plugin hook smoke test', async () => {
  const result = await verifyOpenCodePackageStaging();
  assert.equal(result.verified, true);
  assert.equal(result.package, 'opencode-gemini-app');
  assert.equal(result.runtimeSmoke, 'passed');
  assert.ok(result.unpackedFiles >= 35);
});

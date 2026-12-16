// Real child-process entry checks, isolated state, no accounts or model requests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import type { TestContext } from "node:test";
import { StateStore } from "../src/gateway/state.ts";
import type { UntypedRecord, TestStateStore } from "./gateway-fixture-types.ts";
import { must, parseJson, textValue } from './strict-helpers.ts';
const password = "synthetic-startup-password";
interface StartupEvent { event?: string; mode?: string; toolProtocol?: string; origin: string; [key: string]: unknown }
function state(t: TestContext) {
  const directory = fs.mkdtempSync(
    path.join(
      process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()),
      "gateway-startup-",
    ),
  );
  t.after(() => { fs.rmSync(directory, { recursive: true, force: true }); });
  return directory;
}
async function launch(t: TestContext, directory: string, overrides: Record<string, string | undefined> = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (name.startsWith("GATEWAY_") || name === "PORT") Reflect.deleteProperty(env, name);
  const envDirectory = fs.mkdtempSync(
    path.join(
      process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()),
      "startup-env-",
    ),
  );
  const envFile = path.join(envDirectory, ".env");
  fs.writeFileSync(envFile, "# Synthetic startup configuration only\n", {
    mode: 0o600,
  });
  t.after(() => { fs.rmSync(envDirectory, { recursive: true, force: true }); });
  const child = spawn(process.execPath, ["src/gateway-server.ts"], {
    env: {
      ...env,
      GATEWAY_DATA_DIR: directory,
      GATEWAY_ENV_FILE: envFile,
      GATEWAY_ADMIN_PASSWORD: password,
      PORT: "0",
      ...overrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "",
    errors = "";
  child.stdout.on("data", (chunk: Buffer | string) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer | string) => {
    errors += chunk.toString();
  });
  const exited = once(child, "exit") as Promise<[number | null, string | null]>;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  });
  const until = Date.now() + 10000;
  while (
    !output.includes("\n") &&
    child.exitCode === null &&
    Date.now() < until
  )
    await new Promise((r) => setTimeout(r, 20));
  if (!output && child.exitCode === null) throw Error("startup deadline");
  return {
    child,
    exited,
    output,
    errors,
    event: output ? parseJson<StartupEvent>(must(output.split("\n")[0])) : null,
  };
}
void test("real product entry starts on loopback, readiness fails without accounts, preserves state and exits cleanly", async (t) => {
  const directory = state(t);
  const initial = (new StateStore({ directory, adminPassword: password }) as TestStateStore);
  initial.updateSettings({ timeoutMs: 91000 });
  const before = fs.readFileSync(path.join(directory, "state.json"));
  const running = await launch(t, directory);
  const event = must(running.event);
  assert.equal(event.mode, "native-direct");
  assert.equal(event.toolProtocol, "prompt");
  assert.match(event.origin, /^http:\/\/127\.0\.0\.1:/);
  assert.equal((await fetch(event.origin + "/health")).status, 200);
  assert.equal((await fetch(event.origin + "/ready")).status, 503);
  assert.deepEqual(fs.readFileSync(path.join(directory, "state.json")), before);
  running.child.kill("SIGTERM");
  const exit = await running.exited;
  if (process.platform === "win32") {
    assert.equal(exit[1], "SIGTERM");
    return;
  }
  assert.deepEqual(exit, [0, null]);
  assert.equal(fs.existsSync(path.join(directory, "runtime.lock")), false);
  assert.deepEqual(fs.readdirSync(directory), ["state.json"]);
});
void test("invalid port, public HTTP, short password and passwordless remote bind fail safely", async (t) => {
  for (const [overrides, expected] of [
    [{ PORT: "invalid" }, "INVALID_SETTINGS"],
    [
      {
        GATEWAY_HOST: "0.0.0.0",
        GATEWAY_ALLOW_REMOTE: "1",
        GATEWAY_PUBLIC_ORIGIN: "http://example.test",
      },
      "TLS_REQUIRED",
    ],
    [{ GATEWAY_ADMIN_PASSWORD: "short" }, "ADMIN_PASSWORD_MIN_12_CHARS"],
    [
      {
        GATEWAY_ADMIN_PASSWORD: "",
        GATEWAY_HOST: "0.0.0.0",
        GATEWAY_ALLOW_REMOTE: "1",
        GATEWAY_PUBLIC_ORIGIN: "https://example.test",
      },
      "ADMIN_PASSWORD_REQUIRED_FOR_REMOTE",
    ],
  ]) {
    const running = await launch(t, state(t), overrides as Record<string, string | undefined>);
    const [code] = await running.exited;
    assert.equal(code, 1);
    assert.equal(parseJson<{ code?: string }>(running.errors.trim()).code, expected);
    assert.equal(running.event, null);
  }
});
void test("occupied port exits nonzero and removes only its own state lock", async (t) => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const directory = state(t);
  const running = await launch(t, directory, {
    PORT: String((server.address() as { port: number }).port),
  });
  assert.equal((await running.exited)[0], 1);
  assert.equal(parseJson<{ code?: string }>(running.errors.trim()).code, "EADDRINUSE");
  assert.equal(fs.existsSync(path.join(directory, "runtime.lock")), false);
});

void test("real entry loads private dotenv and skips password only when it is unset", async (t) => {
  const directory = state(t);
  const first = await launch(t, directory, { GATEWAY_ADMIN_PASSWORD: "" });
  const firstEvent = must(first.event);
  assert.ok(firstEvent.origin);
  const bootstrap = await fetch(firstEvent.origin + "/admin/api/session");
  assert.equal(bootstrap.status, 200);
  assert.equal(((await bootstrap.json()) as UntypedRecord).authRequired, false);
  assert.ok(bootstrap.headers.get("set-cookie"));
  first.child.kill("SIGTERM");
  await first.exited;
  const envDirectory = state(t),
    file = path.join(envDirectory, ".env");
  fs.writeFileSync(
    file,
    'GATEWAY_ADMIN_PASSWORD="synthetic-dotenv-password"\n',
    { mode: 0o600 },
  );
  const second = await launch(t, directory, {
    GATEWAY_ADMIN_PASSWORD: undefined,
    GATEWAY_ENV_FILE: file,
  });
  const secondEvent = must(second.event);
  assert.equal(
    (await fetch(secondEvent.origin + "/admin/api/session")).status,
    401,
  );
  const signedIn = await fetch(secondEvent.origin + "/admin/api/login", {
    method: "POST",
    headers: {
      Origin: secondEvent.origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ password: "synthetic-dotenv-password" }),
  });
  assert.equal(signedIn.status, 200);
  assert.equal(((await signedIn.json()) as UntypedRecord).authRequired, true);
  second.child.kill("SIGTERM");
  await second.exited;
});

void test('entry enforces the account routing allowlist without credential requests or state changes', async t => {
  const directory = state(t), store = (new StateStore({ directory, adminPassword: password }) as TestStateStore);
  store.data.profile = { context: 2, enableFst: true, clientId: 'synthetic-client', clientSecret: 'synthetic-secret', scopes: ['synthetic-scope'] };
  store.data.accounts = ['acc-0', 'acc-1'].map(id => ({ id, label: 'Synthetic', enabled: true, status: 'ready', refreshToken: 'synthetic-refresh', createdAt: 0 })); store.save();
  const before = fs.readFileSync(path.join(directory, 'state.json'));
  for (const [ids, expectedStatus, count] of [['["acc-0"]', 200, 1], ['[]', 503, 0], ['["no-such-account"]', 503, 0]] as [string, number, number][]) {
    const running = await launch(t, directory, { GATEWAY_ROUTING_ACCOUNT_IDS: ids });
    const event = must(running.event);
    const r = await fetch(event.origin + '/ready'); assert.equal(r.status, expectedStatus); const ready: unknown = await r.json();
    assert.equal((ready as { routingPolicy: { mode: string }; eligibleAccounts: number }).routingPolicy.mode, 'account_allowlist'); assert.equal((ready as { routingPolicy: { mode: string }; eligibleAccounts: number }).eligibleAccounts, count);
    assert.deepEqual(fs.readFileSync(path.join(directory, 'state.json')), before);
    running.child.kill('SIGTERM'); await running.exited;
  }
  for (const invalid of ['', 'null', '{}']) {
    const running = await launch(t, directory, { GATEWAY_ROUTING_ACCOUNT_IDS: invalid });
    assert.equal((await running.exited)[0], 1); assert.equal(parseJson<{ code?: string }>(running.errors.trim()).code, 'INVALID_ROUTING_ACCOUNT_IDS');
    assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
  }
});

void test('entry validates and applies GATEWAY_ALLOWED_PROBE_HOSTS', async (t) => {
  const directory = state(t);
  for (const invalid of ['bad/host', 'gateway.default,,other', '   ']) {
    const running = await launch(t, directory, { GATEWAY_ALLOWED_PROBE_HOSTS: invalid });
    assert.equal((await running.exited)[0], 1);
    assert.equal(parseJson<{ code?: string }>(running.errors.trim()).code, 'INVALID_PROBE_HOSTS');
    assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
  }
  const running = await launch(t, directory, {
    GATEWAY_ALLOWED_PROBE_HOSTS: 'gateway.default,gateway.default.svc.cluster.example:18989',
  });
  const port = new URL(must(running.event).origin).port;
  const { get } = await import('node:http');
  for (const [host, expectedStatus] of [
    ['gateway.default', 200],
    ['gateway.default.svc.cluster.example:18989', 200],
    ['gateway.default.svc.cluster.example:9999', 403],
    ['attacker.invalid', 403],
  ] as [string, number][]) {
    const status = await new Promise<number>((resolve, reject) => {
      get({ hostname: '127.0.0.1', port, path: '/health', headers: { Host: host } }, (res) => {
        res.resume();
        resolve(res.statusCode as number);
      }).on('error', reject);
    });
    assert.equal(status, expectedStatus, host);
  }
  running.child.kill('SIGTERM');
  const exit = await running.exited;
  if (process.platform !== 'win32') assert.deepEqual(exit, [0, null]);
});

void test('entry auto-recovers stale runtime.lock after SIGKILL and releases lock cleanly on SIGHUP', { skip: process.platform === 'win32' }, async (t) => {
  const directory = state(t);
  const first = await launch(t, directory);
  assert.equal(must(first.event).event, 'gateway.started');
  assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), true);

  first.child.kill('SIGKILL');
  const [code, signal] = await first.exited;
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
  assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), true);

  const recovered = await launch(t, directory);
  assert.equal(must(recovered.event).event, 'gateway.started');
  assert.equal((await fetch(must(recovered.event).origin + '/health')).status, 200);

  recovered.child.kill('SIGHUP');
  assert.deepEqual(await recovered.exited, [0, null]);
  assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
});

void test('repeated SIGTERM and SIGINT during in-flight connection drain do not bypass shutdown or leak runtime.lock', { skip: process.platform === 'win32' }, async (t) => {
  const directory = state(t);
  const running = await launch(t, directory);
  const port = Number(new URL(must(running.event).origin).port);
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  await new Promise((resolve) => {
    socket.write(
      `POST /admin/api/login HTTP/1.1\r\nHost: 127.0.0.1:${textValue(port)}\r\nOrigin: ${textValue(must(running.event).origin)}\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{"password":`,
      resolve,
    );
  });
  await new Promise((r) => setTimeout(r, 80));
  running.child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 100));
  running.child.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 100));
  running.child.kill('SIGTERM');
  assert.deepEqual(await running.exited, [0, null]);
  assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
  assert.deepEqual(fs.readdirSync(directory), ['state.json']);
});

void test('startup failure forces nonzero exit and unlocks state even when close() rejects or hangs with surviving handles', async (t) => {
  const runFault = async (faultMode: string) => {
    const directory = state(t);
    const loaderDir = state(t);
    const loaderFile = path.join(loaderDir, 'fault-loader.mjs');
    fs.writeFileSync(
      loaderFile,
      `
      import http from 'node:http';
      setInterval(() => {}, 60000);
      http.Server.prototype.listen = function () {
        queueMicrotask(() => this.emit('error', Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' })));
        return this;
      };
      http.Server.prototype.close = function () {
        if (process.env.SYNTHETIC_CLOSE_FAULT === 'throw') throw new Error('SYNTHETIC_CLOSE_REJECTED');
        return this;
      };
      `,
      { mode: 0o600 },
    );
    const envDir = state(t);
    const envFile = path.join(envDir, '.env');
    fs.writeFileSync(envFile, '# synthetic\n', { mode: 0o600 });
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (name.startsWith('GATEWAY_') || name === 'PORT') Reflect.deleteProperty(env, name);
    }
    const startedAt = Date.now();
    const child = spawn(
      process.execPath,
      [`--import=${pathToFileURL(loaderFile).href}`, 'src/gateway-server.ts'],
      {
        env: {
          ...env,
          GATEWAY_DATA_DIR: directory,
          GATEWAY_ENV_FILE: envFile,
          GATEWAY_ADMIN_PASSWORD: password,
          PORT: '0',
          SYNTHETIC_CLOSE_FAULT: faultMode,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    let errors = '';
    child.stderr.on('data', (chunk: Buffer | string) => { errors += chunk.toString(); });
    const [code, signal] = await Promise.race([
      once(child, 'exit'),
      new Promise<never>((_, reject) => setTimeout(() => { reject(new Error(`${faultMode} cleanup hung`)); }, 12000)),
    ]) as [number | null, string | null];
    return { elapsedMs: Date.now() - startedAt, code, signal, errors, directory };
  };

  const rejected = await runFault('throw');
  assert.equal(rejected.code, 1);
  assert.equal(rejected.signal, null);
  assert.ok(rejected.elapsedMs < 3000, `rejected cleanup took too long: ${textValue(rejected.elapsedMs)}ms`);
  assert.deepEqual(JSON.parse(rejected.errors.trim()), {
    event: 'gateway.start_failed',
    code: 'EADDRINUSE',
    cleanupCode: 'CLOSE_FAILED',
  });
  assert.equal(fs.existsSync(path.join(rejected.directory, 'runtime.lock')), false);

  const hung = await runFault('hang');
  assert.equal(hung.code, 1);
  assert.equal(hung.signal, null);
  assert.ok(hung.elapsedMs >= 6500 && hung.elapsedMs < 11000, `hung watchdog timing unexpected: ${textValue(hung.elapsedMs)}ms`);
  assert.deepEqual(JSON.parse(hung.errors.trim()), {
    event: 'gateway.start_failed',
    code: 'EADDRINUSE',
    cleanupCode: 'SHUTDOWN_TIMEOUT',
  });
  assert.equal(fs.existsSync(path.join(hung.directory, 'runtime.lock')), false);
});

void test('clean SIGTERM/SIGHUP shutdown and clean startup-failure exit promptly even with surviving ref handles (#21)', async (t) => {
  const loaderDir = state(t);
  const keepaliveLoader = path.join(loaderDir, 'keepalive-loader.mjs');
  fs.writeFileSync(
    keepaliveLoader,
    `setInterval(() => {}, 60000);\n`,
    { mode: 0o600 },
  );

  const signals: readonly ('SIGTERM' | 'SIGHUP')[] = process.platform === 'win32' ? [] : ['SIGTERM', 'SIGHUP'];
  for (const sig of signals) {
    const directory = state(t);
    const envDir = state(t);
    const envFile = path.join(envDir, '.env');
    fs.writeFileSync(envFile, '# synthetic\n', { mode: 0o600 });
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (name.startsWith('GATEWAY_') || name === 'PORT') Reflect.deleteProperty(env, name);
    }
    const child = spawn(
      process.execPath,
      [`--import=${pathToFileURL(keepaliveLoader).href}`, 'src/gateway-server.ts'],
      {
        env: {
          ...env,
          GATEWAY_DATA_DIR: directory,
          GATEWAY_ENV_FILE: envFile,
          GATEWAY_ADMIN_PASSWORD: password,
          PORT: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    let output = '';
    child.stdout.on('data', (c: Buffer | string) => { output += c.toString(); });
    const until = Date.now() + 8000;
    while (!output.includes('\n') && child.exitCode === null && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(output.includes('gateway.started'), `expected startup line for ${sig}`);
    const startedStopAt = Date.now();
    child.kill(sig);
    const [code, signal] = await Promise.race([
      once(child, 'exit'),
      new Promise<never>((_, reject) => setTimeout(() => { reject(new Error(`${sig} shutdown hung with surviving handle`)); }, 5000)),
    ]) as [number | null, string | null];
    assert.equal(code, 0, `${sig} clean shutdown must exit 0`);
    assert.equal(signal, null);
    assert.ok(Date.now() - startedStopAt < 3000);
    assert.equal(fs.existsSync(path.join(directory, 'runtime.lock')), false);
  }

  // Startup failure with clean close + surviving handle must also exit 1 immediately (not hang).
  const badDir = state(t);
  const envDir = state(t);
  const envFile = path.join(envDir, '.env');
  fs.writeFileSync(envFile, '# synthetic\n', { mode: 0o600 });
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith('GATEWAY_') || name === 'PORT') Reflect.deleteProperty(env, name);
  }
  const failChild = spawn(
    process.execPath,
    [`--import=${pathToFileURL(keepaliveLoader).href}`, 'src/gateway-server.ts'],
    {
      env: {
        ...env,
        GATEWAY_DATA_DIR: badDir,
        GATEWAY_ENV_FILE: envFile,
        GATEWAY_ADMIN_PASSWORD: 'short',
        PORT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  t.after(() => {
    if (failChild.exitCode === null && failChild.signalCode === null) failChild.kill('SIGKILL');
  });
  const [failCode, failSignal] = await Promise.race([
    once(failChild, 'exit'),
    new Promise<never>((_, reject) => setTimeout(() => { reject(new Error('startup failure hung with surviving handle')); }, 5000)),
  ]) as [number | null, string | null];
  assert.equal(failCode, 1);
  assert.equal(failSignal, null);
  assert.equal(fs.existsSync(path.join(badDir, 'runtime.lock')), false);
});

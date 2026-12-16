// Defense in depth for the reviewed fixed-list Node probes, not an OS sandbox
// for untrusted test code. No external TCP/fetch or UDP paths are allowed.
import net from 'node:net';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
let denied = 0;
const reject = (): never => { denied++; throw Object.assign(Error('OFFLINE_NETWORK_DENIED'), { code: 'OFFLINE_NETWORK_DENIED' }); };
const local = (host: unknown): boolean => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host).toLowerCase());
const connectDescriptor = Object.getOwnPropertyDescriptor(net.Socket.prototype, 'connect');
const connectOriginal: unknown = connectDescriptor?.value;
if (typeof connectOriginal !== 'function') throw new TypeError('net.Socket.prototype.connect missing');
const patchedConnect = function(this: net.Socket, ...args: unknown[]): net.Socket {
  let options: unknown = args[0];
  if (Array.isArray(options)) options = options[0];
  const optionsRecord: Readonly<Record<string, unknown>> | null = typeof options === 'object' && options !== null ? options as Readonly<Record<string, unknown>> : null;
  const host: unknown = optionsRecord !== null ? optionsRecord.host ?? 'localhost' : typeof args[1] === 'string' ? args[1] : 'localhost';
  const port: unknown = optionsRecord !== null ? optionsRecord.port : options;
  if (!local(host) || !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) return reject();
  const result: unknown = Reflect.apply(connectOriginal, this, args);
  if (!(result instanceof net.Socket)) throw new TypeError('net.Socket.connect returned unexpected value');
  return result;
};
net.Socket.prototype.connect = patchedConnect;
const fetchOriginal = globalThis.fetch;
type FetchInputLike = string | URL | { url: string };
globalThis.fetch = (input: FetchInputLike, init?: RequestInit): Promise<Response> => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!['http:', 'https:'].includes(url.protocol) || !local(url.hostname)) return reject();
  return fetchOriginal(input as Parameters<typeof fetchOriginal>[0], init);
};
dgram.createSocket = reject;
syncBuiltinESMExports();
process.on('exit', () => {
  if (denied) { console.error(`OFFLINE_NETWORK_DENIED: ${String(denied)} blocked attempt(s)`); process.exitCode = 1; }
});

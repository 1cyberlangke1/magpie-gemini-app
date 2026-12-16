import { BlockList, isIP } from 'node:net';
import { protocolError } from './tool-protocol.ts';
import { hasControlChars } from './text-guards.ts';

export const MAX_REMOTE_IMAGE_URL_BYTES = 8192;
const MAX_WEB_URL_LENGTH = 4096;
const NON_PUBLIC_WEB_HOST_SUFFIX = /(?:^|\.)(?:localhost|local|localdomain|internal|home|lan|arpa|invalid|test|onion)$/i;
export function isSafeWebUrl(urlString: unknown): boolean {
  if (typeof urlString !== 'string' || !urlString) return false;
  if (urlString.includes('\\') || hasControlChars(urlString) || urlString.trim() !== urlString) return false;
  if (Buffer.byteLength(urlString) > MAX_WEB_URL_LENGTH) return false;
  let parsed: URL;
  try { parsed = new URL(urlString); } catch { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname.startsWith('[') || !hostname.includes('.')) return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) || /^\d+$/.test(hostname)) return false;
  if (NON_PUBLIC_WEB_HOST_SUFFIX.test(hostname)) return false;
  const labels = hostname.split('.');
  if (!/[a-z]/i.test(labels[labels.length - 1] || '')) return false;
  return labels.every(label => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
}
const blocked = new BlockList();
const blockedV4: Array<[string, number]> = [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]];
for (const [address, prefix] of blockedV4) blocked.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList(); globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6: Array<[string, number]> = [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]];
for (const [address, prefix] of blockedV6) blocked.addSubnet(address, prefix, 'ipv6');
export function isPublicImageAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? !blocked.check(address, 'ipv4') : family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}
export function parseRemoteImageUrl(value: unknown): URL {
  const fail = (): never => { throw protocolError('UNSAFE_IMAGE_URL', 400); };
  if (typeof value !== 'string' || !value.length || Buffer.byteLength(value) > MAX_REMOTE_IMAGE_URL_BYTES || value.includes('#') || value.includes('\\') || hasControlChars(value) || /\s/.test(value)) fail();
  let url: URL | undefined; try { url = new URL(value as string); } catch { fail(); }
  const parsedUrl = url as URL;
  if (!['http:', 'https:'].includes(parsedUrl.protocol) || !/^https?:\/\//i.test(value as string) || parsedUrl.username || parsedUrl.password || parsedUrl.hash || parsedUrl.port || !parsedUrl.hostname) fail();
  const host = parsedUrl.hostname.replace(/^\[|\]$/g, '');
  if ((isIP(host) && !isPublicImageAddress(host)) || host.endsWith('.') || (!host.includes('.') && !isIP(host)) || /(?:^|\.)(?:localhost|local|internal|home|lan|invalid|test|onion)$/.test(host)) fail();
  return parsedUrl;
}

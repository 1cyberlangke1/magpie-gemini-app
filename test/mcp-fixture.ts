// Shared synthetic fixtures for MCP extension tests (tiny encoded images).
import { deflateSync } from 'node:zlib';
import { must } from './strict-helpers.ts';

export function makeTinyPng(): Buffer {
  const crcTable = Uint32Array.from({ length: 256 }, (_, v) => {
    for (let i = 0; i < 8; i++) v = v & 1 ? (v >>> 1) ^ 0xedb88320 : v >>> 1;
    return v >>> 0;
  });
  const crc32 = (buf: Uint8Array) => {
    let v = 0xffffffff;
    for (const byte of buf) v = must(crcTable[(v ^ byte) & 255]) ^ (v >>> 8);
    return (v ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const t = Buffer.from(type), len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const TINY_PNG = makeTinyPng();
export const TINY_PNG_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
export const TINY_GIF = Buffer.from('R0lGODdhAQABAIEAAP8AAAAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==', 'base64');
export const TINY_GIF_URL = `data:image/gif;base64,${TINY_GIF.toString('base64')}`;

// Shared synthetic fixtures for native image tests (wire frames + fake turns).
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { asyncFromSync, must } from './strict-helpers.ts';

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
export const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
export const SAMPLE_GG_DL_URL =
  'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqncSx0qgU0EyrCoCl_PjMmaWHt';

// Input: packed varint bytes. Output: decoded numbers.
export function decodePackedVarints(buf: Uint8Array): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < buf.length) {
    let val = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = must(buf[i++]);
      val |= (b & 127) << shift;
      if (!(b & 128)) break;
      shift += 7;
    }
    out.push(val);
  }
  return out;
}

export interface ImageGenFrameOptions {
  url?: string; mimeType?: string; imageId?: string; generator?: string; width?: number; height?: number;
  fileSize?: number; attribution?: string; displayName?: string; text?: string; includeImage?: boolean;
}
// Input: frame field overrides. Output: encoded native response frame bytes.
export function buildImageGenResponseFrame({
  url = SAMPLE_GG_DL_URL,
  mimeType = 'image/png',
  imageId = 'im_synthetic_1234',
  generator = 'imagen_default.ultra',
  width = 2048,
  height = 2048,
  fileSize = TINY_PNG.length,
  attribution = 'Used Nano Banana 3 model',
  displayName = 'Nano Banana 3',
  text = '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n',
  includeImage = true,
}: ImageGenFrameOptions = {}) {
  const dims = Buffer.concat([v(1, width), v(2, height), v(3, fileSize)]);
  const asset = Buffer.concat([
    m(4, Buffer.from(url)),
    m(12, Buffer.from(mimeType)),
    m(16, dims),
  ]);
  const content31 = Buffer.concat([
    m(1, m(4, asset)),
    m(4, m(19, Buffer.from(generator))),
    m(9, Buffer.from(imageId)),
  ]);
  const genImg = Buffer.concat([
    m(1, Buffer.from(url)),
    m(3, m(1, content31)),
    m(8, m(12, Buffer.from(mimeType))),
    m(10, Buffer.from(imageId)),
  ]);
  const msgTree = m(1, m(21, m(1, genImg)));
  const modelResp = Buffer.concat([
    m(1, Buffer.from('rc_img_1')),
    m(2, m(1, Buffer.from(text))),
    ...(includeImage ? [m(5, msgTree)] : []),
  ]);
  const inner = Buffer.concat([
    m(1, modelResp),
    v(9, 1),
    m(30, Buffer.from(attribution)),
    m(52, Buffer.from(displayName)),
  ]);
  return m(1003, m(1, inner));
}

export type NativeTurnEvent = { type: string; httpStatus?: number; grpcStatus?: number; bytes?: Buffer; [key: string]: unknown };
// Input: frame bytes plus terminal event. Output: fake openTurn handle with async-iterator events.
export function makeFakeTurn(frames: Buffer[], endEvent: NativeTurnEvent = { type: 'end', httpStatus: 200, grpcStatus: 0 }) {
  return {
    events: (function() { return asyncFromSync((function* () {
      for (const bytes of frames) yield { type: 'frame', bytes };
      yield endEvent;
    })()); })(),
    cancel() {},
  };
}

export interface ImageGenFrameVariantOptions {
  url?: string; completed?: boolean; text?: string; includeImage?: boolean;
  field2OnlyUrl?: string | null; imageIdOnly?: string | null;
}
// Input: frame variant overrides. Output: encoded native response frame bytes.
export function buildImageGenFrameVariant({
  url = SAMPLE_GG_DL_URL,
  completed = true,
  text = '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n',
  includeImage = true,
  field2OnlyUrl = null,
  imageIdOnly = null,
}: ImageGenFrameVariantOptions = {}) {
  const genImgParts: Buffer[] = [];
  if (includeImage && url) {
    const dims = Buffer.concat([v(1, 1024), v(2, 1024), v(3, TINY_PNG.length)]);
    const asset = Buffer.concat([m(4, Buffer.from(url)), m(12, Buffer.from('image/png')), m(16, dims)]);
    const content31 = Buffer.concat([m(1, m(4, asset)), m(4, m(19, Buffer.from('imagen_default.ultra'))), m(9, Buffer.from('im_var_1'))]);
    genImgParts.push(m(1, Buffer.from(url)), m(3, m(1, content31)), m(8, m(12, Buffer.from('image/png'))), m(10, Buffer.from('im_var_1')));
  } else if (field2OnlyUrl) {
    genImgParts.push(m(2, Buffer.from(field2OnlyUrl)));
  } else if (imageIdOnly) {
    genImgParts.push(m(10, Buffer.from(imageIdOnly)));
  }
  const modelParts = [m(1, Buffer.from('rc_img_var')), m(2, m(1, Buffer.from(text)))];
  if (genImgParts.length) {
    modelParts.push(m(5, m(1, m(21, m(1, Buffer.concat(genImgParts))))));
  }
  const innerParts = [m(1, Buffer.concat(modelParts)), m(30, Buffer.from('Used Nano Banana 3 model')), m(52, Buffer.from('Nano Banana 3'))];
  if (completed) innerParts.push(v(9, 1));
  return m(1003, m(1, Buffer.concat(innerParts)));
}

// Input: none. Output: controllable fake turn whose events the test pushes/fails/ends manually.
type QueueItem = { ok: true; value: unknown } | { ok: false; error: unknown };
type Waiting = { resolve: (result: IteratorResult<unknown>) => void; reject: (error: unknown) => void };
export function makeControllableTurn() {
  const queue: QueueItem[] = [];
  let waiting: Waiting | null = null;
  let closed = false;
  let cancelled = false;
  return {
    get cancelled() { return cancelled; },
    push(ev: unknown) {
      if (closed) return;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.resolve({ value: ev, done: false });
      } else {
        queue.push({ ok: true, value: ev });
      }
    },
    fail(err: unknown) {
      if (closed) return;
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.reject(err);
      } else {
        queue.push({ ok: false, error: err });
      }
    },
    end() {
      if (closed) return;
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.resolve({ value: undefined, done: true });
      }
    },
    turn: {
      events: {
        [Symbol.asyncIterator]() { return this; },
        next(): Promise<IteratorResult<unknown>> {
          if (queue.length) {
            const item = must(queue.shift());
            return item.ok ? Promise.resolve({ value: item.value, done: false }) : Promise.reject(item.error instanceof Error ? item.error : new Error('Synthetic native image failure', { cause: item.error }));
          }
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise<IteratorResult<unknown>>((resolve, reject) => { waiting = { resolve, reject }; });
        },
      },
      cancel() {
        cancelled = true;
        closed = true;
        if (waiting) {
          const w = waiting;
          waiting = null;
          w.resolve({ value: undefined, done: true });
        }
      },
    },
  };
}

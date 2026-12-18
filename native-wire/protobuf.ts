// Wire-only editor: no generated schema, reflection, network, or native loading.
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_FIELDS = 100000;
const MAX_DEPTH = 32;
const MAX_FIELD = 0x1fffffff;

/** 输入：任意 Buffer；输出：校验后的同一 Buffer；预期：超 16 MiB 抛 RangeError。 */
export interface ProtoField {
  number: number;
  wire: number;
  raw: Buffer;
  payload: Buffer;
}

interface SequenceResult {
  fields: ProtoField[];
  end: number;
  contentEnd?: number;
}

interface VarintResult {
  value: number | bigint;
  end: number;
}

function bytes(input: Buffer): Buffer {
  if (!Buffer.isBuffer(input)) throw new TypeError('Expected Buffer');
  if (input.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds 16 MiB');
  return input;
}

function varintSize32(value: number): number {
  if (value < 0x80) return 1;
  if (value < 0x4000) return 2;
  if (value < 0x200000) return 3;
  if (value < 0x10000000) return 4;
  return 5;
}

function writeVarint32(buf: Buffer, offset: number, value: number): number {
  let v = value >>> 0;
  let pos = offset;
  while (v >= 0x80) {
    buf[pos++] = (v & 0x7f) | 0x80;
    v >>>= 7;
  }
  buf[pos++] = v;
  return pos;
}

export function varint(value: number | bigint): Buffer {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError('Invalid integer');
    if (value < 0) throw new RangeError('Outside uint64');
    if (value <= 0xffffffff) {
      const out = Buffer.allocUnsafe(varintSize32(value));
      writeVarint32(out, 0, value);
      return out;
    }
  } else if (typeof value !== 'bigint') {
    throw new RangeError('Invalid integer');
  }
  let n = BigInt(value);
  if (n < 0n || n > 0xffffffffffffffffn) throw new RangeError('Outside uint64');
  const out: number[] = [];
  do {
    out.push(Number(n & 127n) | (n > 127n ? 128 : 0));
    n >>= 7n;
  } while (n);
  return Buffer.from(out);
}

function readVarint(input: Buffer, start: number): VarintResult {
  const len = input.length;
  if (start >= len) throw new Error('Truncated varint');
  const b0 = input[start];
  if (b0 === undefined) throw new Error('Truncated varint');
  if (b0 < 128) return { value: b0, end: start + 1 };

  if (start + 1 >= len) throw new Error('Truncated varint');
  const b1 = input[start + 1];
  if (b1 === undefined) throw new Error('Truncated varint');
  let lo = (b0 & 127) | ((b1 & 127) << 7);
  if (b1 < 128) return { value: lo, end: start + 2 };

  if (start + 2 >= len) throw new Error('Truncated varint');
  const b2 = input[start + 2];
  if (b2 === undefined) throw new Error('Truncated varint');
  lo |= (b2 & 127) << 14;
  if (b2 < 128) return { value: lo, end: start + 3 };

  if (start + 3 >= len) throw new Error('Truncated varint');
  const b3 = input[start + 3];
  if (b3 === undefined) throw new Error('Truncated varint');
  lo |= (b3 & 127) << 21;
  if (b3 < 128) return { value: lo, end: start + 4 };

  let n = BigInt(lo);
  for (let i = 4; i < 10; i++) {
    if (start + i >= len) throw new Error('Truncated varint');
    const b = input[start + i];
    if (b === undefined) throw new Error('Truncated varint');
    if (i === 9 && b > 1) throw new Error('Varint overflows uint64');
    n |= BigInt(b & 127) << BigInt(i * 7);
    if (!(b & 128)) return { value: n, end: start + i + 1 };
  }
  throw new Error('Invalid varint');
}

export function decodeVarint(payload: Buffer): number | bigint {
  const res = readVarint(payload, 0);
  if (typeof res.value === 'number') return res.value;
  return res.value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(res.value) : res.value;
}

export function decodeSafeUint(payload: Buffer): number | null {
  try {
    const value = decodeVarint(payload);
    return typeof value === 'number' ? value : null;
  } catch {
    return null;
  }
}

export function findUniqueField(
  fields: readonly ProtoField[],
  number: number,
  onDuplicate?: (fieldNumber: number) => never,
): ProtoField | undefined {
  let found: ProtoField | undefined;
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry !== undefined && entry.number === number) {
      if (found !== undefined) {
        if (onDuplicate) onDuplicate(number);
        throw new Error(`Duplicate field ${String(number)}`);
      }
      found = entry;
    }
  }
  return found;
}

export function lengthDelimited(number: number, value: Buffer): Buffer {
  bytes(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_FIELD) throw new RangeError('Invalid field number');
  const tag = (number * 8 + 2) >>> 0;
  const len = value.length;
  const total = varintSize32(tag) + varintSize32(len) + len;
  if (total > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds 16 MiB');
  const out = Buffer.allocUnsafe(total);
  let pos = writeVarint32(out, 0, tag);
  pos = writeVarint32(out, pos, len);
  value.copy(out, pos);
  return out;
}

export function varintField(number: number, value: number | bigint): Buffer {
  if (!Number.isInteger(number) || number < 1 || number > MAX_FIELD) throw new RangeError('Invalid field number');
  const tag = (number * 8) >>> 0;
  const tagSize = varintSize32(tag);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError('Invalid integer');
    if (value < 0) throw new RangeError('Outside uint64');
    if (value <= 0xffffffff) {
      const out = Buffer.allocUnsafe(tagSize + varintSize32(value));
      const pos = writeVarint32(out, 0, tag);
      writeVarint32(out, pos, value);
      return out;
    }
  } else if (typeof value !== 'bigint') {
    throw new RangeError('Invalid integer');
  } else if (value >= 0n && value <= 0xffffffffn) {
    const numVal = Number(value);
    const out = Buffer.allocUnsafe(tagSize + varintSize32(numVal));
    const pos = writeVarint32(out, 0, tag);
    writeVarint32(out, pos, numVal);
    return out;
  }
  const encoded = varint(value);
  const out = Buffer.allocUnsafe(tagSize + encoded.length);
  writeVarint32(out, 0, tag);
  encoded.copy(out, tagSize);
  return out;
}

// Unknown fields retain their original key/length/value bytes, even noncanonical
// (but valid) varints. Legacy groups are opaque and bounded, not dropped.
export function parse(input: Buffer): ProtoField[] {
  bytes(input);
  let count = 0;
  function sequence(start: number, group: number | null, depth: number): SequenceResult {
    if (depth > MAX_DEPTH) throw new Error('Group nesting exceeds limit');
    const fields: ProtoField[] = [];
    let pos = start;
    while (pos < input.length) {
      if (++count > MAX_FIELDS) throw new Error('Too many fields');
      const begin = pos;
      const key = readVarint(input, pos);
      pos = key.end;
      let number: number;
      let wire: number;
      if (typeof key.value === 'number') {
        number = key.value >>> 3;
        wire = key.value & 7;
      } else {
        if (key.value > 0xffffffffn) throw new Error('Invalid field number');
        const keyNum = Number(key.value);
        number = keyNum >>> 3;
        wire = keyNum & 7;
      }
      if (number < 1 || number > MAX_FIELD) throw new Error('Invalid field number');
      if (wire === 4) {
        if (number !== group) throw new Error('Unmatched end group');
        return { fields, end: pos, contentEnd: begin };
      }
      let payloadStart = pos, payloadEnd: number | undefined;
      if (wire === 0) pos = readVarint(input, pos).end;
      else if (wire === 1) pos += 8;
      else if (wire === 5) pos += 4;
      else if (wire === 2) {
        const size = readVarint(input, pos);
        const sizeNum = typeof size.value === 'number'
          ? size.value
          : size.value > BigInt(MAX_MESSAGE_BYTES)
            ? MAX_MESSAGE_BYTES + 1
            : Number(size.value);
        if (sizeNum > MAX_MESSAGE_BYTES) throw new Error('Oversized length');
        payloadStart = size.end;
        pos = payloadStart + sizeNum;
      } else if (wire === 3) {
        const nested = sequence(pos, number, depth + 1);
        payloadEnd = nested.contentEnd;
        pos = nested.end;
      } else throw new Error('Unsupported wire type');
      if (pos > input.length) throw new Error('Truncated field');
      payloadEnd ??= pos;
      fields.push({ number, wire, raw: input.subarray(begin, pos),
        payload: input.subarray(payloadStart, payloadEnd) });
    }
    if (group !== null) throw new Error('Unterminated group');
    return { fields, end: pos };
  }
  return sequence(0, null, 0).fields;
}

export function singular(input: Buffer, number: number, { required = false }: { required?: boolean } = {}): Buffer | undefined {
  // Protobuf singular messages may merge duplicates. Reject rather than silently
  // choose a fragment or accidentally alter merge/oneof semantics.
  const first = findUniqueField(parse(input), number, () => {
    throw new Error(`Ambiguous duplicate singular field ${String(number)}`);
  });
  if (first === undefined) {
    if (required) throw new Error(`Missing required existing field ${String(number)}`);
    return undefined;
  }
  if (first.wire !== 2) throw new Error(`Field ${String(number)} must be length-delimited`);
  return first.payload;
}

export function replaceFields(input: Buffer, number: number, values: readonly Buffer[]): Buffer {
  if (!Array.isArray(values)) throw new TypeError('Expected replacement array');
  const replacementValues: readonly Buffer[] = values;
  let replacementSize = 0;
  for (const value of replacementValues) {
    bytes(value);
    replacementSize += value.length + varint(value.length).length + varint(BigInt(number) * 8n + 2n).length;
    if (replacementSize > MAX_MESSAGE_BYTES) throw new RangeError('Replacements exceed 16 MiB');
  }
  const replacements = replacementValues.map(v => lengthDelimited(number, v));
  const fields = parse(input), out: Buffer[] = [];
  let inserted = false;
  for (const field of fields) {
    if (field.number === number) {
      if (field.wire !== 2) throw new Error(`Field ${String(number)} has wrong wire type`);
      if (!inserted) out.push(...replacements);
      inserted = true;
    } else out.push(field.raw);
  }
  if (!inserted) out.push(...replacements);
  if (out.reduce((size, part) => size + part.length, 0) > MAX_MESSAGE_BYTES)
    throw new RangeError('Edited message exceeds 16 MiB');
  return bytes(Buffer.concat(out));
}

export function removeFields(input: Buffer, numbers: readonly number[]): Buffer {
  return bytes(Buffer.concat(parse(input).filter(f => !numbers.includes(f.number)).map(f => f.raw)));
}

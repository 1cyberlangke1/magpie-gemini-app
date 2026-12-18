import { TOOL_LIMITS } from '../native-wire/consumer-tool-codec.ts';
import { protocolError } from './tool-protocol-errors.ts';
import type { JsonValue } from './prompt-tool-schema.ts';

export type { JsonValue };
const JSON_SCALAR_RE = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
const HEX4_RE = /[0-9a-fA-F]{4}/y;

function isWellFormedUtf16(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return false;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** Bounded JSON parser: rejects duplicate keys, non-finite numbers and deep or
 * oversized trees, rather than silently overwriting ambiguous arguments. */
export function parseBoundedJson(textInput: unknown, { status = 400 }: { status?: number } = {}): JsonValue {
  const bad = (reason: string = 'invalid_syntax'): never => {
    const error = protocolError('INVALID_TOOL_JSON', status);
    error.toolProtocolReason = reason;
    throw error;
  };
  if (typeof textInput !== 'string') bad('invalid_syntax');
  const text: string = textInput as string;
  if (Buffer.byteLength(text) > TOOL_LIMITS.bytes) bad('limit_exceeded');
  let pos = 0, nodes = 0;
  const ws = (): void => {
    while (pos < text.length) {
      const code = text.charCodeAt(pos);
      if (code === 32 || code === 9 || code === 10 || code === 13) pos++;
      else break;
    }
  };
  const string = (): string => {
    const start = pos++;
    let hasEscape = false;
    let hasSurrogate = false;
    while (pos < text.length) {
      const code = text.charCodeAt(pos++);
      if (code === 34) {
        if (!hasEscape) {
          const raw = text.slice(start + 1, pos - 1);
          if (hasSurrogate && !isWellFormedUtf16(raw)) bad('invalid_surrogate');
          return raw;
        }
        let result: unknown;
        try { result = JSON.parse(text.slice(start, pos)); } catch { bad('invalid_syntax'); }
        if (typeof result !== 'string' || !isWellFormedUtf16(result)) bad('invalid_surrogate');
        return result as string;
      }
      if (code === 10 || code === 13) bad('raw_newline_in_string');
      if (code < 0x20) bad('control_char_in_string');
      if (code >= 0xd800 && code <= 0xdfff) hasSurrogate = true;
      if (code === 92) {
        hasEscape = true;
        if (pos >= text.length) bad('unterminated_json');
        const esc = text.charCodeAt(pos++);
        if (esc === 117) {
          HEX4_RE.lastIndex = pos;
          if (!HEX4_RE.test(text)) bad('invalid_escape');
          pos += 4;
        } else if (
          esc !== 34 && esc !== 92 && esc !== 47 &&
          esc !== 98 && esc !== 102 && esc !== 110 && esc !== 114 && esc !== 116
        ) {
          bad('invalid_escape');
        }
      }
    }
    bad('unterminated_json');
    return '';
  };
  const value = (depth: number): JsonValue => {
    if (++nodes > TOOL_LIMITS.nodes || depth > TOOL_LIMITS.depth) bad('limit_exceeded');
    ws();
    if (pos >= text.length) bad('unterminated_json');
    if (text[pos] === '"') return string();
    if (text[pos] === '{' || text[pos] === '[') {
      const object = text[pos++] === '{', result: Record<string, JsonValue> | JsonValue[] = object ? Object.create(null) as Record<string, JsonValue> : [];
      const end = object ? '}' : ']';
      ws();
      if (pos >= text.length) bad('unterminated_json');
      if (text[pos] === end) { pos++; return result; }
      for (;;) {
        ws();
        if (pos >= text.length) bad('unterminated_json');
        if (text[pos] === end) bad('trailing_comma');
        let key = '';
        if (object) {
          if (text[pos] !== '"') bad('invalid_syntax');
          key = string();
          if (Object.hasOwn(result, key)) bad('duplicate_key');
          ws();
          if (pos >= text.length) bad('unterminated_json');
          if (text[pos++] !== ':') bad('unexpected_token_after_string');
        }
        ws();
        const childWasString = text.charCodeAt(pos) === 34;
        const child = value(depth + 1);
        if (object) (result as Record<string, JsonValue>)[key] = child; else (result as JsonValue[]).push(child);
        ws();
        if (pos >= text.length) bad('unterminated_json');
        const separator = text[pos++];
        if (separator === end) return result;
        if (separator !== ',') bad(childWasString ? 'unexpected_token_after_string' : 'invalid_syntax');
      }
    }
    JSON_SCALAR_RE.lastIndex = pos;
    const token = JSON_SCALAR_RE.exec(text);
    if (!token) bad('invalid_syntax');
    const tokenText = token?.[0] ?? '';
    pos += tokenText.length;
    if (tokenText === 'true') return true;
    if (tokenText === 'false') return false;
    if (tokenText === 'null') return null;
    const num = Number(tokenText);
    if (!Number.isFinite(num)) bad('nonfinite_number');
    return num;
  };
  const result = value(0);
  ws();
  if (pos !== text.length) {
    bad(text[pos] === '{' || text[pos] === '[' || text[pos] === ',' ? 'multiple_root_values' : 'invalid_syntax');
  }
  return result;
}


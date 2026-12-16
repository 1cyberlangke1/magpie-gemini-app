import { TOOL_LIMITS } from '../native-wire/consumer-tool-codec.ts';
import { protocolError } from './tool-protocol-errors.ts';
import type { JsonValue } from './prompt-tool-schema.ts';

export type { JsonValue };
const JSON_SCALAR_RE = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
const HEX4_RE = /[0-9a-fA-F]{4}/y;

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
    while (pos < text.length) {
      const ch = text[pos] ?? '';
      pos++;
      if (ch === '"') {
        let result: unknown;
        try { result = JSON.parse(text.slice(start, pos)); } catch { bad('invalid_syntax'); }
        if (typeof result !== 'string' || !result.isWellFormed()) bad('invalid_surrogate');
        return result as string;
      }
      if (ch === '\n' || ch === '\r') bad('raw_newline_in_string');
      if (ch.charCodeAt(0) < 0x20) bad('control_char_in_string');
      if (ch === '\\') {
        if (pos >= text.length) bad('unterminated_json');
        const esc = text[pos] ?? '';
        pos++;
        if (esc === 'u') {
          HEX4_RE.lastIndex = pos;
          if (!HEX4_RE.test(text)) bad('invalid_escape');
          pos += 4;
        } else if (!'"\\/bfnrt'.includes(esc)) {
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
        const childWasString = (() => { ws(); return text[pos] === '"'; })();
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
    const result = JSON.parse(tokenText) as JsonValue;
    if (typeof result === 'number' && !Number.isFinite(result)) bad('nonfinite_number');
    return result;
  };
  const result = value(0);
  ws();
  if (pos !== text.length) {
    bad(text[pos] === '{' || text[pos] === '[' || text[pos] === ',' ? 'multiple_root_values' : 'invalid_syntax');
  }
  return result;
}


// Lexical primitives for JS/TS module scanning.
// 输入：源码字符串与偏移；输出：解码后的字面量值与下一偏移；预期：未终止字面量抛错。
export interface LiteralReadResult {
  value: string;
  next: number;
}

export interface TemplateChunkResult {
  kind: 'end' | 'expr';
  value: string;
  next: number;
}

export function isIdentStartChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  ) {
    return true;
  }
  return code >= 128 && /[\p{ID_Start}]/u.test(ch);
}

export function isIdentPartChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  ) {
    return true;
  }
  return code >= 128 && /[\p{ID_Continue}\u200c\u200d]/u.test(ch);
}

export function isHexDigit(ch: string | undefined): boolean {
  return ch !== undefined && /^[0-9A-Fa-f]$/.test(ch);
}

export function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

export function readEscapeSequence(src: string, pos: number, label: string): LiteralReadResult {
  // pos points just after the backslash
  if (pos >= src.length) {
    throw new Error(`Unterminated escape sequence in ${label}`);
  }
  const ch: string = src[pos] as string;
  if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
    return { value: '', next: pos + 1 };
  }
  if (ch === '\r') {
    return { value: '', next: src[pos + 1] === '\n' ? pos + 2 : pos + 1 };
  }
  switch (ch) {
    case 'n':
      return { value: '\n', next: pos + 1 };
    case 'r':
      return { value: '\r', next: pos + 1 };
    case 't':
      return { value: '\t', next: pos + 1 };
    case 'b':
      return { value: '\b', next: pos + 1 };
    case 'f':
      return { value: '\f', next: pos + 1 };
    case 'v':
      return { value: '\v', next: pos + 1 };
    case '0': {
      const nextCh = src[pos + 1];
      if (!isDigit(nextCh)) {
        return { value: '\0', next: pos + 1 };
      }
      break;
    }
    case 'x': {
      const hex = src.slice(pos + 1, pos + 3);
      if (hex.length !== 2 || !/^[0-9A-Fa-f]{2}$/.test(hex)) {
        throw new Error(`Invalid hex escape in ${label}`);
      }
      return { value: String.fromCharCode(parseInt(hex, 16)), next: pos + 3 };
    }
    case 'u': {
      if (src[pos + 1] === '{') {
        const end = src.indexOf('}', pos + 2);
        if (end === -1) throw new Error(`Unterminated unicode escape in ${label}`);
        const hex = src.slice(pos + 2, end);
        if (!/^[0-9A-Fa-f]+$/.test(hex)) throw new Error(`Invalid unicode escape in ${label}`);
        const cp = parseInt(hex, 16);
        if (cp > 0x10ffff) throw new Error(`Unicode escape out of range in ${label}`);
        return { value: String.fromCodePoint(cp), next: end + 1 };
      }
      const hex = src.slice(pos + 1, pos + 5);
      if (hex.length !== 4 || !/^[0-9A-Fa-f]{4}$/.test(hex)) {
        throw new Error(`Invalid unicode escape in ${label}`);
      }
      return { value: String.fromCharCode(parseInt(hex, 16)), next: pos + 5 };
    }
    default:
      break;
  }
  return { value: ch, next: pos + 1 };
}

export function readStringLiteral(src: string, start: number, quote: string, label: string): LiteralReadResult {
  let out = '';
  let i = start + 1;
  while (i < src.length) {
    const ch: string = src[i] as string;
    if (ch === quote) {
      return { value: out, next: i + 1 };
    }
    if (ch === '\\') {
      const esc = readEscapeSequence(src, i + 1, label);
      out += esc.value;
      i = esc.next;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      throw new Error(`Unterminated string literal in ${label}`);
    }
    out += ch;
    i++;
  }
  throw new Error(`Unterminated string literal in ${label}`);
}

export function readTemplateChunk(src: string, start: number, label: string): TemplateChunkResult {
  // start points just after ` or closing } of ${...}
  let out = '';
  let i = start;
  while (i < src.length) {
    const ch: string = src[i] as string;
    if (ch === '`') {
      return { kind: 'end', value: out, next: i + 1 };
    }
    if (ch === '$' && src[i + 1] === '{') {
      return { kind: 'expr', value: out, next: i + 2 };
    }
    if (ch === '\\') {
      const esc = readEscapeSequence(src, i + 1, label);
      out += esc.value;
      i = esc.next;
      continue;
    }
    if (ch === '\r') {
      out += '\n';
      i += src[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    out += ch;
    i++;
  }
  throw new Error(`Unterminated template literal in ${label}`);
}

export function readRegexLiteral(src: string, start: number, label: string): number {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch: string = src[i] as string;
    if (ch === '\\') {
      i += 2;
      if (i > src.length) throw new Error(`Unterminated regex literal in ${label}`);
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
      throw new Error(`Unterminated regex literal in ${label}`);
    }
    if (ch === '[') {
      inClass = true;
      i++;
      continue;
    }
    if (ch === ']' && inClass) {
      inClass = false;
      i++;
      continue;
    }
    if (ch === '/' && !inClass) {
      i++;
      while (i < src.length && isIdentPartChar(src[i])) i++;
      return i;
    }
    i++;
  }
  throw new Error(`Unterminated regex literal in ${label}`);
}

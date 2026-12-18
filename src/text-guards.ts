// Input: string. Output: true iff it contains C0 control chars (U+0000-U+001F) or DEL (U+007F).
// Expected: pure UTF-16 code-unit scan, no regex control-character literal.
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// Input: string. Output: true iff it contains control chars except TAB/LF/CR, including C1.
// Expected: matches the diagnostic thought-summary rejection ranges without a regex literal.
export function hasNonWhitespaceControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

// Input: string. Output: string with each run of C0/DEL/C1 controls replaced by one space.
// Expected: printable text and TAB/LF/newlines stay intact for later whitespace folding.
export function replaceControlCharsWithSpace(value: string): string {
  let out = '';
  let spanStart = 0;
  let inRun = false;
  let dirty = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const removed = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    if (removed) {
      if (!inRun) {
        if (i > spanStart) out += value.slice(spanStart, i);
        out += ' ';
        inRun = true;
        dirty = true;
      }
      spanStart = i + 1;
      continue;
    }
    inRun = false;
  }
  if (!dirty) return value;
  if (spanStart < value.length) out += value.slice(spanStart);
  return out;
}

// Input: string. Output: string with C0 (except TAB/LF), DEL, and C1 (U+007F-U+009F) chars removed.
// Expected: preserves printable text and TAB/LF while safely filtering control characters.
export function stripControlChars(value: string): string {
  let out = '';
  let spanStart = 0;
  let dirty = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x08 || (code >= 0x0b && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      if (i > spanStart) out += value.slice(spanStart, i);
      spanStart = i + 1;
      dirty = true;
    }
  }
  if (!dirty) return value;
  if (spanStart < value.length) out += value.slice(spanStart);
  return out;
}

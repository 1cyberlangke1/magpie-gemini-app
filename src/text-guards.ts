// Input: string. Output: true iff it contains C0 control chars (U+0000-U+001F) or DEL (U+007F).
// Expected: pure UTF-16 code-unit scan, no regex control-character literal.
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

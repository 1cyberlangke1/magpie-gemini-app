// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
// eslint-disable-next-line no-control-regex
const NON_WHITESPACE_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_RUNS_RE = /[\x00-\x1f\x7f-\x9f]+/g;
// eslint-disable-next-line no-control-regex
const STRIP_CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]+/g;

// Input: string. Output: true iff it contains C0 control chars (U+0000-U+001F) or DEL (U+007F).
export const hasControlChars = (value: string): boolean => CONTROL_CHARS_RE.test(value);

// Input: string. Output: true iff it contains control chars except TAB/LF/CR, including C1.
export const hasNonWhitespaceControlChars = (value: string): boolean => NON_WHITESPACE_CONTROL_CHARS_RE.test(value);

// Input: string. Output: string with each run of C0/DEL/C1 controls replaced by one space.
export const replaceControlCharsWithSpace = (value: string): string => value.replace(CONTROL_RUNS_RE, ' ');

// Input: string. Output: string with C0 (except TAB/LF), DEL, and C1 (U+007F-U+009F) chars removed.
export const stripControlChars = (value: string): string => value.replace(STRIP_CONTROL_CHARS_RE, '');

import crypto from 'node:crypto';
import { TOOL_LIMITS } from '../native-wire/consumer-tool-codec.ts';
import { TOOL_NAME_RE } from './prompt-tool-schema.ts';
import { parseBoundedJson } from './tool-protocol-json.ts';
import { compileToolPolicy, validateToolCall } from './tool-protocol-policy.ts';
import type { ToolPolicy } from './tool-protocol-policy.ts';
import { plainObject, protocolError, fail } from './tool-protocol-errors.ts';
import type { ProtocolError } from './tool-protocol-errors.ts';

const CALLER_RESULT_MARKER = '[Caller tool result]';

// Single source of truth for classifying an unquoted buffer against the internal
// `[Caller tool result]` + `{"tool_call_id":` wire format (supporting spaces, tabs, LF, and CRLF).
// Returns:
// - 'match'   : confirmed synthetic wire block prefix
// - 'pending' : valid prefix that could still become a 'match' with more bytes
// - 'none'    : definitely ordinary text (safe to stream immediately)
type CallerResultWireState = 'match' | 'pending' | 'none';
function classifyCallerResultWire(str: string, { jsonOnly = false }: { jsonOnly?: boolean } = {}): CallerResultWireState {
  if (!str.length) return 'pending';
  const first = str.charCodeAt(0);
  if (first !== 32 && first !== (jsonOnly ? 123 : 91)) return 'none';
  let i = 0;
  const skipIndent = (): void => {
    let spaces = 0;
    while (i < str.length && spaces < 3 && str[i] === ' ') { i++; spaces++; }
  };
  const matchLiteral = (literal: string): 'pending' | 'none' | 'ok' => {
    const rem = str.length - i;
    if (rem <= 0) return 'pending';
    if (rem < literal.length) return literal.startsWith(str.slice(i)) ? 'pending' : 'none';
    if (!str.startsWith(literal, i)) return 'none';
    i += literal.length;
    return 'ok';
  };
  skipIndent();
  if (i >= str.length) return 'pending';
  if (!jsonOnly) {
    const m = matchLiteral(CALLER_RESULT_MARKER);
    if (m !== 'ok') return m;
    let sawSep = false;
    while (i < str.length && (str[i] === ' ' || str[i] === '\t')) { i++; sawSep = true; }
    if (i < str.length && (str[i] === '\r' || str[i] === '\n')) {
      if (str[i] === '\r') {
        i++;
        if (i === str.length) return 'pending';
        if (str[i] !== '\n') return 'none';
      }
      i++;
      sawSep = true;
      skipIndent();
    }
    if (i === str.length) return 'pending';
    if (!sawSep) return 'none';
  }
  const j = matchLiteral('{"tool_call_id"');
  if (j !== 'ok') return j;
  while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i++;
  if (i === str.length) return 'pending';
  return str[i] === ':' ? 'match' : 'none';
}

/** Bounded tool-fence splitter. Only complete JSON/name/schema-checked calls
 * become call events; preview exposes ordinary pending text, never a tool body.
 * Once at least one real tool_call has been emitted, any unquoted hallucinated
 * `[Caller tool result]` continuation and everything after it is suppressed so
 * the caller receives only the real tool calls. Even before any tool_call, an
 * unquoted wire-format `[Caller tool result]` + `{"tool_call_id":...}` block is
 * rejected as recoverable MALFORMED_TOOL_CALL when leading (no prior visible
 * text) or suppressed when trailing after real visible text. */
const URL_PREVIEW_TRIGGERS = ['http://', 'https://', 'www.', '[http://', '[https://', '[www.'];
const BLOCK_PREFIX_RE = /^(?: {4}|\t| {0,3}(?:>|[-+*][ \t]|\d+[.)][ \t]))/;
const TILDE_FENCE_OPEN_RE = /^ {0,3}~{3,}/;
const OPENING_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const SPAN_OPEN_PREFIX = '[span_';
const SPAN_START_SUFFIX = 'start_span)';
const SPAN_END_SUFFIX = 'end_span)';
const MAX_SPAN_ID_DIGITS = 6;
function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}
export interface SpanMarkerMatch {
  kind: 'none' | 'partial' | 'full';
  length: number;
}
const SPAN_MATCH_NONE: Readonly<SpanMarkerMatch> = Object.freeze({ kind: 'none', length: 0 });
function isToolCallFenceTail(text: string, from: number): boolean {
  let p = from;
  while (p < text.length && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;
  if (!text.startsWith('tool_call', p)) return false;
  p += 9;
  while (p < text.length && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;
  return p === text.length;
}
export function matchGroundingSpanMarker(str: string, i: number): SpanMarkerMatch {
  const len = str.length;
  if (i >= len || str.charCodeAt(i) !== 91 /* '[' */) return SPAN_MATCH_NONE;
  const rem = len - i;
  const prefixCheck = rem < 6 ? rem : 6;
  for (let k = 1; k < prefixCheck; k++) {
    if (str.charCodeAt(i + k) !== SPAN_OPEN_PREFIX.charCodeAt(k)) return SPAN_MATCH_NONE;
  }
  if (rem <= 6) return { kind: 'partial', length: rem };
  let pos = i + 6;
  let digits = 0;
  while (pos < len && digits < MAX_SPAN_ID_DIGITS) {
    const c = str.charCodeAt(pos);
    if (c < 48 || c > 57) break;
    pos++;
    digits++;
  }
  if (digits === 0) return SPAN_MATCH_NONE;
  if (pos === len) return { kind: 'partial', length: len - i };
  if (str.charCodeAt(pos) !== 93 /* ']' */) return SPAN_MATCH_NONE;
  pos++;
  if (pos === len) return { kind: 'partial', length: len - i };
  if (str.charCodeAt(pos) !== 40 /* '(' */) return SPAN_MATCH_NONE;
  pos++;
  if (pos === len) return { kind: 'partial', length: len - i };
  const first = str.charCodeAt(pos);
  const suffix = first === 115 /* 's' */ ? SPAN_START_SUFFIX : first === 101 /* 'e' */ ? SPAN_END_SUFFIX : null;
  if (suffix === null) return SPAN_MATCH_NONE;
  const suffixRem = len - pos;
  const suffixCheck = suffixRem < suffix.length ? suffixRem : suffix.length;
  for (let k = 1; k < suffixCheck; k++) {
    if (str.charCodeAt(pos + k) !== suffix.charCodeAt(k)) return SPAN_MATCH_NONE;
  }
  if (suffixRem < suffix.length) return { kind: 'partial', length: len - i };
  return { kind: 'full', length: pos + suffix.length - i };
}
function matchUrlPreviewTrigger(str: string, i: number): 'none' | 'partial' | 'full' {
  const c0 = str.charCodeAt(i);
  if (c0 !== 104 && c0 !== 72 && c0 !== 119 && c0 !== 87 && c0 !== 91) return 'none';
  if (i > 0 && isAsciiAlnum(str.charCodeAt(i - 1))) return 'none';
  const rem = str.length - i;
  let partial = false;
  for (let t = 0; t < URL_PREVIEW_TRIGGERS.length; t++) {
    const trig = URL_PREVIEW_TRIGGERS[t] ?? '';
    if (!trig) continue;
    const len = rem < trig.length ? rem : trig.length;
    let k = 0;
    for (; k < len; k++) {
      let c = str.charCodeAt(i + k);
      if (c >= 65 && c <= 90) c += 32;
      if (c !== trig.charCodeAt(k)) break;
    }
    if (k === trig.length) return 'full';
    if (k === rem) partial = true;
  }
  return partial ? 'partial' : 'none';
}

export interface SplitterToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}
export type SplitterEvent = { type: 'content'; text: string } | { type: 'call'; call: SplitterToolCall };
export interface ToolCallSplitter {
  push(text: string): SplitterEvent[];
  flush(options?: { interrupted?: boolean }): SplitterEvent[];
  preview(): string;
  readonly toolCallCount: number;
  readonly suppressed: boolean;
  readonly state: 'text' | 'tool_fence' | 'ordinary_fence' | 'suppressed';
}
export interface CreateToolCallSplitterOptions {
  newId?: () => string;
  policy?: ToolPolicy;
  onStripSpan?: ((start: number, end: number) => void) | null;
  stripGroundingSpans?: boolean;
  preserveSelfLinks?: ReadonlySet<string> | null;
}

const MAX_PRESERVED_SELF_LINKS = 512;

function matchAsciiPrefixLower(str: string, offset: number, prefix: string): boolean {
  if (offset + prefix.length > str.length) return false;
  for (let k = 0; k < prefix.length; k++) {
    let c = str.charCodeAt(offset + k);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== prefix.charCodeAt(k)) return false;
  }
  return true;
}

/** O(N) scanner for Gemini App's Markdown URL auto-linker (`[url](url)`).
 * Skips escaped `\\[`, enforces balanced parens, allows `http(s)://` on target
 * only when label starts with `www.`, and never backtracks quadratically. */
function scanSelfLinkedUrls(
  str: string,
  { onMatch = null, rewrite = false, preserveSelfLinks = null }: {
    onMatch?: ((full: string, label: string) => void) | null;
    rewrite?: boolean;
    preserveSelfLinks?: ReadonlySet<string> | null;
  } = {},
): string {
  if (!str.includes('](')) return str;
  let out: string | null = null;
  let copyFrom = 0;
  for (let i = 0; i < str.length;) {
    if (str.charCodeAt(i) !== 91) { i++; continue; }
    let bs = 0;
    for (let k = i - 1; k >= 0 && str.charCodeAt(k) === 92; k--) bs++;
    if (bs & 1) { i++; continue; }
    const isHttps = matchAsciiPrefixLower(str, i + 1, 'https://');
    const isHttp = !isHttps && matchAsciiPrefixLower(str, i + 1, 'http://');
    const isWww = !isHttps && !isHttp && matchAsciiPrefixLower(str, i + 1, 'www.');
    if (!isHttps && !isHttp && !isWww) { i++; continue; }
    let depth = 0;
    let closeIdx = -1;
    let j = i + 1;
    for (; j < str.length; j++) {
      const code = str.charCodeAt(j);
      if (code === 93) {
        if (depth === 0 && j > i + 1 && j + 1 < str.length && str.charCodeAt(j + 1) === 40) closeIdx = j;
        break;
      }
      if (code <= 32 || code === 91) break;
      if (code === 40) depth++;
      else if (code === 41) { if (depth === 0) break; depth--; }
    }
    if (closeIdx === -1) { i = j > i ? (j < str.length && str.charCodeAt(j) === 91 ? j : j + 1) : i + 1; continue; }
    const label = str.slice(i + 1, closeIdx);
    const tStart = closeIdx + 2;
    let tEnd = -1;
    if (str.startsWith(label, tStart) && str.charCodeAt(tStart + label.length) === 41) {
      tEnd = tStart + label.length + 1;
    } else if (isWww) {
      const sLen = matchAsciiPrefixLower(str, tStart, 'https://') ? 8 : matchAsciiPrefixLower(str, tStart, 'http://') ? 7 : 0;
      if (sLen > 0 && str.startsWith(label, tStart + sLen) && str.charCodeAt(tStart + sLen + label.length) === 41) {
        tEnd = tStart + sLen + label.length + 1;
      }
    }
    if (tEnd === -1) { i = closeIdx + 1; continue; }
    const full = str.slice(i, tEnd);
    if (onMatch) onMatch(full, label);
    if (rewrite && !(preserveSelfLinks && preserveSelfLinks.has(full))) {
      out = (out ?? '') + str.slice(copyFrom, i) + label;
      copyFrom = tEnd;
    }
    i = tEnd;
  }
  return !rewrite || out === null ? str : out + str.slice(copyFrom);
}

/** Collect literal `[url](url)` sequences from caller messages so Markdown edits stay exact. */
export function extractLiteralSelfLinks(body: { messages?: unknown } | null | undefined): Set<string> | null {
  const messages = Array.isArray(body?.messages) ? (body.messages as unknown[]) : [];
  if (!messages.length) return null;
  const preserved = new Set<string>();
  const collect = (text: unknown): void => {
    if (preserved.size >= MAX_PRESERVED_SELF_LINKS || typeof text !== 'string' || !text.includes('](')) return;
    scanSelfLinkedUrls(text, { onMatch: (full) => { if (preserved.size < MAX_PRESERVED_SELF_LINKS) preserved.add(full); } });
  };
  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = rawMsg as { role?: unknown; content?: unknown };
    if (msg.role === 'assistant') continue;
    if (typeof msg.content === 'string') collect(msg.content);
    else if (Array.isArray(msg.content)) {
      for (const p of msg.content as unknown[]) {
        if (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string') {
          collect((p as { text: string }).text);
        }
      }
    }
    if (preserved.size >= MAX_PRESERVED_SELF_LINKS) break;
  }
  return preserved.size > 0 ? preserved : null;
}

/** Recursively unwrap self-linked URLs inside parsed `tool_call` arguments. */
export function unlinkToolArgUrls(value: unknown, preserveSelfLinks: ReadonlySet<string> | null = null): unknown {
  if (typeof value === 'string') return scanSelfLinkedUrls(value, { rewrite: true, preserveSelfLinks });
  if (Array.isArray(value)) return value.map((item) => unlinkToolArgUrls(item, preserveSelfLinks));
  if (!plainObject(value)) return value;
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) result[key] = unlinkToolArgUrls(value[key], preserveSelfLinks);
  return result;
}

export function createToolCallSplitter({ newId = () => 'call_' + crypto.randomBytes(12).toString('hex'), policy = compileToolPolicy([]), onStripSpan = null, stripGroundingSpans = true, preserveSelfLinks = null }: CreateToolCallSplitterOptions = {}): ToolCallSplitter {
  let pending = '', pendingBytes = 0, pendingEndsHighSurrogate = false, pendingHasNonWs = false, scanned = 0, seen = 0, closed = false, suppressed = false, bytes = 0, consumedChars = 0;
  let mode: 'text' | 'tool' | 'ordinary' = 'text', marker = '`', fenceLength = 3, toolBody = '', toolBytes = 0, headerBytes = 0, inlineTicks = 0;
  let hasVisibleContent = false, leadingWhitespace = '', heldMarkerLine: string | null = null, heldMarkerOffset = 0;
  const clearPending = (): void => { pending = ''; pendingBytes = 0; pendingEndsHighSurrogate = false; pendingHasNonWs = false; scanned = 0; };
  const clearHeldMarker = (): void => { heldMarkerLine = null; heldMarkerOffset = 0; };
  const ids = new Set<string>();
  const pushContent = (events: SplitterEvent[], chunk: string): void => {
    if (!chunk) return;
    if (!hasVisibleContent && seen === 0) {
      if (!chunk.trim().length) {
        leadingWhitespace += chunk;
        return;
      }
      hasVisibleContent = true;
      events.push({ type: 'content', text: leadingWhitespace + chunk });
      leadingWhitespace = '';
      return;
    }
    if (!hasVisibleContent && chunk.trim().length > 0) hasVisibleContent = true;
    events.push({ type: 'content', text: chunk });
  };
  const malformed = (reason: string, offset?: number): never => {
    const error = protocolError('MALFORMED_TOOL_CALL', 502);
    error.toolProtocolReason = reason;
    if (offset !== undefined) error.postFenceOffset = offset;
    throw error;
  };
  const handleZeroCallHallucination = (offset: number): void => {
    clearHeldMarker();
    if (!hasVisibleContent) {
      leadingWhitespace = '';
      malformed('hallucinated_caller_result', offset);
    }
    suppressed = true;
  };
  const emitCall = (events: SplitterEvent[]): void => {
    const parsed = parseBoundedJson(toolBody.trim(), { status: 502 });
    if (!plainObject(parsed) || Object.keys(parsed).some((k: string) => k !== 'name' && k !== 'arguments') || typeof parsed.name !== 'string' || !TOOL_NAME_RE.test(parsed.name) || !plainObject(parsed.arguments)) fail('INVALID_TOOL_CALL', 502);
    const parsedRecord = parsed as Record<string, unknown>;
    parsedRecord.arguments = unlinkToolArgUrls(parsedRecord.arguments, preserveSelfLinks);
    validateToolCall(parsedRecord.name, parsedRecord.arguments, policy);
    if (++seen > TOOL_LIMITS.calls) fail('TOOL_CALL_LIMIT', 502);
    const id = newId();
    if (typeof id !== 'string' || !/^call_[A-Za-z0-9_-]{1,200}$/.test(id) || ids.has(id)) fail('INVALID_TOOL_CALL_ID', 502);
    ids.add(id);
    if (leadingWhitespace) {
      events.push({ type: 'content', text: leadingWhitespace });
      leadingWhitespace = '';
    }
    events.push({ type: 'call', call: { id, type: 'function', function: { name: parsedRecord.name as string, arguments: JSON.stringify(parsedRecord.arguments) } } });
  };
  const scanInlineText = (text: string, raw: string, eol: string, events: SplitterEvent[], { interrupted = false, allowToolFence = true, persistTicks = true, rawOffset = 0 }: { interrupted?: boolean; allowToolFence?: boolean; persistTicks?: boolean; rawOffset?: number } = {}): void => {
    let ticks = persistTicks ? inlineTicks : 0;
    if (ticks > 0) {
      if (text.indexOf('`') === -1) { pushContent(events, raw); return; }
    } else if (!interrupted && text.indexOf('`') === -1 && text.indexOf('[') === -1 && text.indexOf('\\') === -1) {
      pushContent(events, raw);
      return;
    }
    let lastBacktickRun: Map<number, number> | null = null;
    let out: string | null = null;
    let copyFrom = 0;
    const flushPrefixAndReset = (endIdx: number): void => {
      const prefix = out !== null ? out + text.slice(copyFrom, endIdx) : text.slice(0, endIdx);
      if (prefix) pushContent(events, prefix);
      if (persistTicks) inlineTicks = 0;
    };
    for (let i = 0; i < text.length;) {
      if (seen > 0 && !ticks) {
        if (text.startsWith(CALLER_RESULT_MARKER, i)) {
          suppressed = true;
          flushPrefixAndReset(i);
          return;
        }
        if (interrupted && text[i] === '[' && CALLER_RESULT_MARKER.startsWith(text.slice(i))) {
          flushPrefixAndReset(i);
          return;
        }
      }
      if (text[i] === '\\' && !ticks) {
        i += 2;
        while (text[i] === '`' && text[i - 1] === '`') i++;
        continue;
      }
      if (stripGroundingSpans && !ticks && text.charCodeAt(i) === 91 /* '[' */) {
        const span = matchGroundingSpanMarker(text, i);
        if (span.kind === 'full') {
          out = (out ?? '') + text.slice(copyFrom, i);
          if (typeof onStripSpan === 'function') onStripSpan(rawOffset + i, rawOffset + i + span.length);
          i += span.length;
          copyFrom = i;
          continue;
        }
        if (interrupted && span.kind === 'partial') {
          flushPrefixAndReset(i);
          return;
        }
      }
      if (interrupted && !ticks && matchUrlPreviewTrigger(text, i) !== 'none') {
        flushPrefixAndReset(i);
        return;
      }
      if (text[i] !== '`') { i++; continue; }
      let end = i; while (text[end] === '`') end++;
      const length = end - i;
      // Historical successful responses may append an actual block after prose.
      // It still needs an exact label/newline and cannot be inside inline code.
      if (allowToolFence && !ticks && length >= 3 && eol && isToolCallFenceTail(text, end)) {
        flushPrefixAndReset(i);
        mode = 'tool'; fenceLength = length; headerBytes = Buffer.byteLength(text.slice(i) + eol);
        return;
      }
      if (!ticks) {
        if (!persistTicks || interrupted) {
          if (lastBacktickRun === null) {
            lastBacktickRun = new Map();
            for (let j = i; j < text.length;) {
              if (text[j] !== '`') { j++; continue; }
              let runEnd = j;
              while (text[runEnd] === '`') runEnd++;
              lastBacktickRun.set(runEnd - j, j);
              j = runEnd;
            }
          }
          if ((lastBacktickRun.get(length) ?? -1) >= end) ticks = length;
        } else {
          ticks = length;
        }
      } else if (ticks === length) ticks = 0;
      i = end;
    }
    if (persistTicks) inlineTicks = ticks;
    pushContent(events, out !== null ? (out + text.slice(copyFrom) + eol) : raw);
  };
  const inlineText = (text: string, raw: string, eol: string, events: SplitterEvent[], interrupted: boolean = false, lineStartOffset: number = 0): void => {
    if (BLOCK_PREFIX_RE.test(text)) {
      inlineTicks = 0;
      scanInlineText(text, raw, eol, events, { interrupted, allowToolFence: false, persistTicks: false, rawOffset: lineStartOffset });
      return;
    }
    if (inlineTicks && !text.trim()) inlineTicks = 0;
    scanInlineText(text, raw, eol, events, { interrupted, allowToolFence: true, persistTicks: true, rawOffset: lineStartOffset });
  };
  const line = (raw: string, final: boolean, events: SplitterEvent[], lineStartOffset: number = consumedChars, interrupted: boolean = false): void => {
    if (suppressed) return;
    const rawLen = raw.length;
    const eol = rawLen > 0 && raw.charCodeAt(rawLen - 1) === 10 ? (rawLen > 1 && raw.charCodeAt(rawLen - 2) === 13 ? '\r\n' : '\n') : '';
    const text = eol ? raw.slice(0, -eol.length) : raw;
    if (heldMarkerLine !== null) {
      if (mode === 'text' && !inlineTicks && seen === 0 && classifyCallerResultWire(text, { jsonOnly: true }) === 'match') {
        handleZeroCallHallucination(heldMarkerOffset);
        return;
      }
      pushContent(events, heldMarkerLine);
      clearHeldMarker();
    }
    // Prefix-only matching avoids backtracking across long untrusted lines.
    const c0 = text.charCodeAt(0);
    const opening = (c0 === 96 || c0 === 126 || c0 === 32) ? OPENING_FENCE_RE.exec(text) : null;
    const openingMatchLength = opening?.[0].length ?? 0;
    const run = opening?.[1], info = opening ? text.slice(openingMatchLength) : '';
    if (mode === 'tool') {
      if (run?.[0] === '`' && run.length >= fenceLength) {
        // JSON/name/schema validation, not incidental Markdown suffix layout,
        // authorizes the call. Never scan the suffix again as another request.
        try {
          emitCall(events);
        } catch (err) {
          if (err && typeof err === 'object') (err as ProtocolError).postFenceOffset = lineStartOffset + openingMatchLength;
          throw err;
        }
        mode = 'text'; toolBody = ''; toolBytes = 0; inlineTicks = 0;
        if (info.trim()) {
          scanInlineText(info, info + eol, eol, events, { interrupted, allowToolFence: false, persistTicks: false, rawOffset: lineStartOffset + openingMatchLength });
        } else if (eol) pushContent(events, eol);
        return;
      }
      if (run?.[0] === '`' && info.trim()) malformed('closing_fence');
      toolBody += raw; toolBytes += Buffer.byteLength(raw);
      if (toolBytes > TOOL_LIMITS.bytes + 4) fail('TOOL_SIZE_LIMIT', 502);
      return;
    }
    if (mode === 'ordinary') {
      pushContent(events, raw);
      if (run?.[0] === marker && run.length >= fenceLength && /^[ \t]*$/.test(info)) mode = 'text';
      return;
    }
    if (!opening || (run?.[0] === '`' && info.includes('`'))) {
      if (seen === 0 && !inlineTicks) {
        const wireState = classifyCallerResultWire(raw);
        if (wireState === 'match') {
          handleZeroCallHallucination(lineStartOffset);
          return;
        }
        if (!final && wireState === 'pending' && eol) {
          heldMarkerLine = raw;
          heldMarkerOffset = lineStartOffset;
          return;
        }
      }
      inlineText(text, raw, eol, events, interrupted, lineStartOffset); return;
    }
    const label = info.trim();
    if (label === 'tool_call' && run?.[0] === '`') {
      if (final && !eol) fail('TRUNCATED_TOOL_CALL', 502);
      mode = 'tool'; inlineTicks = 0; fenceLength = run.length; headerBytes = Buffer.byteLength(raw);
      return;
    }
    if (label.startsWith('tool_call')) malformed('opening_fence');
    if (final && !eol && label && 'tool_call'.startsWith(label)) fail('TRUNCATED_TOOL_CALL', 502);
    mode = 'ordinary'; inlineTicks = 0; marker = run?.[0] ?? '`'; fenceLength = (run ?? '').length;
    pushContent(events, raw);
  };
  const drain = (final: boolean, { interrupted = false }: { interrupted?: boolean } = {}): SplitterEvent[] => {
    const events: SplitterEvent[] = []; let consumed = 0, from = scanned;
    const runLine = (raw: string, isFinal: boolean, lineStartOffset: number, isInterrupted: boolean = false): void => {
      try { line(raw, isFinal, events, lineStartOffset, isInterrupted); }
      catch (err) {
        if (err && typeof err === 'object' && (err as ProtocolError).postFenceOffset === undefined) {
          (err as ProtocolError).postFenceOffset = lineStartOffset + raw.length;
        }
        throw err;
      }
    };
    for (;;) {
      const end = pending.indexOf('\n', from);
      if (end < 0) break;
      const lineStartOffset = consumedChars + consumed;
      runLine(pending.slice(consumed, end + 1), false, lineStartOffset);
      consumed = end + 1; from = consumed;
      if (suppressed) { consumedChars += consumed; clearPending(); return events; }
    }
    if (consumed) {
      consumedChars += consumed;
      if (consumed === pending.length) {
        clearPending();
      } else {
        pendingBytes -= Buffer.byteLength(pending.slice(0, consumed));
        pending = pending.slice(consumed);
        pendingHasNonWs = pending.trim().length > 0;
        scanned = pending.length;
      }
    } else {
      scanned = pending.length;
    }
    if (!final && !suppressed && mode === 'text' && !inlineTicks && seen === 0 && pending) {
      if (heldMarkerLine !== null && classifyCallerResultWire(pending, { jsonOnly: true }) === 'match') {
        handleZeroCallHallucination(heldMarkerOffset);
        consumedChars += pending.length; clearPending(); return events;
      }
      if (classifyCallerResultWire(pending) === 'match') {
        if (heldMarkerLine !== null) { pushContent(events, heldMarkerLine); clearHeldMarker(); }
        handleZeroCallHallucination(consumedChars);
        consumedChars += pending.length; clearPending(); return events;
      }
    }
    if (final && pending) {
      // On transport interruption (not a normal completed EOF), never release an unresolved
      // `[Caller tool result]` wire prefix or held marker line as visible content.
      // (For `seen > 0`, `inlineText()` handles per-character backtick-aware partial-marker trimming.)
      if (interrupted && mode === 'text' && !inlineTicks && seen === 0) {
        if (heldMarkerLine !== null && classifyCallerResultWire(pending, { jsonOnly: true }) !== 'none') {
          clearHeldMarker(); clearPending(); return events;
        }
        if (classifyCallerResultWire(pending) !== 'none') {
          if (heldMarkerLine !== null) { pushContent(events, heldMarkerLine); clearHeldMarker(); }
          clearPending(); return events;
        }
      }
      runLine(pending, true, consumedChars, interrupted);
      consumedChars += pending.length;
      clearPending();
      if (suppressed) return events;
    }
    if (final && heldMarkerLine !== null) {
      if (!interrupted) pushContent(events, heldMarkerLine);
      clearHeldMarker();
    }
    if (final && leadingWhitespace) {
      if (!interrupted) events.push({ type: 'content', text: leadingWhitespace });
      leadingWhitespace = '';
    }
    if (mode === 'tool') {
      if (headerBytes + toolBytes + pendingBytes > TOOL_LIMITS.bytes) fail('TOOL_SIZE_LIMIT', 502);
      if (final) fail('TRUNCATED_TOOL_CALL', 502);
    }
    return events;
  };
  // Incremental O(n) preview scanner matching scanInlineText()'s backtick, escape,
  // URL-hold, and grounding-span-stripping rules. Resets automatically whenever pending
  // advances to a new line (consumedChars changes).
  // `pTickHoldOut` conservatively holds URL triggers and grounding span markers inside
  // an unclosed backtick span until a confirmed closing backtick run arrives so preview()
  // agrees with both closed inline code and unclosed interrupted/list-line parsing.
  let pLineOffset = -1, pIdx = 0, pTicks = 0, pHoldOut = -1, pTickHoldOut = -1, pRunStart = -1, pEscTicks = false, pOut = '', pBlockReset = false;
  let crLineOffset = -1, crSyncedLen = 0, crMarkerAt = -1, crTail = '';
  const CR_TAIL_MAX = CALLER_RESULT_MARKER.length - 1;
  const incrementalCallerCut = (str: string): number => {
    if (crLineOffset !== consumedChars || str.length < crSyncedLen) {
      crLineOffset = consumedChars;
      crSyncedLen = 0;
      crMarkerAt = -1;
      crTail = '';
    }
    if (crMarkerAt >= 0) return crMarkerAt;
    if (str.length > crSyncedLen) {
      const delta = str.slice(crSyncedLen);
      const win = crTail + delta;
      const hit = win.indexOf(CALLER_RESULT_MARKER);
      if (hit >= 0) {
        crMarkerAt = crSyncedLen - crTail.length + hit;
        crSyncedLen = str.length;
        return crMarkerAt;
      }
      crTail = win.length > CR_TAIL_MAX ? win.slice(win.length - CR_TAIL_MAX) : win;
      crSyncedLen = str.length;
    }
    const lastBracket = crTail.lastIndexOf('[');
    if (lastBracket >= 0 && CALLER_RESULT_MARKER.startsWith(crTail.slice(lastBracket))) {
      return str.length - (crTail.length - lastBracket);
    }
    return -1;
  };
  const resetPreview = (ticks: number): void => {
    pLineOffset = consumedChars;
    pIdx = 0;
    pTicks = ticks;
    pHoldOut = -1;
    pTickHoldOut = -1;
    pRunStart = -1;
    pEscTicks = false;
    pOut = '';
  };
  const safePendingPreview = (str: string): string => {
    if (/^ {0,3}~{1,2}$/.test(str)) return '';
    const tilde = TILDE_FENCE_OPEN_RE.exec(str);
    if (tilde) {
      const label = str.slice(tilde[0].length).trim();
      if (!label || 'tool_call'.startsWith(label) || label.startsWith('tool_call')) return '';
      return str;
    }
    if (pLineOffset !== consumedChars) {
      pBlockReset = BLOCK_PREFIX_RE.test(str);
      resetPreview(pBlockReset ? 0 : inlineTicks);
    } else if (!pBlockReset && inlineTicks > 0 && BLOCK_PREFIX_RE.test(str)) {
      pBlockReset = true;
      resetPreview(0);
    }
    if (pHoldOut >= 0) return pOut.slice(0, pHoldOut);
    if (pEscTicks) {
      const start = pIdx;
      while (pIdx < str.length && str[pIdx] === '`') pIdx++;
      if (pIdx > start) pOut += str.slice(start, pIdx);
      if (pIdx === str.length) return pOut;
      pEscTicks = false;
    }
    let i = pIdx;
    let copyFrom = i;
    let resumeEnd = -1;
    if (pRunStart >= 0) {
      i = pRunStart;
      copyFrom = pRunStart;
      resumeEnd = pIdx;
      pRunStart = -1;
    }
    const flushClean = (endIdx: number): void => {
      if (endIdx > copyFrom) {
        pOut += str.slice(copyFrom, endIdx);
        copyFrom = endIdx;
      }
    };
    while (i < str.length) {
      if (str[i] === '\\' && !pTicks) {
        if (i + 1 >= str.length) { flushClean(i); pIdx = i; return pOut + '\\'; }
        let next = i + 2;
        if (str[i + 1] === '`') {
          while (next < str.length && str[next] === '`') next++;
          if (next === str.length) { flushClean(next); pIdx = next; pEscTicks = true; return pOut; }
          i = next;
          continue;
        }
        i = next;
        continue;
      }
      if (str[i] !== '`') {
        if (!pTicks) {
          if (stripGroundingSpans && str.charCodeAt(i) === 91 /* '[' */) {
            const span = matchGroundingSpanMarker(str, i);
            if (span.kind === 'full') {
              flushClean(i);
              i += span.length;
              copyFrom = i;
              continue;
            }
            if (span.kind === 'partial') {
              flushClean(i);
              pIdx = i;
              return pOut;
            }
          }
          const urlMatch = matchUrlPreviewTrigger(str, i);
          if (urlMatch === 'full') { flushClean(i); pHoldOut = pOut.length; pIdx = i; return pOut; }
          if (urlMatch === 'partial') { flushClean(i); pIdx = i; return pOut; }
        } else if (pTickHoldOut < 0) {
          if (stripGroundingSpans && str.charCodeAt(i) === 91 /* '[' */) {
            const span = matchGroundingSpanMarker(str, i);
            if (span.kind === 'partial') { flushClean(i); pIdx = i; return pOut; }
            if (span.kind === 'full') { pTickHoldOut = pOut.length + (i - copyFrom); i += span.length; continue; }
          }
          const urlMatch = matchUrlPreviewTrigger(str, i);
          if (urlMatch === 'full') { pTickHoldOut = pOut.length + (i - copyFrom); }
          else if (urlMatch === 'partial') { flushClean(i); pIdx = i; return pOut; }
        }
        i++;
        continue;
      }
      let end = resumeEnd >= 0 ? resumeEnd : i;
      resumeEnd = -1;
      while (end < str.length && str[end] === '`') end++;
      const length = end - i;
      const atLineOpen = i <= 3 && /^ *$/.test(str.slice(0, i));
      if (length >= 3 && (atLineOpen || !pTicks)) {
        flushClean(i);
        pHoldOut = atLineOpen ? 0 : pOut.length;
        pIdx = end;
        return pOut.slice(0, pHoldOut);
      }
      if (end === str.length) {
        flushClean(i);
        pRunStart = i;
        pIdx = end;
        if (pTickHoldOut >= 0) return pOut.slice(0, pTickHoldOut);
        if (atLineOpen) return '';
        if (!pTicks) return pOut;
        return pOut + str.slice(i, end);
      }
      if (!pTicks) pTicks = length;
      else if (pTicks === length) { pTicks = 0; pTickHoldOut = -1; }
      i = end;
    }
    flushClean(i);
    pIdx = i;
    return pTickHoldOut >= 0 ? pOut.slice(0, pTickHoldOut) : pOut;
  };
  return {
    push(text: string): SplitterEvent[] {
      if (closed) fail('SPLITTER_CLOSED', 502);
      if (typeof text !== 'string') fail('RESPONSE_TOO_LARGE', 502);
      const textBytes = Buffer.byteLength(text);
      if ((bytes += textBytes) > 8 * 1024 * 1024) fail('RESPONSE_TOO_LARGE', 502);
      if (suppressed) return [];
      if (text) {
        const firstCode = text.charCodeAt(0);
        pendingBytes += textBytes - (pendingEndsHighSurrogate && firstCode >= 0xdc00 && firstCode <= 0xdfff ? 2 : 0);
        const lastCode = text.charCodeAt(text.length - 1);
        pendingEndsHighSurrogate = lastCode >= 0xd800 && lastCode <= 0xdbff;
        if (!pendingHasNonWs && text.trim().length > 0) pendingHasNonWs = true;
        pending += text;
      }
      return drain(false);
    },
    flush({ interrupted = false }: { interrupted?: boolean } = {}): SplitterEvent[] {
      if (closed) fail('SPLITTER_CLOSED', 502);
      closed = true;
      if (suppressed) return [];
      return drain(true, { interrupted });
    },
    preview(): string {
      if (suppressed || mode === 'tool') return '';
      if (mode === 'ordinary') return pending;
      if (heldMarkerLine !== null) {
        if (classifyCallerResultWire(pending, { jsonOnly: true }) !== 'none') return '';
        const safe = (!inlineTicks && classifyCallerResultWire(pending) !== 'none') ? '' : safePendingPreview(pending);
        return (!hasVisibleContent && seen === 0) ? (leadingWhitespace + heldMarkerLine + safe) : (heldMarkerLine + safe);
      }
      if (!pendingHasNonWs && pending.length <= 3) return '';
      if (!hasVisibleContent && seen === 0 && !pendingHasNonWs) return '';
      if (seen === 0 && !inlineTicks && classifyCallerResultWire(pending) !== 'none') return '';
      let safe = safePendingPreview(pending);
      if (seen > 0) {
        const cut = incrementalCallerCut(safe);
        if (cut >= 0) safe = safe.slice(0, cut);
      }
      if (!hasVisibleContent && seen === 0) {
        if (safe !== pending && !safe.trim()) return '';
        return leadingWhitespace + safe;
      }
      return safe;
    },
    get toolCallCount(): number { return seen; },
    get suppressed(): boolean { return suppressed; },
    get state(): 'text' | 'tool_fence' | 'ordinary_fence' | 'suppressed' { return suppressed ? 'suppressed' : mode === 'tool' ? 'tool_fence' : mode === 'ordinary' ? 'ordinary_fence' : 'text'; },
  };
}

/** Strips upstream `[span_N](start_span|end_span)` markers using the exact same
 * createToolCallSplitter grammar so stripped text and UTF-16 offset ranges can
 * never diverge from live turn output. */
export function stripGroundingSpanMarkers(source: unknown): { text: string; strippedRanges: Array<[number, number]> } {
  if (typeof source !== 'string' || !source.includes(SPAN_OPEN_PREFIX)) {
    return { text: typeof source === 'string' ? source : '', strippedRanges: [] };
  }
  const strippedRanges: Array<[number, number]> = [];
  const splitter = createToolCallSplitter({
    onStripSpan(start: number, end: number): void {
      strippedRanges.push([start, end]);
    },
  });
  const events = [...splitter.push(source), ...splitter.flush()];
  let text = '';
  for (const ev of events) {
    if (ev.type === 'content') text += ev.text;
  }
  return { text, strippedRanges };
}

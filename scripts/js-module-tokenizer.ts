import {
  isDigit,
  isHexDigit,
  isIdentPartChar,
  isIdentStartChar,
  readEscapeSequence,
  readRegexLiteral,
  readStringLiteral,
  readTemplateChunk,
} from './js-module-lexical.ts';

// EcmaScript tokenizer used by the module-specifier scanner.
// 输入：源码文本与标签；输出：token 数组；预期：未终止字面量/模板抛错。
export type EcmaTokenType =
  | 'ident'
  | 'private_ident'
  | 'string'
  | 'template_nosub'
  | 'template_head'
  | 'template_middle'
  | 'template_tail'
  | 'regex'
  | 'number'
  | 'punct';

export interface EcmaToken {
  type: EcmaTokenType;
  value?: string | undefined;
  atStmtStart?: boolean | undefined;
  hadNewlineBefore?: boolean | undefined;
}

interface ForParenEntry {
  kind: 'for';
  depth: number;
  braceBase: number;
  bracketBase: number;
  canHaveOfSep: boolean;
  lhsValidEnd: boolean;
}

type ParenEntry = false | 'cond' | ForParenEntry;

interface PendingBodyEntry {
  parenDepth: number;
  kind: string;
}

const CONDITION_HEADERS = new Set(['if', 'while', 'with']);

const EXPR_EXPECTED_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'default',
  'delete',
  'void',
  'typeof',
  'in',
  'instanceof',
  'new',
  'await',
  'yield',
  'else',
  'do',
]);

const EXPR_EXPECTED_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '=>',
  '...',
  '+',
  '-',
  '~',
  '!',
  '==',
  '===',
  '!=',
  '!==',
  '<',
  '>',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '>>>',
  '*',
  '/',
  '%',
  '**',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '<<=',
  '>>=',
  '>>>=',
  '&=',
  '|=',
  '^=',
  '&&=',
  '||=',
  '??=',
]);

const MULTI_CHAR_OPS = [
  '>>>=',
  '===',
  '!==',
  '>>>',
  '**=',
  '<<=',
  '>>=',
  '&&=',
  '||=',
  '??=',
  '...',
  '=>',
  '==',
  '!=',
  '<=',
  '>=',
  '<<',
  '>>',
  '&&',
  '||',
  '??',
  '**',
  '++',
  '--',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
];

export function tokenizeEcmaModule(sourceText: string, label: string = '<module>'): EcmaToken[] {
  if (typeof sourceText !== 'string') {
    throw new Error(`Expected string source for ${label}`);
  }
  let i = 0;
  if (sourceText.charCodeAt(0) === 0xfeff) i = 1;
  if (sourceText.startsWith('#!', i)) {
    const nl = sourceText.indexOf('\n', i);
    i = nl === -1 ? sourceText.length : nl + 1;
  }

  const tokens: EcmaToken[] = [];
  const parenStack: ParenEntry[] = [];
  const templateStack: Array<{ braceDepth: number }> = [];
  const braceStack: string[] = [];
  const pendingBodyStack: PendingBodyEntry[] = [];
  const scopeTernaryStack: number[] = [0];
  let slashIsRegex = true;
  const slashStartsRegex = (): boolean => slashIsRegex;
  let atStatementStart = true;
  let asyncStartedAtStmt = false;
  let hadNewline = false;
  let bracketDepth = 0;

  function clearStalePendingBody(): void {
    while (pendingBodyStack.length > 0) {
      const top: PendingBodyEntry | undefined = pendingBodyStack[pendingBodyStack.length - 1];
      if (!top || top.parenDepth !== parenStack.length) break;
      pendingBodyStack.pop();
    }
  }

  function isAtForHeaderTopLevel(entry: ParenEntry | undefined): entry is ForParenEntry {
    return Boolean(
      entry &&
      typeof entry === 'object' &&
      parenStack.length === entry.depth &&
      braceStack.length === entry.braceBase &&
      bracketDepth === entry.bracketBase,
    );
  }

  function updateForHeaderState(tok: EcmaToken, afterDot: boolean): boolean {
    const entry = parenStack[parenStack.length - 1];
    if (!isAtForHeaderTopLevel(entry)) return false;

    if (tok.type === 'ident') {
      if (afterDot) {
        entry.lhsValidEnd = entry.canHaveOfSep;
        return false;
      }
      if (tok.value === 'of' && entry.canHaveOfSep && entry.lhsValidEnd) {
        entry.canHaveOfSep = false;
        entry.lhsValidEnd = false;
        return true;
      }
      if ((tok.value === 'var' || tok.value === 'let' || tok.value === 'const') && entry.canHaveOfSep && !entry.lhsValidEnd) {
        entry.lhsValidEnd = false;
        return false;
      }
      if (EXPR_EXPECTED_KEYWORDS.has(tok.value as string)) {
        entry.canHaveOfSep = false;
        entry.lhsValidEnd = false;
        return false;
      }
      if (entry.canHaveOfSep && !entry.lhsValidEnd) {
        entry.lhsValidEnd = true;
      } else {
        entry.canHaveOfSep = false;
        entry.lhsValidEnd = false;
      }
      return false;
    }

    if (tok.type === 'private_ident') {
      entry.lhsValidEnd = afterDot ? entry.canHaveOfSep : false;
      return false;
    }

    if (tok.type === 'punct') {
      if (tok.value === '.' || tok.value === '?.') {
        if (entry.lhsValidEnd) entry.lhsValidEnd = false;
        else entry.canHaveOfSep = false;
        return false;
      }
      if (tok.value === '[' || tok.value === '{' || tok.value === '(') {
        entry.lhsValidEnd = false;
        return false;
      }
      if (tok.value === ']' || tok.value === '}' || tok.value === ')') {
        if (entry.canHaveOfSep) entry.lhsValidEnd = true;
        return false;
      }
      entry.canHaveOfSep = false;
      entry.lhsValidEnd = false;
      return false;
    }

    entry.canHaveOfSep = false;
    entry.lhsValidEnd = false;
    return false;
  }

  function pushToken(tok: EcmaToken): void {
    const prev: EcmaToken | undefined = tokens[tokens.length - 1];
    const prev2: EcmaToken | undefined = tokens[tokens.length - 2];
    const prev3: EcmaToken | undefined = tokens[tokens.length - 3];
    tok.atStmtStart = atStatementStart;
    tok.hadNewlineBefore = hadNewline;
    hadNewline = false;

    const afterDot = prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.');
    const afterExportDefault =
      prev?.type === 'ident' &&
      prev.value === 'default' &&
      prev2?.type === 'ident' &&
      prev2.value === 'export';
    const afterExportDefaultAsync =
      prev?.type === 'ident' &&
      prev.value === 'async' &&
      prev2?.type === 'ident' &&
      prev2.value === 'default' &&
      prev3?.type === 'ident' &&
      prev3.value === 'export';

    if (tok.type === 'ident' && !afterDot) {
      if (tok.value === 'async') {
        asyncStartedAtStmt = atStatementStart || afterExportDefault;
      } else if (tok.value === 'function') {
        const afterAsync = prev?.type === 'ident' && prev.value === 'async' && !tok.hadNewlineBefore;
        const isDecl = afterAsync
          ? asyncStartedAtStmt || afterExportDefaultAsync
          : atStatementStart || afterExportDefault;
        pendingBodyStack.push({
          parenDepth: parenStack.length,
          kind: isDecl ? 'block' : 'expr_body',
        });
      } else if (tok.value === 'class') {
        pendingBodyStack.push({
          parenDepth: parenStack.length,
          kind: atStatementStart || afterExportDefault ? 'class_decl' : 'class_expr',
        });
      }
    }

    tokens.push(tok);

    if (tok.type === 'ident') {
      const isForOfSep = updateForHeaderState(tok, afterDot);
      if (afterDot) {
        slashIsRegex = false;
        atStatementStart = false;
      } else {
        slashIsRegex = EXPR_EXPECTED_KEYWORDS.has(tok.value as string) || isForOfSep;
        if (tok.value === 'else' || tok.value === 'do' || tok.value === 'export') {
          atStatementStart = true;
        } else if (tok.value === 'async' && (prev?.type === 'ident' && (prev.value === 'export' || prev.value === 'default'))) {
          atStatementStart = asyncStartedAtStmt;
        } else {
          atStatementStart = false;
        }
      }
    } else if (tok.type === 'punct') {
      if (tok.value === ')') {
        if (scopeTernaryStack.length > 1) scopeTernaryStack.pop();
        const parenKind: ParenEntry = parenStack.pop() ?? false;
        const isCondHeader = parenKind === 'cond' || typeof parenKind === 'object';
        updateForHeaderState(tok, afterDot);
        slashIsRegex = isCondHeader;
        atStatementStart = isCondHeader;
      } else if (tok.value === ';') {
        clearStalePendingBody();
        updateForHeaderState(tok, afterDot);
        slashIsRegex = true;
        atStatementStart = true;
      } else if (tok.value === '[') {
        updateForHeaderState(tok, afterDot);
        bracketDepth++;
        slashIsRegex = true;
        atStatementStart = false;
      } else if (tok.value === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
        updateForHeaderState(tok, afterDot);
        slashIsRegex = false;
        atStatementStart = false;
      } else if (tok.value === '{') {
        scopeTernaryStack.push(0);
        updateForHeaderState(tok, afterDot);
        let kind: string;
        const pendingTop: PendingBodyEntry | undefined = pendingBodyStack[pendingBodyStack.length - 1];
        if (
          pendingBodyStack.length > 0 &&
          pendingTop !== undefined &&
          pendingTop.parenDepth === parenStack.length
        ) {
          kind = (pendingBodyStack.pop() as PendingBodyEntry).kind;
        } else if (prev?.type === 'punct' && (prev.value === '=>' || prev.value === ')')) {
          kind = 'block';
        } else if (
          !afterDot &&
          prev?.type === 'ident' &&
          (prev.value === 'try' ||
            prev.value === 'finally' ||
            prev.value === 'catch' ||
            prev.value === 'do' ||
            prev.value === 'else' ||
            prev.value === 'static')
        ) {
          kind = 'block';
        } else if (
          !afterDot &&
          prev?.type === 'ident' &&
          (prev.value === 'import' ||
            prev.value === 'export' ||
            (prev.value === 'type' && prev2?.type === 'ident' && prev2.value === 'export'))
        ) {
          kind = 'import_export';
        } else if (!atStatementStart) {
          kind = 'object';
        } else {
          kind = 'block';
        }
        braceStack.push(kind);
        slashIsRegex = true;
        atStatementStart = kind !== 'object' && kind !== 'import_export';
      } else if (tok.value === '}') {
        clearStalePendingBody();
        if (scopeTernaryStack.length > 1) scopeTernaryStack.pop();
        const closedKind = braceStack.pop() ?? 'block';
        updateForHeaderState(tok, afterDot);
        if (
          closedKind === 'object' ||
          closedKind === 'expr_body' ||
          closedKind === 'class_expr'
        ) {
          slashIsRegex = false;
          atStatementStart = false;
        } else {
          slashIsRegex = true;
          atStatementStart = true;
        }
      } else if (tok.value === '?') {
        updateForHeaderState(tok, afterDot);
        const ternaryIndex = scopeTernaryStack.length - 1;
        scopeTernaryStack[ternaryIndex] = (scopeTernaryStack[ternaryIndex] ?? 0) + 1;
        slashIsRegex = true;
        atStatementStart = false;
      } else if (tok.value === ':') {
        clearStalePendingBody();
        updateForHeaderState(tok, afterDot);
        const topBrace: string | undefined = braceStack[braceStack.length - 1];
        const ternaryIndex = scopeTernaryStack.length - 1;
        const ternaryTop: number = scopeTernaryStack[ternaryIndex] ?? 0;
        if (topBrace === 'object') {
          slashIsRegex = true;
          atStatementStart = false;
        } else if (ternaryTop > 0) {
          scopeTernaryStack[ternaryIndex] = ternaryTop - 1;
          slashIsRegex = true;
          atStatementStart = false;
        } else {
          slashIsRegex = true;
          atStatementStart = true;
        }
      } else if (tok.value === ',') {
        clearStalePendingBody();
        updateForHeaderState(tok, afterDot);
        slashIsRegex = true;
        atStatementStart = false;
      } else if (tok.value === '++' || tok.value === '--') {
        updateForHeaderState(tok, afterDot);
        slashIsRegex = false;
        atStatementStart = false;
      } else {
        updateForHeaderState(tok, afterDot);
        slashIsRegex = EXPR_EXPECTED_PUNCT.has(tok.value as string);
        atStatementStart = false;
      }
    } else if (tok.type === 'template_head') {
      updateForHeaderState(tok, afterDot);
      scopeTernaryStack.push(0);
      slashIsRegex = true;
      atStatementStart = false;
    } else if (tok.type === 'template_middle') {
      updateForHeaderState(tok, afterDot);
      scopeTernaryStack[scopeTernaryStack.length - 1] = 0;
      slashIsRegex = true;
      atStatementStart = false;
    } else if (tok.type === 'template_tail') {
      if (scopeTernaryStack.length > 1) scopeTernaryStack.pop();
      updateForHeaderState(tok, afterDot);
      slashIsRegex = false;
      atStatementStart = false;
    } else {
      updateForHeaderState(tok, afterDot);
      slashIsRegex = false;
      atStatementStart = false;
    }
  }

  function readIdentifierName(startIdx: number): { name: string; next: number } {
    let name = '';
    let j = startIdx;
    while (j < sourceText.length) {
      if (sourceText[j] === '\\' && sourceText[j + 1] === 'u') {
        const esc = readEscapeSequence(sourceText, j + 1, label);
        name += esc.value;
        j = esc.next;
      } else if (isIdentPartChar(sourceText[j])) {
        name += sourceText[j] as string;
        j++;
      } else {
        break;
      }
    }
    return { name, next: j };
  }

  while (i < sourceText.length) {
    const ch: string = sourceText[i] as string;

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\u00a0' || /\s/.test(ch)) {
      if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
        hadNewline = true;
      }
      i++;
      continue;
    }

    // Comments
    if (ch === '/' && sourceText[i + 1] === '/') {
      i += 2;
      while (i < sourceText.length && sourceText[i] !== '\n' && sourceText[i] !== '\r' && sourceText[i] !== '\u2028' && sourceText[i] !== '\u2029') {
        i++;
      }
      if (i < sourceText.length) hadNewline = true;
      continue;
    }
    if (ch === '/' && sourceText[i + 1] === '*') {
      const end = sourceText.indexOf('*/', i + 2);
      if (end === -1) {
        throw new Error(`Unterminated block comment in ${label}`);
      }
      if (/[\r\n\u2028\u2029]/.test(sourceText.slice(i + 2, end))) {
        hadNewline = true;
      }
      i = end + 2;
      continue;
    }

    // Template literal start
    if (ch === '`') {
      const chunk = readTemplateChunk(sourceText, i + 1, label);
      i = chunk.next;
      if (chunk.kind === 'end') {
        pushToken({ type: 'template_nosub', value: chunk.value });
      } else {
        templateStack.push({ braceDepth: 1 });
        pushToken({ type: 'template_head', value: chunk.value });
      }
      continue;
    }

    // Handle brace tracking inside active template ${...}
    if (templateStack.length > 0) {
      if (ch === '{') {
        const topBrace: { braceDepth: number } | undefined = templateStack[templateStack.length - 1];
        if (topBrace) topBrace.braceDepth++;
      } else if (ch === '}') {
        const top: { braceDepth: number } | undefined = templateStack[templateStack.length - 1];
        if (!top) continue;
        top.braceDepth--;
        if (top.braceDepth === 0) {
          templateStack.pop();
          const chunk = readTemplateChunk(sourceText, i + 1, label);
          i = chunk.next;
          if (chunk.kind === 'end') {
            pushToken({ type: 'template_tail', value: chunk.value });
          } else {
            templateStack.push({ braceDepth: 1 });
            pushToken({ type: 'template_middle', value: chunk.value });
          }
          continue;
        }
      }
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const str = readStringLiteral(sourceText, i, ch, label);
      i = str.next;
      pushToken({ type: 'string', value: str.value });
      continue;
    }

    // Regex literal vs '/'
    if (ch === '/' && slashStartsRegex()) {
      i = readRegexLiteral(sourceText, i, label);
      pushToken({ type: 'regex' });
      continue;
    }

    // Numbers
    if (isDigit(ch) || (ch === '.' && isDigit(sourceText[i + 1]))) {
      let j = i;
      if (ch === '0' && (sourceText[j + 1] === 'x' || sourceText[j + 1] === 'X')) {
        j += 2;
        while (j < sourceText.length && (isHexDigit(sourceText[j]) || sourceText[j] === '_')) j++;
      } else if (ch === '0' && (sourceText[j + 1] === 'b' || sourceText[j + 1] === 'B')) {
        j += 2;
        while (j < sourceText.length && (sourceText[j] === '0' || sourceText[j] === '1' || sourceText[j] === '_')) j++;
      } else if (ch === '0' && (sourceText[j + 1] === 'o' || sourceText[j + 1] === 'O')) {
        j += 2;
        while (j < sourceText.length && (((sourceText[j] as string) >= '0' && (sourceText[j] as string) <= '7') || sourceText[j] === '_')) j++;
      } else {
        while (j < sourceText.length && (isDigit(sourceText[j]) || sourceText[j] === '_')) j++;
        if (sourceText[j] === '.') {
          j++;
          while (j < sourceText.length && (isDigit(sourceText[j]) || sourceText[j] === '_')) j++;
        }
        if (sourceText[j] === 'e' || sourceText[j] === 'E') {
          j++;
          if (sourceText[j] === '+' || sourceText[j] === '-') j++;
          while (j < sourceText.length && (isDigit(sourceText[j]) || sourceText[j] === '_')) j++;
        }
      }
      if (sourceText[j] === 'n') j++;
      i = j;
      pushToken({ type: 'number' });
      continue;
    }

    // Private identifiers (#if, #eval, etc. — never keyword or condition header)
    if (ch === '#') {
      const nextCh = sourceText[i + 1];
      if (!isIdentStartChar(nextCh) && !(nextCh === '\\' && sourceText[i + 2] === 'u')) {
        throw new Error(`Invalid private identifier in ${label}`);
      }
      const { name, next } = readIdentifierName(i + 1);
      i = next;
      pushToken({ type: 'private_ident', value: `#${name}` });
      continue;
    }

    // Identifiers & keywords (including unicode \uXXXX escapes)
    if (isIdentStartChar(ch) || (ch === '\\' && sourceText[i + 1] === 'u')) {
      const { name, next } = readIdentifierName(i);
      i = next;
      pushToken({ type: 'ident', value: name });
      continue;
    }

    // Optional chaining ?. (when not followed by decimal digit)
    if (ch === '?' && sourceText[i + 1] === '.' && !isDigit(sourceText[i + 2])) {
      i += 2;
      pushToken({ type: 'punct', value: '?.' });
      continue;
    }

    // Multi-char operators
    let matchedOp: string | null = null;
    for (const op of MULTI_CHAR_OPS) {
      if (sourceText.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      i += matchedOp.length;
      pushToken({ type: 'punct', value: matchedOp });
      continue;
    }

    // Track paren headers so `if (cond) /regex/` works cleanly without matching `.if` / `#if`
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      const prev2 = tokens[tokens.length - 2];
      const prevAfterDot = prev2?.type === 'punct' && (prev2.value === '.' || prev2.value === '?.');
      let parenEntry: ParenEntry = false;
      if (!prevAfterDot && prev?.type === 'ident' && prev.atStmtStart) {
        if (prev.value === 'for') {
          parenEntry = {
            kind: 'for',
            depth: parenStack.length + 1,
            braceBase: braceStack.length,
            bracketBase: bracketDepth,
            canHaveOfSep: true,
            lhsValidEnd: false,
          };
        } else if (CONDITION_HEADERS.has(prev.value as string)) {
          parenEntry = 'cond';
        }
      } else if (
        prev?.type === 'ident' &&
        prev.value === 'await' &&
        prev2?.type === 'ident' &&
        prev2.value === 'for' &&
        prev2.atStmtStart
      ) {
        parenEntry = {
          kind: 'for',
          depth: parenStack.length + 1,
          braceBase: braceStack.length,
          bracketBase: bracketDepth,
          canHaveOfSep: true,
          lhsValidEnd: false,
        };
      }
      parenStack.push(parenEntry);
      scopeTernaryStack.push(0);
    }

    i++;
    pushToken({ type: 'punct', value: ch });
  }

  if (templateStack.length > 0) {
    throw new Error(`Unterminated template literal in ${label}`);
  }
  return tokens;
}

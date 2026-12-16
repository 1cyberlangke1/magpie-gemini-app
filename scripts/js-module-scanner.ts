import { tokenizeEcmaModule, type EcmaToken } from './js-module-tokenizer.ts';

export { tokenizeEcmaModule, type EcmaToken, type EcmaTokenType } from './js-module-tokenizer.ts';

const FORBIDDEN_IDENTIFIERS = new Set([
  'eval',
  'Function',
  'getBuiltinModule',
  'createRequire',
]);

const FORBIDDEN_STRING_VALUES = new Set([
  'child_process',
  'node:child_process',
  'vm',
  'node:vm',
  'worker_threads',
  'node:worker_threads',
  'module',
  'node:module',
  'eval',
  'Function',
  'getBuiltinModule',
  'createRequire',
]);

export interface EcmaModuleScanResult {
  staticSpecifiers: string[];
  dynamicSpecifiers: string[];
  hasNonLiteralDynamicImport?: boolean | undefined;
}

export function scanEcmaModule(sourceText: string, label: string = '<module>'): EcmaModuleScanResult {
  const tokens: EcmaToken[] = tokenizeEcmaModule(sourceText, label);
  const staticSpecifiers: string[] = [];
  const dynamicSpecifiers: string[] = [];

  // Pass 1: unconditional security primitive check across every token (never skipped by statement advances)
  for (const tok of tokens) {
    const value = tok.value;
    if (tok.type === 'ident' && typeof value === 'string' && FORBIDDEN_IDENTIFIERS.has(value)) {
      throw new Error(`Forbidden dynamic/process primitive (${value}) in Pi package file: ${label}`);
    }
    if ((tok.type === 'string' || tok.type === 'template_nosub') && typeof value === 'string' && FORBIDDEN_STRING_VALUES.has(value)) {
      throw new Error(`Forbidden dynamic/process primitive (${value}) in Pi package file: ${label}`);
    }
  }

  // Pass 2: extract static & dynamic module specifiers with fail-closed dynamic import check
  for (let i = 0; i < tokens.length; i++) {
    const tok: EcmaToken = tokens[i] as EcmaToken;
    const prev: EcmaToken | undefined = tokens[i - 1];
    const isPropertyAccess = prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.');
    if (isPropertyAccess) continue;

    // Import declarations and dynamic import(...)
    if (tok.type === 'ident' && tok.value === 'import') {
      const next = tokens[i + 1];
      if (next?.type === 'punct' && (next.value === '.' || next.value === ':')) {
        // import.meta or `{ import: value }`
        continue;
      }
      if (next?.type === 'punct' && next.value === '(') {
        // Dynamic import(...): fail closed unless exact single string literal argument
        const argTok = tokens[i + 2];
        const closeTok = tokens[i + 3];
        const argValue = argTok?.type === 'string' ? argTok.value : undefined;
        if (typeof argValue !== 'string' || closeTok?.type !== 'punct' || closeTok.value !== ')') {
          throw new Error(`Non-literal dynamic import is forbidden in Pi package file: ${label}`);
        }
        dynamicSpecifiers.push(argValue);
        i += 3;
        continue;
      }
      if (next?.type === 'string') {
        staticSpecifiers.push(next.value as string);
        i += 1;
        continue;
      }
      if (
        next &&
        (next.type === 'ident' || (next.type === 'punct' && (next.value === '*' || next.value === '{')))
      ) {
        // Check static import clause -> `from "specifier"`
        let j = i + 1;
        let braceDepth = 0;
        let foundSpecifier: string | null = null;
        while (j < tokens.length) {
          const cur: EcmaToken = tokens[j] as EcmaToken;
          if (cur.type === 'punct') {
            if (cur.value === '{') braceDepth++;
            else if (cur.value === '}') {
              braceDepth--;
              if (braceDepth < 0) break;
            } else if (cur.value === ';' && braceDepth === 0) {
              break;
            }
          } else if (braceDepth === 0 && cur.type === 'ident' && cur.value === 'from') {
            const after = tokens[j + 1];
            if (after?.type === 'string') {
              foundSpecifier = after.value as string;
              i = j + 1;
              break;
            }
            if (after?.type === 'ident' && after.value === 'from') {
              // Handle edge case: `import from from "./x.js"`
              j++;
              continue;
            }
            throw new Error(`Invalid import specifier in Pi package file: ${label}`);
          }
          j++;
        }
        if (foundSpecifier === null) {
          throw new Error(`Malformed static import in Pi package file: ${label}`);
        }
        staticSpecifiers.push(foundSpecifier);
        continue;
      }
    }

    // Export re-exports: `export * [as ns] from '...'` and `export { ... } from '...'`
    if (tok.type === 'ident' && tok.value === 'export') {
      let j = i + 1;
      if (tokens[j]?.type === 'punct' && (tokens[j] as EcmaToken).value === ':') {
        continue;
      }
      if (tokens[j]?.type === 'punct' && (tokens[j] as EcmaToken).value === '*') {
        j++;
        if (tokens[j]?.type === 'ident' && (tokens[j] as EcmaToken).value === 'as') {
          j += 2;
        }
        if (tokens[j]?.type === 'ident' && (tokens[j] as EcmaToken).value === 'from') {
          const specTok = tokens[j + 1];
          const specValue = specTok?.type === 'string' ? specTok.value : undefined;
          if (typeof specValue !== 'string') {
            throw new Error(`Invalid export specifier in Pi package file: ${label}`);
          }
          staticSpecifiers.push(specValue);
          i = j + 1;
          continue;
        }
        throw new Error(`Malformed export * declaration in Pi package file: ${label}`);
      }
      if (tokens[j]?.type === 'ident' && (tokens[j] as EcmaToken).value === 'type') {
        j++;
      }
      if (tokens[j]?.type === 'punct' && (tokens[j] as EcmaToken).value === '{') {
        let braceDepth = 1;
        j++;
        while (j < tokens.length && braceDepth > 0) {
          if ((tokens[j] as EcmaToken).type === 'punct') {
            if ((tokens[j] as EcmaToken).value === '{') braceDepth++;
            else if ((tokens[j] as EcmaToken).value === '}') braceDepth--;
          }
          j++;
        }
        if (tokens[j]?.type === 'ident' && (tokens[j] as EcmaToken).value === 'from') {
          const specTok = tokens[j + 1];
          const specValue = specTok?.type === 'string' ? specTok.value : undefined;
          if (typeof specValue !== 'string') {
            throw new Error(`Invalid export specifier in Pi package file: ${label}`);
          }
          staticSpecifiers.push(specValue);
          i = j + 1;
          continue;
        }
      }
    }
  }

  return { staticSpecifiers, dynamicSpecifiers };
}

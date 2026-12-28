import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PricedLlmEvent } from "../../core/ledger.js";
import {
  type CodeCallsite,
  type CodeLanguage,
  type CostClaim,
  type EconomicEvidenceKind,
  type Finding,
  type FindingCategory,
  type UxSafetyLevel,
  known,
  unavailable,
} from "../../core/types.js";
import type { CorrelatedGroup, DetectorContext } from "../../detectors/correlate.js";
import type { TrimToRule } from "../types.js";

// Per-audit source cache so 80+ built-in rules read each source file at most once (<10ms total).
const fileCache = new WeakMap<DetectorContext, Map<string, string | null>>();

export function readProjectSource(ctx: DetectorContext, relFile: string): string | null {
  let cache = fileCache.get(ctx);
  if (!cache) {
    cache = new Map();
    fileCache.set(ctx, cache);
  }
  if (cache.has(relFile)) return cache.get(relFile) ?? null;
  let content: string | null = null;
  try {
    content = readFileSync(resolve(ctx.scan.projectPath, relFile), "utf8");
  } catch {
    content = null;
  }
  cache.set(relFile, content);
  return content;
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "yield",
  "await",
]);

function canStartJsRegex(prevToken: string): boolean {
  if (!prevToken) return true;
  if (REGEX_PREV_KEYWORDS.has(prevToken)) return true;
  return /^[([{,;:!?=+\-*%^~<>|&]$/.test(prevToken);
}

function lastSignificantToken(source: string, index: number): string {
  let j = index - 1;
  while (j >= 0 && /\s/.test(source[j]!)) j -= 1;
  if (j < 0) return "";
  const ch = source[j]!;
  if (/[a-zA-Z0-9_$]/.test(ch)) {
    let start = j;
    while (start > 0 && /[a-zA-Z0-9_$]/.test(source[start - 1]!)) start -= 1;
    return source.slice(start, j + 1);
  }
  return ch;
}

function stripPythonComments(source: string): string {
  const out: string[] = [];
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"') {
      const triple = source[i + 1] === ch && source[i + 2] === ch;
      const start = i;
      i += triple ? 3 : 1;
      while (i < n) {
        const cur = source[i]!;
        if (cur === "\\") {
          i += Math.min(2, n - i);
          continue;
        }
        if (triple) {
          if (cur === ch && source[i + 1] === ch && source[i + 2] === ch) {
            i += 3;
            break;
          }
          i += 1;
        } else {
          i += 1;
          if (cur === ch || cur === "\n") break;
        }
      }
      out.push(source.slice(start, i));
      continue;
    }

    if (ch === "#") {
      let j = i;
      while (j < n && source[j] !== "\n") j += 1;
      out.push(" ".repeat(j - i));
      i = j;
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function stripJsTsComments(source: string): string {
  const out: string[] = [];
  const n = source.length;
  const templateBraceStack: number[] = [];
  let inTemplateText = false;
  let i = 0;

  while (i < n) {
    if (inTemplateText) {
      const ch = source[i]!;
      if (ch === "\\") {
        out.push(source.slice(i, Math.min(n, i + 2)));
        i += Math.min(2, n - i);
        continue;
      }
      if (ch === "`") {
        out.push(ch);
        i += 1;
        inTemplateText = false;
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        out.push("${");
        i += 2;
        templateBraceStack.push(0);
        inTemplateText = false;
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    const ch = source[i]!;

    // Track braces inside template literal `${...}` expressions
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1]! += 1;
        out.push(ch);
        i += 1;
        continue;
      }
      if (ch === "}") {
        const depth = templateBraceStack[templateBraceStack.length - 1]!;
        if (depth === 0) {
          templateBraceStack.pop();
          out.push(ch);
          i += 1;
          inTemplateText = true;
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = depth - 1;
        out.push(ch);
        i += 1;
        continue;
      }
    }

    // String literals: single, double, template
    if (ch === "'" || ch === '"') {
      const start = i;
      i += 1;
      while (i < n) {
        const cur = source[i]!;
        if (cur === "\\") {
          i += Math.min(2, n - i);
          continue;
        }
        i += 1;
        if (cur === ch || cur === "\n") break;
      }
      out.push(source.slice(start, i));
      continue;
    }

    if (ch === "`") {
      out.push(ch);
      i += 1;
      inTemplateText = true;
      continue;
    }

    // Line comment `//...`
    if (ch === "/" && source[i + 1] === "/") {
      let j = i;
      while (j < n && source[j] !== "\n") j += 1;
      out.push(" ".repeat(j - i));
      i = j;
      continue;
    }

    // Block comment `/*...*/` (preserve newlines for accurate line numbers)
    if (ch === "/" && source[i + 1] === "*") {
      let j = i + 2;
      while (j < n && !(source[j] === "*" && source[j + 1] === "/")) j += 1;
      j = Math.min(n, j + 2);
      out.push(source.slice(i, j).replace(/[^\n]/g, " "));
      i = j;
      continue;
    }

    // Regex literal `/.../` (avoid stripping `//` or `/*` inside regexes)
    if (ch === "/" && canStartJsRegex(lastSignificantToken(source, i))) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && source[j] !== "\n") {
        const cur = source[j]!;
        if (cur === "\\") {
          j += 2;
          continue;
        }
        if (cur === "[") inClass = true;
        else if (cur === "]") inClass = false;
        else if (cur === "/" && !inClass) {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        out.push(source.slice(i, j));
        i = j;
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

/**
 * Strips comments in a language-aware, string-aware pass while preserving exact line numbers.
 * Never corrupts `#`, `//`, or `/*` inside string or template literals.
 */
export function stripCodeComments(source: string, language?: CodeLanguage): string {
  if (language === "py") return stripPythonComments(source);
  return stripJsTsComments(source);
}

/** Finds the 1-indexed line number of the first regex match in `source` (returns -1 if none). */
export function findMatchLine(source: string, pattern: RegExp): number {
  const m = pattern.exec(source);
  if (!m || m.index === undefined) return -1;
  let line = 1;
  for (let i = 0; i < m.index; i++) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** Returns a local slice of source lines centered around a 1-indexed line number. */
export function getLineWindow(source: string, line: number, before = 12, after = 24): string {
  const lines = source.split(/\r?\n/);
  const start = Math.max(0, line - 1 - before);
  const end = Math.min(lines.length, line - 1 + after);
  return lines.slice(start, end).join("\n");
}

/** Advances index past a string literal starting at `index` (returns new index after closing quote). */
function skipStringLiteral(source: string, index: number, language?: CodeLanguage): number {
  const n = source.length;
  const ch = source[index]!;
  if (language === "py") {
    const triple = source[index + 1] === ch && source[index + 2] === ch;
    let i = index + (triple ? 3 : 1);
    while (i < n) {
      const cur = source[i]!;
      if (cur === "\\") {
        i += Math.min(2, n - i);
        continue;
      }
      if (triple) {
        if (cur === ch && source[i + 1] === ch && source[i + 2] === ch) return i + 3;
        i += 1;
      } else {
        i += 1;
        if (cur === ch || cur === "\n") return i;
      }
    }
    return n;
  }

  if (ch === "`") {
    let i = index + 1;
    let exprBraceDepth = 0;
    let inExpr = false;
    while (i < n) {
      const cur = source[i]!;
      if (!inExpr) {
        if (cur === "\\") {
          i += Math.min(2, n - i);
          continue;
        }
        if (cur === "`") return i + 1;
        if (cur === "$" && source[i + 1] === "{") {
          inExpr = true;
          exprBraceDepth = 1;
          i += 2;
          continue;
        }
        i += 1;
      } else {
        if (cur === "'" || cur === '"' || cur === "`") {
          i = skipStringLiteral(source, i, language);
          continue;
        }
        if (cur === "{") exprBraceDepth += 1;
        else if (cur === "}") {
          exprBraceDepth -= 1;
          if (exprBraceDepth === 0) inExpr = false;
        }
        i += 1;
      }
    }
    return n;
  }

  let i = index + 1;
  while (i < n) {
    const cur = source[i]!;
    if (cur === "\\") {
      i += Math.min(2, n - i);
      continue;
    }
    i += 1;
    if (cur === ch || cur === "\n") return i;
  }
  return n;
}

/**
 * Finds the index of the matching closing delimiter for `openChar` at `openIndex`
 * while skipping string literals cleanly. Returns -1 if unbalanced.
 */
export function findMatchingDelimiterIndex(
  source: string,
  openIndex: number,
  openChar: "(" | "[" | "{",
  closeChar: ")" | "]" | "}",
  language?: CodeLanguage,
): number {
  if (source[openIndex] !== openChar) return -1;
  const n = source.length;
  let depth = 0;
  let i = openIndex;

  while (i < n) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || (ch === "`" && language !== "py")) {
      i = skipStringLiteral(source, i, language);
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/** Extracts a balanced delimited slice including outer delimiters, or `null` if unbalanced. */
export function extractBalancedDelimited(
  source: string,
  openIndex: number,
  openChar: "(" | "[" | "{",
  closeChar: ")" | "]" | "}",
  language?: CodeLanguage,
): string | null {
  const closeIdx = findMatchingDelimiterIndex(source, openIndex, openChar, closeChar, language);
  if (closeIdx < 0) return null;
  return source.slice(openIndex, closeIdx + 1);
}

/**
 * Extracts strictly the balanced `(...)` call argument slice for the LLM call at 1-indexed `callLine`.
 * Prevents neighboring functions or adjacent requests in the same file from bleeding into validation.
 */
export function extractCallArgsSlice(
  commentStrippedSource: string,
  callLine: number,
  language?: CodeLanguage,
  operation?: string,
): string | null {
  if (callLine < 1) return null;

  // Compute exact character offset of `callLine` (CRLF- and LF-safe)
  let lineStartOffset = 0;
  let curLine = 1;
  while (curLine < callLine) {
    const nl = commentStrippedSource.indexOf("\n", lineStartOffset);
    if (nl < 0) return null;
    lineStartOffset = nl + 1;
    curLine += 1;
  }

  // Search up to 3 lines starting from callLine in case of multiline member chains like `client\n.messages\n.create(`
  let searchEndOffset = lineStartOffset;
  for (let count = 0; count < 3; count++) {
    const nl = commentStrippedSource.indexOf("\n", searchEndOffset);
    if (nl < 0) {
      searchEndOffset = commentStrippedSource.length;
      break;
    }
    searchEndOffset = nl + 1;
  }
  const headChunk = commentStrippedSource.slice(lineStartOffset, searchEndOffset);

  let openOffsetInHead = -1;
  if (operation) {
    const leaf = operation.split(".").pop()?.trim();
    if (leaf && /^[a-zA-Z_$][\w$]*$/.test(leaf)) {
      const opRe = new RegExp(`\\b${leaf}\\s*(?:<[^>()\\n]{0,80}>\\s*)?\\(`);
      const m = opRe.exec(headChunk);
      if (m && m.index !== undefined) {
        openOffsetInHead = m.index + m[0].length - 1;
      }
    }
  }

  if (openOffsetInHead < 0) {
    // Fallback: first `(` on callLine (outside string literals)
    let i = 0;
    while (i < headChunk.length) {
      const ch = headChunk[i]!;
      if (ch === "'" || ch === '"' || (ch === "`" && language !== "py")) {
        i = skipStringLiteral(headChunk, i, language);
        continue;
      }
      if (ch === "(") {
        openOffsetInHead = i;
        break;
      }
      i += 1;
    }
  }

  if (openOffsetInHead < 0) return null;
  return extractBalancedDelimited(commentStrippedSource, lineStartOffset + openOffsetInHead, "(", ")", language);
}

/**
 * Resolves a local variable's `[...]` or `{...}` initializer declared earlier inside the SAME
 * enclosing function scope above `callLine` (stops at function/class boundaries so adjacent
 * functions never bleed into each other).
 */
export function resolveLocalInitializerInFunction(
  commentStrippedSource: string,
  callLine: number,
  varName: string,
  language?: CodeLanguage,
): string | null {
  if (!/^[a-zA-Z_$][\w$]*$/.test(varName) || callLine < 2) return null;
  const lines = commentStrippedSource.split(/\r?\n/);
  const callIdx = Math.min(lines.length - 1, callLine - 1);
  const callIndent = (lines[callIdx] ?? "").match(/^(\s*)/)?.[1]?.length ?? 0;

  // Walk backwards to find enclosing function start line (stopping at function/def/class boundaries)
  let scopeStartIdx = Math.max(0, callIdx - 80);
  for (let i = callIdx - 1; i >= scopeStartIdx; i--) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (language === "py") {
      const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
      if (indent < callIndent && /^(?:async\s+)?def\s+|^class\s+/.test(trimmed)) {
        scopeStartIdx = i;
        break;
      }
    } else if (/^(?:export\s+)?(?:async\s+)?function\b|^(?:export\s+)?const\s+[a-zA-Z_$][\w$]*\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>/.test(trimmed)) {
      scopeStartIdx = i;
      break;
    }
  }

  // Compute exact char offsets for [scopeStartIdx, callIdx) (CRLF-safe)
  const lineOffsets: number[] = [0];
  for (let p = 0; p < commentStrippedSource.length; p++) {
    if (commentStrippedSource.charCodeAt(p) === 10) lineOffsets.push(p + 1);
  }
  const startOff = lineOffsets[scopeStartIdx] ?? 0;
  const endOff = lineOffsets[callIdx] ?? commentStrippedSource.length;
  const scopeChunk = commentStrippedSource.slice(startOff, endOff);

  const declRe =
    language === "py"
      ? new RegExp(`(?:^|\\n)[ \\t]*${varName}\\s*(?::[^=\\n]+)?=\\s*([\\[{])`, "g")
      : new RegExp(`(?:^|\\n)[ \\t]*(?:(?:const|let|var)\\s+)?${varName}\\s*(?::[^=\\n]+)?=\\s*([\\[{])`, "g");

  // Use the last declaration before callLine within the enclosing function
  let lastOpenInScope = -1;
  let openChar: "[" | "{" = "[";
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(scopeChunk)) !== null) {
    lastOpenInScope = m.index + m[0].length - 1;
    openChar = m[1] === "{" ? "{" : "[";
  }
  if (lastOpenInScope < 0) return null;
  const closeChar = openChar === "{" ? "}" : "]";
  return extractBalancedDelimited(commentStrippedSource, startOff + lastOpenInScope, openChar, closeChar, language);
}

/** Splits the interior of a `[...]` or `{...}` literal into top-level comma-separated elements. */
export function splitTopLevelElements(inner: string, language?: CodeLanguage): string[] {
  const items: string[] = [];
  const n = inner.length;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let start = 0;
  let i = 0;

  while (i < n) {
    const ch = inner[i]!;
    if (ch === "'" || ch === '"' || (ch === "`" && language !== "py")) {
      i = skipStringLiteral(inner, i, language);
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "," && paren === 0 && bracket === 0 && brace === 0) {
      const piece = inner.slice(start, i).trim();
      if (piece) items.push(piece);
      start = i + 1;
    }
    i += 1;
  }

  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

/** Parses duration strings like `'1h'`, `'3600s'`, `'60m'`, `'1d'`, `'1.5h'` into seconds. */
export function parseDurationSeconds(raw: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)\s*$/i.exec(
    raw,
  );
  if (!m) return null;
  const value = Number(m[1]!);
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = m[2]!.toLowerCase();
  if (unit === "ms") return value / 1000;
  if (unit.startsWith("s")) return value;
  if (unit.startsWith("m")) return value * 60;
  if (unit.startsWith("h")) return value * 3600;
  if (unit.startsWith("d")) return value * 86400;
  return null;
}

const JS_NON_VAR_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "await",
  "async",
  "of",
  "in",
  "for",
  "new",
  "return",
  "true",
  "false",
  "null",
  "undefined",
  "typeof",
  "void",
  "as",
  "from",
  "readFileSync",
  "readFile",
  "Buffer",
  "fs",
  "open",
  "base64",
  "b64encode",
  "String",
  "Number",
  "Object",
  "Array",
  "JSON",
  "Math",
  "Date",
  "Promise",
]);

function extractBindingNames(bindingRaw: string): string[] {
  const names: string[] = [];
  // Strip default values (`= ...`) and type annotations (`: Type`) carefully
  const cleaned = bindingRaw
    .replace(/:\s*[A-Za-z_$][\w$<>,|\s[\]]*/g, "")
    .replace(/=\s*[^,}\]]+/g, "");
  // Handle object destructuring aliases `{ orig: alias }` -> keep `alias`, drop `orig`
  const noOrigKeys = cleaned.replace(/\b[a-zA-Z_$][\w$]*\s*:\s*(?=[a-zA-Z_${[])/g, "");
  for (const m of noOrigKeys.matchAll(/\b([a-zA-Z_$][\w$]*)\b/g)) {
    const id = m[1]!;
    if (!JS_NON_VAR_KEYWORDS.has(id)) names.push(id);
  }
  return names;
}

function extractExprIdentifiers(expr: string, language?: CodeLanguage): string[] {
  // Replace non-template string literals with spaces so `'path'` doesn't look like identifier `path`
  let masked = "";
  const n = expr.length;
  let i = 0;
  while (i < n) {
    const ch = expr[i]!;
    if (ch === "'" || ch === '"') {
      const end = skipStringLiteral(expr, i, language);
      masked += " ";
      i = end;
      continue;
    }
    if (ch === "`" && language !== "py") {
      // Preserve `${...}` expressions inside template literals, strip static text
      i += 1;
      while (i < n) {
        const cur = expr[i]!;
        if (cur === "\\") {
          i += Math.min(2, n - i);
          continue;
        }
        if (cur === "`") {
          i += 1;
          break;
        }
        if (cur === "$" && expr[i + 1] === "{") {
          const closeIdx = findMatchingDelimiterIndex(expr, i + 1, "{", "}", language);
          if (closeIdx > i + 1) {
            masked += ` ${expr.slice(i + 2, closeIdx)} `;
            i = closeIdx + 1;
            continue;
          }
        }
        i += 1;
      }
      masked += " ";
      continue;
    }
    masked += ch;
    i += 1;
  }

  const ids: string[] = [];
  // Skip property accesses `.prop` (keep base object `doc` in `doc.path`)
  for (const m of masked.matchAll(/(?<!\.)\b([a-zA-Z_$][\w$]*)\b/g)) {
    const id = m[1]!;
    if (!JS_NON_VAR_KEYWORDS.has(id)) ids.push(id);
  }
  return ids;
}

function isPureStringLiteral(expr: string, language?: CodeLanguage): boolean {
  const trimmed = expr.trim();
  if (trimmed.length < 2) return false;
  const first = trimmed[0]!;
  if (first === "'" || first === '"') {
    const end = skipStringLiteral(trimmed, 0, language);
    return end === trimmed.length;
  }
  if (first === "`" && language !== "py") {
    const end = skipStringLiteral(trimmed, 0, language);
    return end === trimmed.length && !trimmed.includes("${");
  }
  return false;
}

export interface LoopScopeInfo {
  readonly foundLoopHeader: boolean;
  readonly loopBodySlice: string;
  readonly taintedVars: ReadonlySet<string>;
  readonly isLoopInvariantExpr: (expr: string) => boolean;
}

/**
 * Inspects the nearest enclosing loop around `callLine`, collects loop-bound variables and
 * loop-tainted local variables assigned inside the loop body, and exposes `isLoopInvariantExpr`.
 */
export function extractLoopScopeInfo(
  commentStrippedSource: string,
  callLine: number,
  language?: CodeLanguage,
): LoopScopeInfo {
  const lines = commentStrippedSource.split(/\r?\n/);
  const callIdx = Math.max(0, Math.min(lines.length - 1, callLine - 1));
  const callIndent = (lines[callIdx] ?? "").match(/^(\s*)/)?.[1]?.length ?? 0;

  let loopHeaderIdx = -1;
  let isWhileLoop = false;
  const loopVars = new Set<string>();

  for (let i = callIdx; i >= Math.max(0, callIdx - 45); i--) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (language === "py") {
      const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
      if (indent < callIndent) {
        const pyFor = /^(?:async\s+)?for\s+(.+?)\s+in\s+.+:\s*$/.exec(trimmed);
        if (pyFor) {
          loopHeaderIdx = i;
          for (const name of extractBindingNames(pyFor[1]!)) loopVars.add(name);
          break;
        }
        const pyWhile = /^while\s+(.+):\s*$/.exec(trimmed);
        if (pyWhile) {
          loopHeaderIdx = i;
          isWhileLoop = true;
          for (const name of extractExprIdentifiers(pyWhile[1]!, language)) loopVars.add(name);
          break;
        }
        if (/^(?:async\s+)?def\s+|^class\s+/.test(trimmed)) break;
      }
    } else {
      // Stop at enclosing function boundary
      if (i < callIdx && /^(?:export\s+)?(?:async\s+)?function\b/.test(trimmed)) break;

      const forOfIn = /\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+([^()]+?)\s+(?:of|in)\b/.exec(line);
      if (forOfIn) {
        loopHeaderIdx = i;
        for (const name of extractBindingNames(forOfIn[1]!)) loopVars.add(name);
        break;
      }

      const cFor = /\bfor\s*\(\s*(?:let|var)\s+([a-zA-Z_$][\w$]*)\s*=/.exec(line);
      if (cFor) {
        loopHeaderIdx = i;
        loopVars.add(cFor[1]!);
        break;
      }

      const jsWhile = /\bwhile\s*\(([^)]+)\)/.exec(line);
      if (jsWhile) {
        loopHeaderIdx = i;
        isWhileLoop = true;
        for (const name of extractExprIdentifiers(jsWhile[1]!, language)) loopVars.add(name);
        break;
      }

      const iterCb =
        /\.(?:map|forEach|flatMap)\s*\(\s*(?:async\s*)?(?:\(([^)]*)\)|([a-zA-Z_$][\w$]*))\s*=>/.exec(line) ??
        /\.(?:map|forEach|flatMap)\s*\(\s*(?:async\s*)?function\s*\(([^)]*)\)/.exec(line);
      if (iterCb) {
        loopHeaderIdx = i;
        const params = iterCb[1] ?? iterCb[2] ?? "";
        for (const name of extractBindingNames(params)) loopVars.add(name);
        break;
      }
    }
  }

  const startIdx = loopHeaderIdx >= 0 ? loopHeaderIdx : Math.max(0, callIdx - 18);
  const endIdx = Math.min(lines.length, callIdx + 20);
  const bodyLines = lines.slice(startIdx, endIdx);
  const loopBodySlice = bodyLines.join("\n");

  const tainted = new Set<string>(loopVars);
  const bodyBeforeCall = lines.slice(startIdx + (loopHeaderIdx >= 0 ? 1 : 0), Math.min(lines.length, callIdx + 12));

  // Propagate loop-tainted local assignments inside the loop body (2 passes for chains like path -> buf -> b64)
  for (let pass = 0; pass < 2; pass++) {
    for (const line of bodyBeforeCall) {
      if (language === "py") {
        const withOpen = /\bwith\s+open\s*\(([^)]+)\)\s+as\s+([a-zA-Z_][\w]*)/.exec(line);
        if (withOpen) {
          const ids = extractExprIdentifiers(withOpen[1]!, language);
          if (ids.some((id) => tainted.has(id))) tainted.add(withOpen[2]!);
          continue;
        }
        const assign = /^\s*([a-zA-Z_][\w,\s]*)\s*=\s*(.+)$/.exec(line);
        if (assign && !line.includes("==")) {
          const rhs = assign[2]!;
          const rhsIds = extractExprIdentifiers(rhs, language);
          // In while loops, any local assigned from a mutating/generator call (e.g. pop/next/get_next) is treated as loop-variant
          const whileDynamicCall =
            isWhileLoop &&
            /\.(?:pop|popleft)\s*\(|\bnext\s*\(|\bget_next|\breadline\s*\(/.test(rhs);
          if (whileDynamicCall || rhsIds.some((id) => tainted.has(id))) {
            for (const name of extractBindingNames(assign[1]!)) tainted.add(name);
          }
        }
      } else {
        // Track mutated/reassigned variables inside while loops (`x = ...`, `x++`, `x += ...`)
        if (isWhileLoop) {
          const inc = /\b([a-zA-Z_$][\w$]*)\s*(?:\+\+|--|[+\-*/]=)/.exec(line);
          if (inc) tainted.add(inc[1]!);
          const popShift = /\b([a-zA-Z_$][\w$]*)\s*\.\s*(?:shift|pop|next)\s*\(/.exec(line);
          if (popShift) tainted.add(popShift[1]!);
        }
        const decl = /\b(?:const|let|var)\s+([^=;\n]+?)\s*=\s*([^;\n]+)/.exec(line);
        if (decl) {
          const rhs = decl[2]!;
          const rhsIds = extractExprIdentifiers(rhs, language);
          const whileDynamicCall =
            isWhileLoop &&
            /\.(?:shift|pop|next)\s*\(|(?<!readFileSync|readFile|toString)\b(?:next\w*|dequeue|poll|fetchNext)\s*\(/i.test(rhs);
          if (whileDynamicCall || rhsIds.some((id) => tainted.has(id))) {
            for (const name of extractBindingNames(decl[1]!)) tainted.add(name);
          }
        }
      }
    }
  }

  const isLoopInvariantExpr = (expr: string): boolean => {
    const trimmed = expr.trim();
    if (!trimmed) return false;
    if (isPureStringLiteral(trimmed, language)) return true;
    // Without an identified loop header, do not assume a dynamic expression is invariant
    if (loopHeaderIdx < 0) return false;
    if (!isWhileLoop && loopVars.size === 0) return false;
    const ids = extractExprIdentifiers(trimmed, language);
    return !ids.some((id) => tainted.has(id));
  };

  return {
    foundLoopHeader: loopHeaderIdx >= 0,
    loopBodySlice,
    taintedVars: tainted,
    isLoopInvariantExpr,
  };
}

/** Cash-billed events (excludes $0 fixed-quota subscription calls). */
export function cashEventsOf(group: CorrelatedGroup): PricedLlmEvent[] {
  return group.pricedEvents.filter((e) => e.event.billingMode !== "subscription");
}

/** Marginal cash cost in micro-USD for a single priced event. */
export function eventCashMicroUsd(pe: PricedLlmEvent): number {
  return pe.priced.cashCostMicroUsd.kind === "known" ? pe.priced.cashCostMicroUsd.value : 0;
}

export function sumMicroUsd(events: readonly PricedLlmEvent[]): number {
  let total = 0;
  for (const e of events) total += eventCashMicroUsd(e);
  return total;
}

export function cacheHitRateOf(group: CorrelatedGroup | undefined): number {
  if (!group?.breakdown) return 0;
  const t = group.breakdown.tokens;
  const denom = t.uncachedInput + t.cacheRead + t.cacheWriteShort + t.cacheWriteLong;
  return denom > 0 ? t.cacheRead / denom : 0;
}

export function cacheWriteTokensOf(pe: PricedLlmEvent): number {
  return pe.event.cacheWriteShortTokens + pe.event.cacheWriteLongTokens;
}

/**
 * Resolves the correlated runtime group for a callsite (when matched via functionId, surface+model,
 * or unique-model fallback), preferring the highest-spend runtime-matched group.
 */
export function correlatedGroupForCallsite(
  ctx: DetectorContext,
  cs: Pick<CodeCallsite, "id">,
): CorrelatedGroup | undefined {
  let best: CorrelatedGroup | undefined;
  let bestSpend = -1;
  for (const g of ctx.groups) {
    if (g.callsite?.id !== cs.id) continue;
    const spend = g.pricedEvents.length > 0 ? sumMicroUsd(cashEventsOf(g)) : -1;
    if (!best || spend > bestSpend) {
      best = g;
      bestSpend = spend;
    }
  }
  return best;
}

export function featureKeyForCallsite(
  ctx: DetectorContext,
  cs: Pick<CodeCallsite, "id" | "functionId" | "surface" | "enclosingFunction" | "file">,
): string {
  const correlated = correlatedGroupForCallsite(ctx, cs);
  if (correlated) return correlated.featureKey;
  return cs.functionId ?? cs.surface ?? cs.enclosingFunction ?? cs.file;
}

export function spendForFeature(ctx: DetectorContext, featureKey: string): number | null {
  const g = ctx.groups.find((x) => x.featureKey === featureKey);
  if (!g) return null;
  const cash = cashEventsOf(g);
  if (cash.length === 0) return null;
  return sumMicroUsd(cash);
}

export function makePoolFinding(opts: {
  readonly rule: Pick<
    TrimToRule,
    "ruleId" | "rootKey" | "uxLevel" | "defaultEvidence" | "category" | "copy" | "falsePositiveGuards" | "qualityRisks" | "isLedgerHealth"
  >;
  readonly featureKey: string;
  readonly title: string;
  readonly severity?: Finding["severity"];
  readonly spendMicroUsd?: number | null;
  readonly exactSavingsMicroUsd?: readonly [number, number] | null;
  readonly evidenceOverride?: EconomicEvidenceKind;
  readonly codeRefs?: Finding["codeRefs"];
  readonly traceEvidenceRefs?: readonly string[];
  readonly costClaims?: readonly CostClaim[];
  readonly formula: string;
  readonly codeHint?: string;
  readonly benchHint?: string;
  readonly requiresBench?: boolean;
}): Finding {
  const spend = opts.spendMicroUsd;
  const hasSpend = typeof spend === "number" && spend > 0;
  const hasSav = Boolean(opts.exactSavingsMicroUsd && opts.exactSavingsMicroUsd[1] > 0);
  const evidence: EconomicEvidenceKind =
    opts.evidenceOverride ??
    (opts.rule.isLedgerHealth ? "L" : hasSav ? opts.rule.defaultEvidence : "A");

  return {
    id: `${opts.rule.ruleId.toLowerCase()}-${opts.rule.rootKey}-${opts.featureKey}`,
    ruleId: opts.rule.ruleId,
    rootKey: opts.rule.rootKey,
    uxLevel: opts.rule.uxLevel as UxSafetyLevel,
    economicEvidence: evidence,
    ...(opts.rule.isLedgerHealth ? { isLedgerHealth: true } : {}),
    category: opts.rule.category as FindingCategory,
    severity:
      opts.severity ??
      (hasSpend && spend >= 10_000_000 ? "high" : hasSpend && spend >= 1_000_000 ? "medium" : "low"),
    featureKey: opts.featureKey,
    title: opts.title,
    currentSpendMicroUsd: hasSpend ? known(spend) : unavailable("static_only"),
    addressableSpendMicroUsd: hasSpend ? known(spend) : unavailable("static_only"),
    estimatedSavings: {
      microUsdRange: hasSav
        ? known<[number, number]>([opts.exactSavingsMicroUsd![0], opts.exactSavingsMicroUsd![1]])
        : unavailable(hasSpend ? "requires_replay" : "static_only"),
      tokensRange: unavailable(hasSpend ? "requires_replay" : "static_only"),
      confidence: hasSav ? "high" : "medium",
      requiresBenchVerification:
        opts.requiresBench ?? (opts.rule.uxLevel === "L2" || opts.rule.uxLevel === "L1"),
      formula: opts.formula,
    },
    codeRefs: opts.codeRefs ?? [],
    traceEvidenceRefs: [...(opts.traceEvidenceRefs ?? [])],
    ...(opts.costClaims && opts.costClaims.length > 0 ? { costClaims: [...opts.costClaims] } : {}),
    falsePositiveGuards: [...opts.rule.falsePositiveGuards],
    ...(opts.rule.qualityRisks.length > 0 ? { qualityRisks: [...opts.rule.qualityRisks] } : {}),
    remediation: {
      summary: opts.rule.copy.en.actionSummary,
      steps: [...opts.rule.copy.en.steps],
      ...(opts.codeHint ? { codeHint: opts.codeHint } : {}),
      ...(opts.benchHint ? { benchHint: opts.benchHint } : {}),
    },
  };
}

import { readFileSync } from "node:fs";
import ts from "typescript";
import type { CodeCallsite, CodeLanguage, PromptAnalysis, SdkKind } from "../core/types.js";
import { analyzePromptText } from "./prompt-analyzer.js";

export interface ExportedPromptDef {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly rawText: string;
  readonly paramNames: string[];
}

export interface UnboundedToolHandler {
  readonly file: string;
  readonly line: number;
  readonly toolName: string;
  readonly reason: string;
}

export interface TsFileScanOutput {
  readonly callsites: CodeCallsite[];
  readonly unboundedToolHandlers: UnboundedToolHandler[];
}

const VERCEL_AI_FUNCS = new Set([
  "generateText",
  "streamText",
  "generateObject",
  "streamObject",
  "embed",
  "embedMany",
]);

const VERCEL_AI_CLASSES = new Set(["ToolLoopAgent", "Experimental_Agent"]);

const LOOKS_LIKE_MODEL_RE =
  /\/|^(?:gpt|o[134]|claude|gemini|deepseek|llama|mistral|qwen|command|sonar|grok|kimi|glm|ernie)/i;

const MODEL_WRAPPER_NAMES = new Set([
  "gatewayModel",
  "openai",
  "anthropic",
  "google",
  "vertex",
  "bedrock",
  "deepseek",
  "xai",
  "groq",
  "mistral",
  "openrouter",
  "chat",
  "responses",
  "languageModel",
]);

const OFFLINE_PATH_RE = /(?:^|\/)(?:crons?|workers?|jobs?|scripts?|backfill|pipelines?|batch|evals?|nightly)\b/i;

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function langFor(file: string): CodeLanguage {
  return /\.[mc]?jsx?$/i.test(file) ? "js" : "ts";
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function literalString(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isParenthesizedExpression(node)) return literalString(node.expression);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return literalString(node.expression);
  }
  return undefined;
}

function literalNumber(node: ts.Expression | undefined): number | undefined {
  if (!node) return undefined;
  if (ts.isNumericLiteral(node)) {
    const val = Number(node.text.replaceAll("_", ""));
    return Number.isFinite(val) ? val : undefined;
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const inner = literalNumber(node.operand);
    return inner !== undefined ? -inner : undefined;
  }
  if (ts.isParenthesizedExpression(node)) return literalNumber(node.expression);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return literalNumber(node.expression);
  }
  return undefined;
}

function literalBoolean(node: ts.Expression | undefined): boolean | undefined {
  if (!node) return undefined;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isParenthesizedExpression(node)) return literalBoolean(node.expression);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return literalBoolean(node.expression);
  }
  return undefined;
}

function propNameOf(prop: ts.ObjectLiteralElementLike): string {
  if (ts.isPropertyAssignment(prop)) {
    if (ts.isIdentifier(prop.name)) return prop.name.text;
    if (ts.isStringLiteral(prop.name)) return prop.name.text;
  } else if (ts.isShorthandPropertyAssignment(prop)) {
    return prop.name.text;
  }
  return "";
}

function getProp(
  obj: ts.ObjectLiteralExpression | undefined,
  names: string[],
  resolveExpr?: (e: ts.Expression | undefined, depth?: number) => ts.Expression | undefined,
  depth = 0,
): ts.Expression | undefined {
  if (!obj || depth > 3) return undefined;
  // Walk backwards so later properties/spreads override earlier ones (JS object semantics)
  for (let i = obj.properties.length - 1; i >= 0; i--) {
    const prop = obj.properties[i];
    if (ts.isPropertyAssignment(prop)) {
      if (names.includes(propNameOf(prop))) return prop.initializer;
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      if (names.includes(prop.name.text)) return prop.name;
    } else if (ts.isSpreadAssignment(prop) && resolveExpr) {
      const spreadTarget = resolveExpr(prop.expression, 0);
      if (spreadTarget && ts.isObjectLiteralExpression(spreadTarget)) {
        const hit = getProp(spreadTarget, names, resolveExpr, depth + 1);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

/** Recursively walks an AST subtree to find property assignments by name (ignores comments/strings!). */
function findNestedProp(
  root: ts.Node | undefined,
  names: Set<string>,
  resolveExpr?: (e: ts.Expression | undefined, depth?: number) => ts.Expression | undefined,
  maxDepth = 12,
): ts.Expression | undefined {
  if (!root || maxDepth <= 0) return undefined;
  let found: ts.Expression | undefined;
  const walk = (n: ts.Node, d: number) => {
    if (found || d <= 0) return;
    if (ts.isPropertyAssignment(n) && names.has(propNameOf(n))) {
      found = n.initializer;
      return;
    }
    if (ts.isShorthandPropertyAssignment(n) && names.has(n.name.text)) {
      found = n.name;
      return;
    }
    if (ts.isSpreadAssignment(n) && resolveExpr) {
      const target = resolveExpr(n.expression, 0);
      if (target) walk(target, d - 1);
      return;
    }
    ts.forEachChild(n, (c) => walk(c, d - 1));
  };
  walk(root, maxDepth);
  return found;
}

/** Checks AST (never comments!) for active deferred tool loading or code-mode usage. */
function astHasDeferredOrCodeMode(node: ts.Node, importedModules: Set<string>): {
  deferred: boolean;
  codeMode: boolean;
} {
  let deferred = false;
  let codeMode = Array.from(importedModules).some((m) => m.includes("code-mode"));

  const walk = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = ts.isIdentifier(n.expression)
        ? n.expression.text
        : ts.isPropertyAccessExpression(n.expression)
          ? n.expression.name.text
          : "";
      if (/^(?:toolSearch|deferred|findTools|discoverTools)$/i.test(callee)) deferred = true;
      if (/^(?:forCodeMode|createCodeTool|codeMode)$/i.test(callee)) codeMode = true;
    } else if (ts.isPropertyAssignment(n)) {
      const pName = propNameOf(n);
      if (pName === "defer_loading" || pName === "deferLoading") {
        // Explicit `defer_loading: false` does NOT enable deferred loading!
        if (literalBoolean(n.initializer) !== false) deferred = true;
      } else if (pName === "experimental_toolCallers" || pName === "allowed_callers") {
        codeMode = true;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return { deferred, codeMode };
}

/** Collects exported prompt constants & builder functions across a repo for 1-hop prompt resolution. */
export function extractExportedPromptsFromTs(
  absPath: string,
  relPath: string,
): ExportedPromptDef[] {
  let text: string;
  try {
    text = readFileSync(absPath, "utf8");
  } catch {
    return [];
  }
  if (!/prompt|instruction|system/i.test(text)) return [];
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKindFor(relPath));
  const defs: ExportedPromptDef[] = [];

  const localStringConsts = new Map<string, string>();
  const rawConstText = (expr: ts.Expression): string | undefined => {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
    if (ts.isTemplateExpression(expr)) return expr.getText(sf).slice(1, -1);
    if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === "trim") {
      return rawConstText(expr.expression.expression);
    }
    return undefined;
  };
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const val = rawConstText(decl.initializer);
          if (val !== undefined) localStringConsts.set(decl.name.text, val);
        }
      }
    }
  }

  const collectTemplateText = (node: ts.Node): string | undefined => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.getText(sf).slice(1, -1);
    if (ts.isIdentifier(node) && localStringConsts.has(node.text)) return localStringConsts.get(node.text);
    if (ts.isConditionalExpression(node)) {
      const a = collectTemplateText(node.whenTrue);
      const b = collectTemplateText(node.whenFalse);
      if (a !== undefined && b !== undefined) return a.length >= b.length ? a : b;
      return a ?? b;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = collectTemplateText(node.left);
      const r = collectTemplateText(node.right);
      if (l !== undefined && r !== undefined) return `${l}${r}`;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "join") {
      if (ts.isArrayLiteralExpression(node.expression.expression)) {
        const parts = node.expression.expression.elements
          .map((e) => collectTemplateText(e) ?? e.getText(sf))
          .filter(Boolean);
        if (parts.length > 0) return parts.join("\n");
      }
    }
    return undefined;
  };

  const extractFunctionReturnText = (body: ts.ConciseBody): string | undefined => {
    if (!ts.isBlock(body)) return collectTemplateText(body);
    let found: string | undefined;
    const walk = (n: ts.Node) => {
      if (found) return;
      if (ts.isReturnStatement(n) && n.expression) {
        found = collectTemplateText(n.expression);
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(body);
    return found;
  };

  const collectParamNames = (params: ts.NodeArray<ts.ParameterDeclaration>): string[] => {
    const out: string[] = [];
    for (const p of params) {
      if (ts.isIdentifier(p.name)) out.push(p.name.text);
      else if (ts.isObjectBindingPattern(p.name)) {
        for (const el of p.name.elements) {
          if (ts.isIdentifier(el.name)) out.push(el.name.text);
        }
      }
    }
    return out;
  };

  for (const stmt of sf.statements) {
    const isExported =
      ts.canHaveModifiers(stmt) &&
      ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      const name = stmt.name.text;
      if (!/prompt|instruction|system/i.test(name)) continue;
      const raw = extractFunctionReturnText(stmt.body);
      if (raw && raw.length >= 60) {
        defs.push({
          name,
          file: relPath,
          line: lineOf(sf, stmt),
          rawText: raw,
          paramNames: collectParamNames(stmt.parameters),
        });
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const name = decl.name.text;
        if (!/prompt|instruction|system/i.test(name)) continue;
        if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
          const raw = extractFunctionReturnText(decl.initializer.body);
          if (raw && raw.length >= 60) {
            defs.push({
              name,
              file: relPath,
              line: lineOf(sf, decl),
              rawText: raw,
              paramNames: collectParamNames(decl.initializer.parameters),
            });
          }
        } else {
          const raw = collectTemplateText(decl.initializer);
          if (raw && raw.length >= 60) {
            defs.push({
              name,
              file: relPath,
              line: lineOf(sf, decl),
              rawText: raw,
              paramNames: [],
            });
          }
        }
      }
    }
  }
  return defs;
}

function hasPrettyJsonStringify(node: ts.Node | undefined): boolean {
  if (!node) return false;
  let found = false;
  const walk = (n: ts.Node) => {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "JSON" &&
      n.expression.name.text === "stringify" &&
      n.arguments.length >= 3
    ) {
      const spaceArg = n.arguments[2];
      const num = literalNumber(spaceArg);
      const str = literalString(spaceArg);
      if ((num !== undefined && num > 0) || (str !== undefined && str.length > 0)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function hasRawJsonStringifyWithoutCap(node: ts.Node | undefined, sf: ts.SourceFile): boolean {
  if (!node) return false;
  let found = false;
  const walk = (n: ts.Node) => {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "JSON" &&
      n.expression.name.text === "stringify"
    ) {
      const parentText = n.parent ? n.parent.getText(sf) : n.getText(sf);
      if (!/\.slice\s*\(|\.substring\s*\(|truncate|maxLen|maxChars/i.test(parentText)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

export function scanTsFile(
  absPath: string,
  relPath: string,
  exportedPrompts: Map<string, ExportedPromptDef>,
): TsFileScanOutput {
  let sourceText: string;
  try {
    sourceText = readFileSync(absPath, "utf8");
  } catch {
    return { callsites: [], unboundedToolHandlers: [] };
  }

  // Fast lexical skip: includes standalone embed(...), .parse(...), direct HTTP LLM endpoints, and CLI agent spawns
  if (
    !/generateText|streamText|generateObject|streamObject|ToolLoopAgent|Experimental_Agent|completions\.create|completions\.parse|responses\.create|responses\.parse|messages\.create|messages\.stream|generateContent|\bembed(?:Many)?\s*\(|\btool\s*\(|api\.anthropic\.com\/v1\/messages|api\.openai\.com\/v1\/(?:chat\/completions|responses)|generativelanguage\.googleapis\.com|openrouter\.ai\/api\/v1|\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"](?:claude|codex)['"]/.test(
      sourceText,
    )
  ) {
    return { callsites: [], unboundedToolHandlers: [] };
  }

  const sf = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(relPath),
  );

  const importedModules = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      importedModules.add(stmt.moduleSpecifier.text);
    }
  }
  const hasVercelAiImport = Array.from(importedModules).some(
    (m) => m === "ai" || m.startsWith("@ai-sdk/"),
  );

  // Scoped variable binding lookup: tracks top-level + enclosing block declarations cleanly
  const topConstExprs = new Map<string, ts.Expression>();
  const localFunctions = new Map<string, ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression>();
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          topConstExprs.set(decl.name.text, decl.initializer);
          if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
            localFunctions.set(decl.name.text, decl.initializer);
          }
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      localFunctions.set(stmt.name.text, stmt);
    }
  }

  const resolveExprInScope = (
    expr: ts.Expression | undefined,
    ancestors: ts.Node[],
    depth = 0,
  ): ts.Expression | undefined => {
    if (!expr || depth > 5) return expr;
    if (ts.isParenthesizedExpression(expr)) return resolveExprInScope(expr.expression, ancestors, depth + 1);
    if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
      return resolveExprInScope(expr.expression, ancestors, depth + 1);
    }
    if (ts.isIdentifier(expr)) {
      const name = expr.text;
      // Check nearest enclosing blocks first for lexical shadowing safety
      for (let i = ancestors.length - 1; i >= 0; i--) {
        const anc = ancestors[i];
        if (ts.isBlock(anc)) {
          for (const st of anc.statements) {
            if (ts.isVariableStatement(st)) {
              for (const d of st.declarationList.declarations) {
                if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer && d.initializer !== expr) {
                  return resolveExprInScope(d.initializer, ancestors.slice(0, i), depth + 1);
                }
              }
            }
          }
        }
      }
      if (topConstExprs.has(name)) {
        const init = topConstExprs.get(name)!;
        if (init !== expr) return resolveExprInScope(init, [], depth + 1);
      }
    }
    return expr;
  };

  const callsites: CodeCallsite[] = [];
  const unboundedToolHandlers: UnboundedToolHandler[] = [];

  const classifyEnclosingLoop = (
    ancestors: ts.Node[],
  ): { insideLoop: boolean; loopKind?: CodeCallsite["loopKind"] } => {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const a = ancestors[i];
      if (ts.isForStatement(a) || ts.isForOfStatement(a) || ts.isForInStatement(a) || ts.isWhileStatement(a)) {
        const header = a.getText(sf).slice(0, 180);
        if (/\b(?:attempts?|retry|retries|tries)\b/i.test(header)) {
          return { insideLoop: true, loopKind: "retry_loop" };
        }
        if (/\b(?:batch|batches|chunk|chunks|splitByLength|page|pages)\b/i.test(header)) {
          return { insideLoop: true, loopKind: "batched_loop" };
        }
        if (ts.isWhileStatement(a)) return { insideLoop: true, loopKind: "while_loop" };
        return { insideLoop: true, loopKind: "item_loop" };
      }
      if (
        ts.isCallExpression(a) &&
        ts.isPropertyAccessExpression(a.expression) &&
        (a.expression.name.text === "map" || a.expression.name.text === "forEach")
      ) {
        const target = a.expression.expression.getText(sf);
        if (/\b(?:batch|batches|chunk|chunks)\b/i.test(target)) {
          return { insideLoop: true, loopKind: "batched_loop" };
        }
        return { insideLoop: true, loopKind: "item_loop" };
      }
    }
    return { insideLoop: false };
  };

  const findEnclosingFunctionName = (ancestors: ts.Node[]): string | undefined => {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const a = ancestors[i];
      if (ts.isFunctionDeclaration(a) && a.name) return a.name.text;
      if (ts.isMethodDeclaration(a) && ts.isIdentifier(a.name)) return a.name.text;
      // Only treat `const fn = () => ...` / `const fn = function() ...` as an enclosing function,
      // NOT local result bindings like `const response = await generateContent(...)`!
      if (
        ts.isVariableDeclaration(a) &&
        ts.isIdentifier(a.name) &&
        a.initializer &&
        (ts.isArrowFunction(a.initializer) || ts.isFunctionExpression(a.initializer))
      ) {
        return a.name.text;
      }
    }
    return undefined;
  };

  const ancestors: ts.Node[] = [];

  const resolveExpr = (expr: ts.Expression | undefined, depth = 0) =>
    resolveExprInScope(expr, ancestors, depth);

  const resolveModelAndSurface = (
    expr: ts.Expression | undefined,
  ): { modelId?: string; surface?: string; raw?: string } => {
    const resolved = resolveExpr(expr);
    if (!resolved) return {};
    const raw = resolved.getText(sf).slice(0, 120);
    const lit = literalString(resolved);
    if (lit) return { modelId: lit, raw };
    if (ts.isCallExpression(resolved)) {
      const callee = ts.isIdentifier(resolved.expression)
        ? resolved.expression.text
        : ts.isPropertyAccessExpression(resolved.expression)
          ? resolved.expression.name.text
          : "";
      if (MODEL_WRAPPER_NAMES.has(callee) || /model|gateway|chat|provider|surface|tag/i.test(callee)) {
        const arg0 = literalString(resolveExpr(resolved.arguments[0]));
        const arg1 = literalString(resolveExpr(resolved.arguments[1]));
        if (arg0 && (MODEL_WRAPPER_NAMES.has(callee) || LOOKS_LIKE_MODEL_RE.test(arg0))) {
          return { modelId: arg0, surface: arg1, raw };
        }
        if (arg0 && !LOOKS_LIKE_MODEL_RE.test(arg0)) {
          return { surface: arg0, raw };
        }
        if (resolved.arguments[0]) {
          const inner = resolveModelAndSurface(resolved.arguments[0]);
          return {
            modelId: inner.modelId,
            surface: arg1 ?? inner.surface,
            raw,
          };
        }
      }
    }
    return { raw };
  };

  const resolveNumber = (expr: ts.Expression | undefined): number | undefined => {
    const resolved = resolveExpr(expr);
    return resolved ? literalNumber(resolved) : undefined;
  };

  const resolveString = (expr: ts.Expression | undefined): string | undefined => {
    const resolved = resolveExpr(expr);
    return resolved ? literalString(resolved) : undefined;
  };

  const resolvePrompt = (
    expr: ts.Expression | undefined,
    hasExplicitCacheControl: boolean,
  ): PromptAnalysis | undefined => {
    if (!expr) return undefined;
    const resolved = resolveExpr(expr);
    if (!resolved) return undefined;

    if (ts.isStringLiteral(resolved) || ts.isNoSubstitutionTemplateLiteral(resolved)) {
      return analyzePromptText(resolved.text, {
        sourceFile: relPath,
        sourceLine: lineOf(sf, resolved),
        hasExplicitCacheControl,
      });
    }
    if (ts.isTemplateExpression(resolved)) {
      return analyzePromptText(resolved.getText(sf).slice(1, -1), {
        sourceFile: relPath,
        sourceLine: lineOf(sf, resolved),
        hasExplicitCacheControl,
      });
    }
    if (ts.isArrayLiteralExpression(resolved)) {
      // Anthropic content block array: system: [{ type: 'text', text: '...', cache_control: ... }]
      const parts: string[] = [];
      for (const el of resolved.elements) {
        const elRes = resolveExpr(el as ts.Expression);
        if (elRes && ts.isObjectLiteralExpression(elRes)) {
          const txt = resolveString(getProp(elRes, ["text"], resolveExpr));
          if (txt) parts.push(txt);
        } else if (elRes) {
          const lit = literalString(elRes);
          if (lit) parts.push(lit);
        }
      }
      if (parts.length > 0) {
        return analyzePromptText(parts.join("\n"), {
          sourceFile: relPath,
          sourceLine: lineOf(sf, resolved),
          hasExplicitCacheControl,
        });
      }
    }
    if (ts.isCallExpression(resolved)) {
      const fnName = ts.isIdentifier(resolved.expression)
        ? resolved.expression.text
        : ts.isPropertyAccessExpression(resolved.expression)
          ? resolved.expression.name.text
          : "";
      const ext = exportedPrompts.get(fnName);
      if (ext) {
        return analyzePromptText(ext.rawText, {
          sourceFile: ext.file,
          sourceLine: ext.line,
          hasExplicitCacheControl,
          extraDynamicVars: ext.paramNames,
        });
      }
      const localFn = localFunctions.get(fnName);
      if (localFn && localFn.body) {
        const bodyText = localFn.body.getText(sf);
        const paramNames = localFn.parameters
          .flatMap((p) =>
            ts.isIdentifier(p.name)
              ? [p.name.text]
              : ts.isObjectBindingPattern(p.name)
                ? p.name.elements.map((e) => (ts.isIdentifier(e.name) ? e.name.text : "")).filter(Boolean)
                : [],
          );
        return analyzePromptText(bodyText, {
          sourceFile: relPath,
          sourceLine: lineOf(sf, localFn),
          hasExplicitCacheControl,
          extraDynamicVars: paramNames,
        });
      }
      const argText = resolved.arguments.map((a) => a.getText(sf)).join(" ");
      if (/brandId|storeId|userId|tenantId|sellerId|now|date|Date\.now/i.test(argText)) {
        return analyzePromptText(`// dynamic prompt builder: ${fnName}(${argText})`, {
          sourceFile: relPath,
          sourceLine: lineOf(sf, resolved),
          hasExplicitCacheControl,
        });
      }
    }
    return undefined;
  };

  const detectCallSdk = (
    node: ts.CallExpression | ts.NewExpression,
  ): { sdk: SdkKind; operation: string; optionsObj?: ts.ObjectLiteralExpression } | null => {
    const resolveOpts = (arg: ts.Expression | undefined): ts.ObjectLiteralExpression | undefined => {
      const res = resolveExpr(arg);
      return res && ts.isObjectLiteralExpression(res) ? res : undefined;
    };

    if (ts.isNewExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? node.expression.text : "";
      if (VERCEL_AI_CLASSES.has(name) && hasVercelAiImport) {
        return {
          sdk: "vercel-ai-sdk",
          operation: name,
          optionsObj: resolveOpts(node.arguments?.[0]),
        };
      }
      return null;
    }

    const DIRECT_LLM_HTTP_RE =
      /https?:\/\/(?:api\.anthropic\.com\/v1\/messages|api\.openai\.com\/v1\/(?:chat\/completions|responses)|generativelanguage\.googleapis\.com\/v1(?:beta)?\/models\/|openrouter\.ai\/api\/v1\/(?:chat\/completions|responses))/i;
    const CLI_SUBPROCESS_FUNCS = new Set(["spawn", "spawnSync", "execFile", "execFileSync"]);
    const isCliMetaArg = (argExpr: ts.Expression | undefined): boolean => {
      const resolved = resolveExpr(argExpr);
      if (!resolved || !ts.isArrayLiteralExpression(resolved) || resolved.elements.length === 0) {
        return false;
      }
      const first = literalString(resolveExpr(resolved.elements[0] as ts.Expression));
      return Boolean(first && /^(?:mcp|--version|-v|--help|-h|login|logout|doctor)$/i.test(first));
    };

    if (ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (VERCEL_AI_FUNCS.has(name) && hasVercelAiImport) {
        return {
          sdk: "vercel-ai-sdk",
          operation: name,
          optionsObj: resolveOpts(node.arguments[0]),
        };
      }
      if (name === "fetch") {
        const url = resolveString(node.arguments[0]);
        if (url && DIRECT_LLM_HTTP_RE.test(url)) {
          return {
            sdk: "direct-http",
            operation: "fetch",
            optionsObj: resolveOpts(node.arguments[1]),
          };
        }
      }
      if (CLI_SUBPROCESS_FUNCS.has(name)) {
        const cmd = resolveString(node.arguments[0]);
        if ((cmd === "claude" || cmd === "codex") && !isCliMetaArg(node.arguments[1])) {
          return {
            sdk: "cli-agent",
            operation: `${cmd}-cli`,
          };
        }
      }
      return null;
    }

    if (ts.isPropertyAccessExpression(node.expression)) {
      const full = node.expression.getText(sf);
      const methodName = node.expression.name.text;
      const optionsObj = resolveOpts(node.arguments[0]);

      if (/\.chat\.completions\.(?:create|parse)$|\.beta\.chat\.completions\.parse$|\.responses\.(?:create|parse)$/.test(full)) {
        const op = full.split(".").slice(-3).join(".");
        return { sdk: "openai", operation: op, optionsObj };
      }
      if (/\.messages\.(?:create|stream)$/.test(full)) {
        return {
          sdk: "anthropic",
          operation: full.split(".").slice(-2).join("."),
          optionsObj,
        };
      }
      if (/\.models\.generateContent(?:Stream)?$|\.generateContent(?:Stream)?$/.test(full)) {
        if (
          Array.from(importedModules).some(
            (m) => m.includes("genai") || m.includes("vertexai") || m.includes("generative-ai"),
          )
        ) {
          return {
            sdk: "google-genai",
            operation: methodName,
            optionsObj,
          };
        }
      }
      if (methodName === "post") {
        const url = resolveString(node.arguments[0]);
        if (url && DIRECT_LLM_HTTP_RE.test(url)) {
          return {
            sdk: "direct-http",
            operation: "http.post",
            optionsObj: resolveOpts(node.arguments[1]),
          };
        }
      }
      if (CLI_SUBPROCESS_FUNCS.has(methodName)) {
        const cmd = resolveString(node.arguments[0]);
        if ((cmd === "claude" || cmd === "codex") && !isCliMetaArg(node.arguments[1])) {
          return {
            sdk: "cli-agent",
            operation: `${cmd}-cli`,
          };
        }
      }
    }
    return null;
  };

  /** Check whether a tool's `execute` function actually returns the unbounded variable (not `{ ok: true }`). */
  const toolExecuteReturnsUnboundedData = (execProp: ts.Expression): string | null => {
    const execText = execProp.getText(sf);
    if (/\.slice\s*\(|\.substring\s*\(|truncate|maxLen|maxChars|limit\s*\(/i.test(execText)) {
      return null;
    }

    // Collect returned expression texts from AST `return` statements (or concise arrow body)
    const returnedTexts: string[] = [];
    if (ts.isArrowFunction(execProp) && !ts.isBlock(execProp.body)) {
      returnedTexts.push(execProp.body.getText(sf));
    } else {
      const walkRet = (n: ts.Node) => {
        if (ts.isReturnStatement(n) && n.expression) {
          returnedTexts.push(n.expression.getText(sf));
          return;
        }
        // Don't descend into nested helper functions
        if (n !== execProp && (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n))) {
          return;
        }
        ts.forEachChild(n, walkRet);
      };
      walkRet(execProp);
    }

    // If all returns are small status objects like `{ ok: true }` that don't reference fetched text/rows, skip!
    const allReturnsTrivialStatus =
      returnedTexts.length > 0 &&
      returnedTexts.every((rt) => /^\{\s*(?:ok|success|status|written|saved)\s*:\s*(?:true|false|['"][^'"]+['"])\s*\}$/.test(rt.trim()));
    if (allReturnsTrivialStatus) return null;

    const isInternalMutator = /writeFile|return\s+write\s*\(|\bwrite\s*\(\s*absolutePath/i.test(execText);
    if (/await\s+\w+\.text\s*\(\)/.test(execText)) {
      // Ensure the variable assigned from .text() or .text() itself is returned
      const varMatch = /(?:const|let)\s+(\w+)\s*=\s*await\s+\w+\.text\s*\(\)/.exec(execText);
      if (varMatch && returnedTexts.length > 0 && !returnedTexts.some((rt) => new RegExp(`\\b${varMatch[1]}\\b`).test(rt))) {
        return null;
      }
      return "Returns raw HTTP response `.text()` without size truncation or `toModelOutput` projection";
    }
    if (/readFileSync|readFile\s*\(/.test(execText) && !isInternalMutator) {
      const varMatch = /(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?(?:fs\.)?readFile(?:Sync)?\s*\(/.exec(execText);
      if (varMatch && returnedTexts.length > 0 && !returnedTexts.some((rt) => new RegExp(`\\b${varMatch[1]}\\b`).test(rt))) {
        return null;
      }
      return "Returns full file content without line-range or byte cap";
    }
    if (/SELECT\s+\*/i.test(execText)) {
      return "Executes `SELECT *` without column projection or row cap";
    }
    return null;
  };

  const visit = (node: ts.Node) => {
    // 1. Check tool() definitions with potentially unbounded outputs (exempt when `toModelOutput` is defined!)
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "tool" &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const obj = node.arguments[0];
      const hasModelProjection = Boolean(getProp(obj, ["toModelOutput", "experimental_toToolResultContent"], resolveExpr));
      const execProp = getProp(obj, ["execute"], resolveExpr);
      if (execProp && !hasModelProjection) {
        const reason = toolExecuteReturnsUnboundedData(execProp);
        if (reason) {
          const enclosing = findEnclosingFunctionName(ancestors) ?? "anonymous_tool";
          unboundedToolHandlers.push({
            file: relPath,
            line: lineOf(sf, node),
            toolName: enclosing,
            reason,
          });
        }
      }
    }

    // 2. Check LLM SDK callsites
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const detected = detectCallSdk(node);
      if (detected) {
        const opts = detected.optionsObj;
        const optsText = opts ? opts.getText(sf) : node.getText(sf);

        // Support Gemini nested `config: { ... }` object cleanly
        const geminiConfigExpr = opts ? resolveExpr(getProp(opts, ["config", "generationConfig"], resolveExpr)) : undefined;
        const geminiConfig =
          geminiConfigExpr && ts.isObjectLiteralExpression(geminiConfigExpr) ? geminiConfigExpr : undefined;

        const modelInfo = opts ? resolveModelAndSurface(getProp(opts, ["model"], resolveExpr)) : {};
        const maxTokensExpr =
          getProp(
            opts,
            ["maxOutputTokens", "maxTokens", "max_tokens", "max_completion_tokens", "max_output_tokens"],
            resolveExpr,
          ) ?? getProp(geminiConfig, ["maxOutputTokens"], resolveExpr);
        const maxTokensVal = resolveNumber(maxTokensExpr);
        const hasMaxTokens = Boolean(maxTokensExpr);

        const maxRetriesVal = resolveNumber(getProp(opts, ["maxRetries"], resolveExpr));

        // Reasoning / thinking config (AST-resolved, handles `reasoning: { effort: 'high' }` and `10_000`!)
        let reasoningEffort: string | undefined;
        const reasoningExpr = getProp(opts, ["reasoning", "reasoningEffort", "reasoning_effort"], resolveExpr);
        if (reasoningExpr) {
          const resolvedR = resolveExpr(reasoningExpr);
          const strVal = resolvedR ? literalString(resolvedR) : undefined;
          if (strVal) {
            reasoningEffort = strVal;
          } else if (resolvedR && ts.isObjectLiteralExpression(resolvedR)) {
            reasoningEffort = resolveString(getProp(resolvedR, ["effort"], resolveExpr));
          }
        }
        if (!reasoningEffort) {
          const nestedEffort = findNestedProp(opts, new Set(["reasoningEffort", "reasoning_effort", "effort", "thinkingLevel"]), resolveExpr);
          reasoningEffort = resolveString(nestedEffort);
        }

        const budgetProp = findNestedProp(
          opts,
          new Set(["budget_tokens", "budgetTokens", "thinkingBudget", "thinking_budget"]),
          resolveExpr,
        );
        const thinkingBudgetTokens = resolveNumber(budgetProp);

        // Step limit (AI SDK maxSteps or stopWhen: stepCountIs(N) / isStepCount(N))
        let maxSteps = resolveNumber(getProp(opts, ["maxSteps"], resolveExpr));
        const stopWhenExpr = getProp(opts, ["stopWhen"], resolveExpr);
        let hasStepCap = maxSteps !== undefined || Boolean(stopWhenExpr);
        if (maxSteps === undefined && stopWhenExpr && ts.isCallExpression(stopWhenExpr)) {
          const stopFnName = ts.isIdentifier(stopWhenExpr.expression)
            ? stopWhenExpr.expression.text
            : ts.isPropertyAccessExpression(stopWhenExpr.expression)
              ? stopWhenExpr.expression.name.text
              : "";
          if (/stepCount|isStepCount|maxSteps/i.test(stopFnName)) {
            maxSteps = resolveNumber(stopWhenExpr.arguments[0]);
            hasStepCap = true;
          }
        }

        // Telemetry & functionId extraction (respects `isEnabled: false`!)
        const telExpr = getProp(opts, ["telemetry", "experimental_telemetry"], resolveExpr);
        let hasTelemetry = false;
        let telemetryExplicitlyDisabled = false;
        let functionId: string | undefined;
        let telemetryStripsMetadata = false;

        if (telExpr) {
          const resolvedTel = resolveExpr(telExpr);
          if (resolvedTel && ts.isObjectLiteralExpression(resolvedTel)) {
            const isEnabledVal = literalBoolean(getProp(resolvedTel, ["isEnabled"], resolveExpr));
            if (isEnabledVal === false) telemetryExplicitlyDisabled = true;
            hasTelemetry = isEnabledVal !== false;
            functionId = resolveString(getProp(resolvedTel, ["functionId"], resolveExpr));
            const recIn = literalBoolean(getProp(resolvedTel, ["recordInputs"], resolveExpr));
            const recOut = literalBoolean(getProp(resolvedTel, ["recordOutputs"], resolveExpr));
            if (recIn === false || recOut === false) telemetryStripsMetadata = true;
          } else if (resolvedTel && ts.isCallExpression(resolvedTel)) {
            hasTelemetry = true;
            for (const a of resolvedTel.arguments) {
              const s = resolveString(a);
              if (s) {
                functionId = s;
                break;
              }
            }
          } else {
            hasTelemetry = true;
          }
        }
        // Conditional spread telemetry helper calls (AST spread inspection)
        if (!functionId && opts) {
          for (const prop of opts.properties) {
            if (ts.isSpreadAssignment(prop)) {
              const spreadText = prop.expression.getText(sf);
              const spreadTel = /\b\w*[Tt]elemetry\w*\s*\([^,]+,\s*['"`]([^'"`]+)['"`]\)/.exec(spreadText);
              if (spreadTel) {
                hasTelemetry = true;
                functionId = spreadTel[1];
                break;
              }
            }
          }
        }
        if (!hasTelemetry && !telemetryExplicitlyDisabled && opts) {
          const po = getProp(opts, ["providerOptions"], resolveExpr);
          if (po && /\w*[Uu]sage\w*Options/.test(po.getText(sf))) {
            hasTelemetry = true;
          }
        }
        // Gateway/router model wrappers carrying an explicit surface attribution tag (e.g. gatewayModel(m, 'creative_brief'))
        if (!hasTelemetry && !telemetryExplicitlyDisabled && modelInfo.surface) {
          hasTelemetry = true;
        }

        // Cache control detection (AST-based — finds cache_control / cacheControl / prompt_cache_retention / cachedContent)
        const cacheProp = findNestedProp(
          opts,
          new Set([
            "cache_control",
            "cacheControl",
            "prompt_cache_retention",
            "promptCacheRetention",
            "prompt_cache_options",
            "promptCacheOptions",
            "cachedContent",
          ]),
          resolveExpr,
        );
        const hasCacheControl = Boolean(cacheProp);
        let cacheTtl: "5m" | "1h" | undefined;
        let explicitCacheRetention: string | undefined;
        if (cacheProp) {
          const resolvedCache = resolveExpr(cacheProp);
          const ttlProp =
            resolvedCache && ts.isObjectLiteralExpression(resolvedCache)
              ? resolveString(getProp(resolvedCache, ["ttl"], resolveExpr))
              : resolveString(resolvedCache);
          if (ttlProp) {
            explicitCacheRetention = ttlProp;
            if (ttlProp === "1h" || ttlProp.includes("1h")) cacheTtl = "1h";
            else if (ttlProp === "5m" || ttlProp.includes("5m")) cacheTtl = "5m";
          } else {
            cacheTtl = "5m";
          }
        }

        // OpenAI prompt_cache_key check (L0-19)
        const cacheKeyExpr = findNestedProp(opts, new Set(["prompt_cache_key", "promptCacheKey"]), resolveExpr);
        const promptCacheKeyExpr = cacheKeyExpr ? cacheKeyExpr.getText(sf).slice(0, 100) : undefined;

        // Tool binding count & deferred/code-mode guard (AST-based, comment-proof!)
        let boundToolCount = 0;
        const boundToolNames: string[] = [];
        const toolsExpr = getProp(opts, ["tools"], resolveExpr);
        if (toolsExpr) {
          const resolvedTools = resolveExpr(toolsExpr);
          if (resolvedTools && ts.isObjectLiteralExpression(resolvedTools)) {
            for (const p of resolvedTools.properties) {
              if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
                boundToolCount += 1;
                const pName = propNameOf(p);
                if (pName) boundToolNames.push(pName);
              } else if (ts.isSpreadAssignment(p)) {
                const spreadObj = resolveExpr(p.expression);
                if (spreadObj && ts.isObjectLiteralExpression(spreadObj)) {
                  for (const sp of spreadObj.properties) {
                    if (ts.isPropertyAssignment(sp) || ts.isShorthandPropertyAssignment(sp)) {
                      boundToolCount += 1;
                      const spName = propNameOf(sp);
                      if (spName) boundToolNames.push(spName);
                    }
                  }
                } else {
                  boundToolCount += 1;
                }
              }
            }
          } else if (resolvedTools && ts.isArrayLiteralExpression(resolvedTools)) {
            boundToolCount = resolvedTools.elements.length;
          } else {
            boundToolCount = 1;
          }
        }

        const enclosingFnNode = [...ancestors]
          .reverse()
          .find((a) => ts.isFunctionDeclaration(a) || ts.isArrowFunction(a) || ts.isMethodDeclaration(a));
        const scopeForTools = enclosingFnNode ?? opts ?? node;
        const toolMode = astHasDeferredOrCodeMode(scopeForTools, importedModules);

        // Prompt / system instruction analysis
        const sysExpr =
          getProp(opts, ["instructions", "system", "systemInstruction"], resolveExpr) ??
          getProp(geminiConfig, ["systemInstruction"], resolveExpr);
        const prompt = resolvePrompt(sysExpr, hasCacheControl);

        // Sliding window check ONLY on the actual messages/history expression passed to the LLM call
        const messagesExpr = getProp(opts, ["messages", "input", "contents"], resolveExpr);
        let hasSlidingHistorySlice = false;
        if (messagesExpr) {
          const msgText = messagesExpr.getText(sf);
          const resolvedMsg = resolveExpr(messagesExpr);
          const resolvedMsgText = resolvedMsg ? resolvedMsg.getText(sf) : "";
          const checkSlice = (t: string) => /\.\s*(?:slice\s*\(\s*-|shift\s*\(\s*\))/i.test(t);
          if (checkSlice(msgText) || checkSlice(resolvedMsgText)) {
            hasSlidingHistorySlice = true;
          } else if (enclosingFnNode && ts.isIdentifier(messagesExpr)) {
            // Check if the exact identifier passed into `messages: <id>` was sliced/shifted inside the enclosing function
            const idName = messagesExpr.text;
            const fnText = enclosingFnNode.getText(sf);
            if (new RegExp(`\\b${idName}\\s*\\.\\s*(?:slice\\s*\\(\\s*-|shift\\s*\\(\\s*\\))`).test(fnText)) {
              hasSlidingHistorySlice = true;
            }
          }
        }

        // Unbounded JSON.stringify & Pretty JSON.stringify(x, null, 2) inside prompt/messages
        const promptArgNode = getProp(opts, ["prompt", "messages", "input"], resolveExpr);
        const hasUnboundedToolPayload = hasRawJsonStringifyWithoutCap(promptArgNode, sf);
        const usesPrettyJsonInPrompt = hasPrettyJsonStringify(promptArgNode);

        const hasStructuredOutput =
          detected.operation === "generateObject" ||
          detected.operation === "streamObject" ||
          detected.operation.includes("parse") ||
          Boolean(
            findNestedProp(
              opts,
              new Set(["response_format", "responseJsonSchema", "schema", "output", "format"]),
              resolveExpr,
            ),
          ) ||
          /Output\.object/.test(optsText);

        // AbortSignal on streaming calls (L0-07)
        const isStreaming =
          detected.operation === "streamText" ||
          detected.operation === "streamObject" ||
          detected.operation.endsWith(".stream") ||
          detected.operation.endsWith("Stream") ||
          literalBoolean(getProp(opts, ["stream"], resolveExpr)) === true;
        const hasAbortSignal = isStreaming
          ? Boolean(getProp(opts, ["abortSignal", "signal"], resolveExpr))
          : undefined;

        // Background mode (L0-41) & service tier (L0-39/40)
        const usesBackgroundMode = literalBoolean(getProp(opts, ["background"], resolveExpr)) === true;
        const tierExpr = getProp(opts, ["service_tier", "serviceTier"], resolveExpr);
        const serviceTierExpr = resolveString(tierExpr) ?? (tierExpr ? tierExpr.getText(sf).slice(0, 40) : undefined);

        // Dynamic prepareStep tool mutation (L1-03)
        const prepareStepExpr = getProp(opts, ["prepareStep"], resolveExpr);
        const dynamicToolsFilter = prepareStepExpr
          ? /\btools\b/.test(prepareStepExpr.getText(sf)) && !/\bactiveTools\b|\ballowed_tools\b/.test(prepareStepExpr.getText(sf))
          : false;

        // Verbosity (L2-06)
        const verbosityProp = findNestedProp(opts, new Set(["verbosity", "textVerbosity"]), resolveExpr);
        const verbosity = resolveString(verbosityProp);

        const enclosingFnName = findEnclosingFunctionName(ancestors);
        const isOfflineWorker = OFFLINE_PATH_RE.test(relPath) || OFFLINE_PATH_RE.test(enclosingFnName ?? "");

        const loop = classifyEnclosingLoop(ancestors);
        const line = lineOf(sf, node);

        callsites.push({
          id: `${relPath}:${line}`,
          file: relPath,
          line,
          language: langFor(relPath),
          sdk: detected.sdk,
          operation: detected.operation,
          enclosingFunction: enclosingFnName,
          modelId: modelInfo.modelId,
          modelRawExpr: modelInfo.raw,
          surface: modelInfo.surface,
          functionId,
          hasTelemetry,
          telemetryStripsMetadata,
          hasCacheControl,
          cacheTtl,
          reasoningEffort,
          thinkingBudgetTokens,
          maxTokens: maxTokensVal,
          hasMaxTokens,
          maxSteps,
          hasStepCap,
          maxRetries: maxRetriesVal,
          insideLoop: loop.insideLoop,
          loopKind: loop.loopKind,
          boundToolCount,
          boundToolNames,
          usesDeferredTools: toolMode.deferred,
          usesCodeMode: toolMode.codeMode,
          hasUnboundedToolPayload,
          hasSlidingHistorySlice,
          hasStructuredOutput,
          ...(hasAbortSignal !== undefined ? { hasAbortSignal } : {}),
          ...(usesPrettyJsonInPrompt ? { usesPrettyJsonInPrompt } : {}),
          ...(usesBackgroundMode ? { usesBackgroundMode } : {}),
          ...(promptCacheKeyExpr ? { promptCacheKeyExpr } : {}),
          ...(dynamicToolsFilter ? { dynamicToolsFilter } : {}),
          ...(verbosity ? { verbosity } : {}),
          ...(explicitCacheRetention ? { explicitCacheRetention } : {}),
          ...(serviceTierExpr ? { serviceTierExpr } : {}),
          ...(isOfflineWorker ? { isOfflineWorker } : {}),
          prompt,
          rawSnippet: optsText.slice(0, 260).replace(/\s+/g, " "),
        });
      }
    }

    ancestors.push(node);
    ts.forEachChild(node, visit);
    ancestors.pop();
  };

  visit(sf);
  return { callsites, unboundedToolHandlers };
}

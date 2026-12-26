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
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isParenthesizedExpression(node)) return literalNumber(node.expression);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return literalNumber(node.expression);
  }
  return undefined;
}

function getProp(obj: ts.ObjectLiteralExpression, names: string[]): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const pname = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : "";
      if (names.includes(pname)) return prop.initializer;
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      if (names.includes(prop.name.text)) return prop.name;
    }
  }
  return undefined;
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
  // Fast pre-filter: skip files unlikely to define prompt strings/functions
  if (!/prompt|instruction|system/i.test(text)) return [];
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKindFor(relPath));
  const defs: ExportedPromptDef[] = [];

  // Collect top-level string constants so array-joined builders like `[HARNESS, ORCHESTRATOR, tail].join(...)`
  // resolve true prefix sizes rather than treating `HARNESS` as a 7-char identifier.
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

  // Fast lexical skip: only parse files referencing any LLM SDK or tool pattern
  if (
    !/generateText|streamText|generateObject|streamObject|ToolLoopAgent|Experimental_Agent|completions\.create|responses\.create|messages\.create|messages\.stream|generateContent|embedMany|\btool\s*\(/.test(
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

  // Collect imported modules to guard against non-LLM function name collisions
  const importedModules = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      importedModules.add(stmt.moduleSpecifier.text);
    }
  }
  const hasVercelAiImport = Array.from(importedModules).some(
    (m) => m === "ai" || m.startsWith("@ai-sdk/"),
  );
  const fileUsesCodeMode =
    Array.from(importedModules).some((m) => m.includes("code-mode")) ||
    /\b(?:forCodeMode|createCodeTool|toolSearch|defer_loading|deferred\s*\()/i.test(sourceText);

  // Collect file-scoped const initializers for identifier resolution
  const constExprs = new Map<string, ts.Expression>();
  const localFunctions = new Map<string, ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression>();
  const collectDecls = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (!constExprs.has(node.name.text)) {
        constExprs.set(node.name.text, node.initializer);
      }
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
        localFunctions.set(node.name.text, node.initializer);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      localFunctions.set(node.name.text, node);
    }
    ts.forEachChild(node, collectDecls);
  };
  collectDecls(sf);

  const resolveExpr = (expr: ts.Expression | undefined, depth = 0): ts.Expression | undefined => {
    if (!expr || depth > 4) return expr;
    if (ts.isIdentifier(expr) && constExprs.has(expr.text)) {
      return resolveExpr(constExprs.get(expr.text), depth + 1);
    }
    if (ts.isParenthesizedExpression(expr)) return resolveExpr(expr.expression, depth + 1);
    if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
      return resolveExpr(expr.expression, depth + 1);
    }
    return expr;
  };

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
        // e.g. wrapModel(gateway.chat('openai/gpt-5'), 'assistant')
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
    if (!resolved) return undefined;
    return literalNumber(resolved);
  };

  const resolveString = (expr: ts.Expression | undefined): string | undefined => {
    const resolved = resolveExpr(expr);
    if (!resolved) return undefined;
    return literalString(resolved);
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
      // Check if local function returns a template string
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
      // Dynamic prompt builder with dynamic args (e.g., getPrompt({ tenantId, userId }))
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

  const callsites: CodeCallsite[] = [];
  const unboundedToolHandlers: UnboundedToolHandler[] = [];

  const classifyEnclosingLoop = (
    ancestors: ts.Node[],
  ): { insideLoop: boolean; loopKind?: CodeCallsite["loopKind"] } => {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const a = ancestors[i];
      if (ts.isForStatement(a) || ts.isForOfStatement(a) || ts.isForInStatement(a) || ts.isWhileStatement(a)) {
        const header = a.getText(sf).slice(0, 180);
        if (/\b(?:attempt|retry|retries|tries)\b/i.test(header)) {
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
      if (ts.isVariableDeclaration(a) && ts.isIdentifier(a.name)) return a.name.text;
    }
    return undefined;
  };

  const detectCallSdk = (
    node: ts.CallExpression | ts.NewExpression,
  ): { sdk: SdkKind; operation: string; optionsObj?: ts.ObjectLiteralExpression } | null => {
    if (ts.isNewExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? node.expression.text : "";
      if (VERCEL_AI_CLASSES.has(name) && hasVercelAiImport) {
        const arg0 = node.arguments?.[0];
        return {
          sdk: "vercel-ai-sdk",
          operation: name,
          optionsObj: arg0 && ts.isObjectLiteralExpression(arg0) ? arg0 : undefined,
        };
      }
      return null;
    }

    // Direct function calls: generateText(...), streamText(...), ...
    if (ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (VERCEL_AI_FUNCS.has(name) && hasVercelAiImport) {
        const arg0 = node.arguments[0];
        return {
          sdk: "vercel-ai-sdk",
          operation: name,
          optionsObj: arg0 && ts.isObjectLiteralExpression(arg0) ? arg0 : undefined,
        };
      }
      return null;
    }

    // Member expression calls
    if (ts.isPropertyAccessExpression(node.expression)) {
      const full = node.expression.getText(sf);
      const arg0 = node.arguments[0];
      const optionsObj = arg0 && ts.isObjectLiteralExpression(arg0) ? arg0 : undefined;

      if (/\.chat\.completions\.create$|\.beta\.chat\.completions\.parse$|\.responses\.create$/.test(full)) {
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
          Array.from(importedModules).some((m) => m.includes("genai") || m.includes("vertexai") || m.includes("generative-ai"))
        ) {
          return {
            sdk: "google-genai",
            operation: node.expression.name.text,
            optionsObj,
          };
        }
      }
    }
    return null;
  };

  const ancestors: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    // 1. Check tool() definitions with potentially unbounded outputs
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "tool" &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const obj = node.arguments[0];
      const execProp = getProp(obj, ["execute"]);
      if (execProp) {
        const execText = execProp.getText(sf);
        const hasTruncation = /\.slice\s*\(|\.substring\s*\(|truncate|maxLen|maxChars|limit\s*\(/i.test(execText);
        if (!hasTruncation) {
          let reason = "";
          const isInternalMutator = /writeFile|return\s+write\s*\(|\bwrite\s*\(\s*absolutePath/i.test(execText);
          if (/await\s+\w+\.text\s*\(\)/.test(execText)) {
            reason = "Returns raw HTTP response `.text()` without size truncation";
          } else if (/readFileSync|readFile\s*\(/.test(execText) && !isInternalMutator) {
            reason = "Returns full file content without line-range or byte cap";
          } else if (/SELECT\s+\*/i.test(execText)) {
            reason = "Executes `SELECT *` without column projection or row cap";
          }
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
    }

    // 2. Check LLM SDK callsites
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const detected = detectCallSdk(node);
      if (detected) {
        const opts = detected.optionsObj;
        const optsText = opts ? opts.getText(sf) : node.getText(sf);

        const modelInfo = opts ? resolveModelAndSurface(getProp(opts, ["model"])) : {};
        const maxTokensVal = opts
          ? resolveNumber(getProp(opts, ["maxOutputTokens", "maxTokens", "max_tokens", "max_completion_tokens"]))
          : undefined;
        const maxRetriesVal = opts ? resolveNumber(getProp(opts, ["maxRetries"])) : undefined;

        // Reasoning / thinking config
        const reasoningExpr = opts
          ? getProp(opts, ["reasoning", "reasoningEffort", "reasoning_effort"])
          : undefined;
        const reasoningEffort =
          resolveString(reasoningExpr) ??
          (/reasoningEffort:\s*['"]([^'"]+)['"]/.exec(optsText)?.[1] ?? undefined);
        const thinkingBudgetMatch = /budget_?[Tt]okens\s*:\s*(\d+)/.exec(optsText);
        const thinkingBudgetTokens = thinkingBudgetMatch ? Number(thinkingBudgetMatch[1]) : undefined;

        // Step limit (AI SDK maxSteps or stopWhen: isStepCount(N) / stepCountIs(N))
        let maxSteps = opts ? resolveNumber(getProp(opts, ["maxSteps"])) : undefined;
        if (maxSteps === undefined && opts) {
          const stopWhen = getProp(opts, ["stopWhen"]);
          if (stopWhen && ts.isCallExpression(stopWhen)) {
            maxSteps = resolveNumber(stopWhen.arguments[0]);
          }
        }

        // Telemetry & functionId extraction
        const telExpr = opts ? getProp(opts, ["telemetry", "experimental_telemetry"]) : undefined;
        let hasTelemetry = Boolean(telExpr) || /\btelemetry\s*:|\bexperimental_telemetry\s*:/.test(optsText);
        let functionId: string | undefined;
        let telemetryStripsMetadata = false;

        if (telExpr) {
          const tText = telExpr.getText(sf);
          const fnMatch = /functionId\s*:\s*['"`]([^'"`]+)['"`]/.exec(tText);
          if (fnMatch) functionId = fnMatch[1];
          else if (ts.isCallExpression(telExpr)) {
            // e.g. buildTelemetryOptions(usage, 'feature.chat')
            for (const a of telExpr.arguments) {
              const s = resolveString(a);
              if (s) {
                functionId = s;
                break;
              }
            }
          }
          if (/record(?:Inputs|Outputs)\s*:\s*false/.test(tText)) {
            telemetryStripsMetadata = true;
          }
        }
        // Also handle conditional spread telemetry helper calls (e.g. `...(usage ? { telemetry: makeTelemetry(usage, 'feature.chat') } : {})`)
        if (!functionId) {
          const spreadTel = /\b\w*[Tt]elemetry\w*\s*\([^,]+,\s*['"`]([^'"`]+)['"`]\)/.exec(optsText);
          if (spreadTel) {
            hasTelemetry = true;
            functionId = spreadTel[1];
          }
        }
        if (!hasTelemetry && /record(?:Inputs|Outputs)\s*:\s*false/.test(optsText)) {
          telemetryStripsMetadata = true;
        }
        if (!hasTelemetry && /providerOptions\s*:\s*\w*[Uu]sage\w*Options/.test(optsText)) {
          hasTelemetry = true;
        }

        // Cache control detection
        const hasCacheControl =
          /cache_?[Cc]ontrol|prompt_?cache_?retention|cachedContent/i.test(optsText);
        const cacheTtl: "5m" | "1h" | undefined = hasCacheControl
          ? /ttl['"]?\s*:\s*['"]1h['"]|ephemeral_1h/i.test(optsText)
            ? "1h"
            : "5m"
          : undefined;

        // Tool binding count & deferred/code-mode guard
        let boundToolCount = 0;
        const boundToolNames: string[] = [];
        const toolsExpr = opts ? getProp(opts, ["tools"]) : undefined;
        if (toolsExpr) {
          const resolvedTools = resolveExpr(toolsExpr);
          if (resolvedTools && ts.isObjectLiteralExpression(resolvedTools)) {
            for (const p of resolvedTools.properties) {
              if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
                boundToolCount += 1;
                if (ts.isIdentifier(p.name)) boundToolNames.push(p.name.text);
                else if (ts.isStringLiteral(p.name)) boundToolNames.push(p.name.text);
              } else if (ts.isSpreadAssignment(p)) {
                boundToolCount += 1;
              }
            }
          } else if (resolvedTools && ts.isArrayLiteralExpression(resolvedTools)) {
            boundToolCount = resolvedTools.elements.length;
          } else {
            // Dynamic tools object passed in (e.g. `tools` created by helper)
            boundToolCount = 1;
          }
        }

        const usesDeferredTools =
          fileUsesCodeMode || /toolSearch|deferred|defer_loading/i.test(optsText);
        const usesCodeMode =
          fileUsesCodeMode || /experimental_toolCallers|code-mode|createCodeTool/i.test(optsText);

        // Prompt / system instruction analysis
        const sysExpr = opts ? getProp(opts, ["instructions", "system", "systemInstruction"]) : undefined;
        const prompt = resolvePrompt(sysExpr, hasCacheControl);

        // Sliding window slice check in enclosing function
        const enclosingFnNode = [...ancestors]
          .reverse()
          .find((a) => ts.isFunctionDeclaration(a) || ts.isArrowFunction(a) || ts.isMethodDeclaration(a));
        const enclosingText = enclosingFnNode ? enclosingFnNode.getText(sf) : "";
        const hasSlidingHistorySlice =
          /(?:messages|history|turns)\s*\.\s*(?:slice\s*\(\s*-|shift\s*\(\s*\))/i.test(enclosingText);

        // Unbounded JSON.stringify payload directly in prompt
        const promptArgText = opts ? (getProp(opts, ["prompt", "messages"])?.getText(sf) ?? "") : "";
        const hasUnboundedToolPayload =
          /JSON\.stringify\s*\([^)]+\)/.test(promptArgText) && !/\.slice\s*\(|truncate/i.test(promptArgText);

        const hasStructuredOutput =
          detected.operation === "generateObject" ||
          detected.operation === "streamObject" ||
          detected.operation.includes("parse") ||
          /Output\.object|response_format|schema\s*:/i.test(optsText);

        const loop = classifyEnclosingLoop(ancestors);
        const line = lineOf(sf, node);

        callsites.push({
          id: `${relPath}:${line}`,
          file: relPath,
          line,
          language: langFor(relPath),
          sdk: detected.sdk,
          operation: detected.operation,
          enclosingFunction: findEnclosingFunctionName(ancestors),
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
          hasMaxTokens: maxTokensVal !== undefined || /max(?:Output)?Tokens|max_tokens/i.test(optsText),
          maxSteps,
          hasStepCap: maxSteps !== undefined || /stopWhen|maxSteps/i.test(optsText),
          maxRetries: maxRetriesVal,
          insideLoop: loop.insideLoop,
          loopKind: loop.loopKind,
          boundToolCount,
          boundToolNames,
          usesDeferredTools,
          usesCodeMode,
          hasUnboundedToolPayload,
          hasSlidingHistorySlice,
          hasStructuredOutput,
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

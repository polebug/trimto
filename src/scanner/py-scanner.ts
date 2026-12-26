import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CodeCallsite } from "../core/types.js";
import { analyzePromptText } from "./prompt-analyzer.js";
import type { UnboundedToolHandler } from "./ts-scanner.js";

export interface PyScanOutput {
  readonly mode: "ast" | "fallback" | "skipped";
  readonly callsites: CodeCallsite[];
  readonly unboundedToolHandlers: UnboundedToolHandler[];
}

interface RawPyCallsite extends Omit<CodeCallsite, "prompt"> {
  promptRaw?: string | null;
}

function findPyHelper(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../scripts/py_ast_scan.py"),
    resolve(here, "../../../scripts/py_ast_scan.py"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function fallbackScanPyFiles(
  files: Array<{ absPath: string; relPath: string }>,
): CodeCallsite[] {
  const out: CodeCallsite[] = [];
  const callRe =
    /(?:chat\.completions\.create|responses\.create|messages\.create|messages\.stream|generate_content|litellm\.completion|ChatOpenAI|ChatAnthropic)\s*\(/g;
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(f.absPath, "utf8");
    } catch {
      continue;
    }
    let m: RegExpExecArray | null;
    callRe.lastIndex = 0;
    while ((m = callRe.exec(text))) {
      const line = text.slice(0, m.index).split("\n").length;
      const snippet = text.slice(m.index, m.index + 240);
      const modelMatch = /model\s*=\s*['"]([^'"]+)['"]/.exec(snippet);
      out.push({
        id: `${f.relPath}:${line}`,
        file: f.relPath,
        line,
        language: "py",
        sdk: snippet.includes("messages.")
          ? "anthropic"
          : snippet.includes("generate_content")
            ? "google-genai"
            : snippet.includes("litellm")
              ? "litellm"
              : "openai",
        operation: m[0].replace(/\s*\($/, ""),
        modelId: modelMatch?.[1],
        hasTelemetry: /langfuse|posthog|otel|trace/i.test(text),
        telemetryStripsMetadata: false,
        hasCacheControl: /cache_control/i.test(snippet),
        hasMaxTokens: /max_tokens|max_output_tokens/i.test(snippet),
        hasStepCap: /max_steps|recursion_limit/i.test(snippet),
        insideLoop: false,
        boundToolCount: /tools\s*=/.test(snippet) ? 1 : 0,
        boundToolNames: [],
        usesDeferredTools: false,
        usesCodeMode: false,
        hasUnboundedToolPayload: false,
        hasSlidingHistorySlice: false,
        hasStructuredOutput: /response_format|parse/.test(snippet),
        rawSnippet: snippet.replace(/\s+/g, " "),
      });
    }
  }
  return out;
}

export function scanPythonFiles(
  files: Array<{ absPath: string; relPath: string }>,
): PyScanOutput {
  if (files.length === 0) {
    return { mode: "skipped", callsites: [], unboundedToolHandlers: [] };
  }

  const helper = findPyHelper();
  if (helper) {
    try {
      const stdout = execFileSync("python3", [helper], {
        input: JSON.stringify(files),
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        timeout: 20_000,
        stdio: ["pipe", "pipe", "ignore"],
      });
      const parsed = JSON.parse(stdout) as {
        callsites: RawPyCallsite[];
        unboundedToolHandlers: UnboundedToolHandler[];
      };
      const callsites: CodeCallsite[] = parsed.callsites.map((raw) => {
        const { promptRaw, ...rest } = raw;
        return {
          ...rest,
          modelId: rest.modelId ?? undefined,
          modelRawExpr: rest.modelRawExpr ?? undefined,
          enclosingFunction: rest.enclosingFunction ?? undefined,
          functionId: rest.functionId ?? undefined,
          cacheTtl: rest.cacheTtl ?? undefined,
          reasoningEffort: rest.reasoningEffort ?? undefined,
          thinkingBudgetTokens: rest.thinkingBudgetTokens ?? undefined,
          maxTokens: rest.maxTokens ?? undefined,
          maxSteps: rest.maxSteps ?? undefined,
          maxRetries: rest.maxRetries ?? undefined,
          loopKind: rest.loopKind ?? undefined,
          prompt:
            promptRaw && promptRaw.length >= 20
              ? analyzePromptText(promptRaw, {
                  sourceFile: rest.file,
                  sourceLine: rest.line,
                  hasExplicitCacheControl: rest.hasCacheControl,
                })
              : undefined,
        };
      });
      return {
        mode: "ast",
        callsites,
        unboundedToolHandlers: parsed.unboundedToolHandlers ?? [],
      };
    } catch {
      // Fall back to lightweight JS scanner if python3 is unavailable
    }
  }

  return {
    mode: "fallback",
    callsites: fallbackScanPyFiles(files),
    unboundedToolHandlers: [],
  };
}

import { resolveModelPrice, tokensToMicroUsd } from "../core/pricing.js";
import { type Finding, known, unavailable } from "../core/types.js";
import type { DetectorContext } from "./correlate.js";

const AVG_TOKENS_PER_TOOL_SCHEMA = 180;

export function detectToolAndPromptBloat(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const events = g.pricedEvents;
    const hasTraces = events.length > 0;

    // ── D3.1 Eager Binding of Large / Unused Toolsets (Exempts deferred toolSearch / Code Mode!) ──
    if (cs && cs.boundToolCount >= 12 && !cs.usesDeferredTools && !cs.usesCodeMode) {
      const calledSet = new Set<string>();
      for (const te of g.toolEvents) calledSet.add(te.toolName);
      for (const pe of events) {
        for (const tn of pe.event.toolCallNames ?? []) calledSet.add(tn);
      }

      const namedBound = cs.boundToolNames;
      const unusedNamed =
        hasTraces && calledSet.size > 0 && namedBound.length > 0
          ? namedBound.filter((n) => !calledSet.has(n))
          : [];
      const unusedCount = unusedNamed.length > 0 ? unusedNamed.length : Math.round(cs.boundToolCount * 0.6);
      const estTokensPerCall = unusedCount * AVG_TOKENS_PER_TOOL_SCHEMA;

      let baseMicro: number | null = null;
      if (hasTraces) {
        const rule = events[0]?.priced.rule ?? (cs.modelId ? resolveModelPrice(ctx.catalog, cs.modelId) : null);
        if (rule) {
          const totalInput = events.reduce((s, e) => s + e.event.totalInputTokens, 0);
          const cacheRead = events.reduce((s, e) => s + e.event.cacheReadTokens, 0);
          const hitRatio = totalInput > 0 ? cacheRead / totalInput : 0.5;
          const blendedInRate = rule.cacheReadPerMTok * hitRatio + rule.inputPerMTok * (1 - hitRatio);
          baseMicro = tokensToMicroUsd(estTokensPerCall * events.length, blendedInRate);
        }
      }

      findings.push({
        id: `d3-eager-tool-bloat-${g.featureKey}`,
        rootKey: "eager_tool_schema_bloat",
        category: "D3_TOOLS_PROMPTS",
        severity: cs.boundToolCount >= 25 || (baseMicro ?? 0) >= 10_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title:
          unusedNamed.length > 0
            ? `${unusedNamed.length}/${cs.boundToolCount} eagerly bound tools had 0 calls (no deferred tool search)`
            : `${cs.boundToolCount} tools eagerly bound on every request without deferred loading / tool search`,
        currentSpendMicroUsd: baseMicro !== null && baseMicro > 0 ? known(baseMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange:
            baseMicro !== null && baseMicro > 0
              ? known([Math.round(baseMicro * 0.5), Math.round(baseMicro * 0.85)])
              : unavailable("static_only"),
          tokensRange: hasTraces
            ? known([Math.round(estTokensPerCall * events.length * 0.5), Math.round(estTokensPerCall * events.length * 0.85)])
            : unavailable("static_only"),
          confidence: unusedNamed.length > 0 ? "high" : "medium",
          requiresBenchVerification: false,
          formula: "unusedTools × 180 tok/schema × windowCalls × blendedInputRate × [0.5, 0.85]",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [
          `${cs.file}:${cs.line} (${cs.boundToolCount} eager tools, deferred=false, codeMode=false)`,
          ...(unusedNamed.length > 0 ? [`Unused tools: ${unusedNamed.slice(0, 6).join(", ")}`] : []),
        ],
        remediation: {
          summary: "Switch secondary tools to deferred Tool Search (`toolSearch()` / `defer_loading`) or route multi-step tool calls through Code Mode.",
          steps: [
            "Keep only core high-frequency tools eagerly bound; mark remaining tools `deferred` behind a `find_tools` search tool",
            "Remove tools with 0 calls in the observation window from this workflow's toolset",
            "Tighten verbose Zod `.describe()` strings on remaining eager schemas",
          ],
        },
      });
    }

    // ── D3.2 Oversized / Duplicated Static System Prompts (Benchmark Track) ──
    const prompt = cs?.prompt;
    if (cs && prompt && (prompt.estimatedBytes >= 14_000 || prompt.duplicateBlockTokens >= 200)) {
      const offloadTokens =
        prompt.duplicateBlockTokens >= 200
          ? prompt.duplicateBlockTokens
          : prompt.largeSections.reduce((s, sec) => s + sec.estimatedTokens, 0) || Math.round(prompt.estimatedTokens * 0.35);
      let baseMicro: number | null = null;
      if (hasTraces) {
        const rule = events[0]?.priced.rule ?? (cs.modelId ? resolveModelPrice(ctx.catalog, cs.modelId) : null);
        if (rule) {
          const totalInput = events.reduce((s, e) => s + e.event.totalInputTokens, 0);
          const cacheRead = events.reduce((s, e) => s + e.event.cacheReadTokens, 0);
          const hitRatio = totalInput > 0 ? cacheRead / totalInput : 0.7;
          const blendedRate = rule.cacheReadPerMTok * hitRatio + rule.inputPerMTok * (1 - hitRatio);
          baseMicro = tokensToMicroUsd(offloadTokens * events.length, blendedRate);
        }
      }

      findings.push({
        id: `d3-heavy-prompt-${g.featureKey}`,
        rootKey: "oversized_static_prompt",
        category: "D3_TOOLS_PROMPTS",
        severity: (baseMicro ?? 0) >= 15_000_000 ? "medium" : "low",
        featureKey: g.featureKey,
        title:
          prompt.duplicateBlockTokens >= 200
            ? `System prompt (${(prompt.estimatedBytes / 1024).toFixed(1)} KB) contains ~${prompt.duplicateBlockTokens.toLocaleString("en-US")} duplicated tokens`
            : `Large static system prompt (${(prompt.estimatedBytes / 1024).toFixed(1)} KB, ~${prompt.estimatedTokens.toLocaleString("en-US")} tok) loaded on every call`,
        currentSpendMicroUsd: baseMicro !== null && baseMicro > 0 ? known(baseMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange:
            baseMicro !== null && baseMicro > 0
              ? known([Math.round(baseMicro * 0.4), Math.round(baseMicro * 0.75)])
              : unavailable("static_only"),
          tokensRange: hasTraces
            ? known([Math.round(offloadTokens * events.length * 0.4), Math.round(offloadTokens * events.length * 0.75)])
            : unavailable("static_only"),
          confidence: "low",
          requiresBenchVerification: true,
          formula: "offloadablePromptTokens × windowCalls × blendedInputRate × [0.4, 0.75]",
        },
        codeRefs: [
          {
            file: prompt.sourceFile ?? cs.file,
            line: prompt.sourceLine ?? cs.line,
            symbol: cs.enclosingFunction,
          },
        ],
        traceEvidenceRefs: [
          ...(prompt.largeSections.length > 0
            ? prompt.largeSections.slice(0, 3).map(
                (s) => `${prompt.sourceFile ?? cs.file}:L${s.startLine}-L${s.endLine} "${s.heading}" (${(s.bytes / 1024).toFixed(1)} KB)`,
              )
            : [`${prompt.sourceFile ?? cs.file}:${prompt.sourceLine ?? cs.line} (${(prompt.estimatedBytes / 1024).toFixed(1)} KB)`]),
        ],
        remediation: {
          summary: "Offload rare workflow sections into on-demand skills/tools and verify adherence with `trimto bench` before trimming guardrails.",
          steps: [
            "Check ROI vs total spend first—skip trimming small prompts that represent <1% of spend",
            "Move rarely-triggered reference guides into on-demand skills or RAG lookups",
            "Verify zero adherence regressions via `trimto bench` on representative + edge-case inputs",
          ],
          benchHint: "Compare baseline vs trimmed system prompt on `trimto bench`",
        },
      });
    }
  }

  return findings;
}

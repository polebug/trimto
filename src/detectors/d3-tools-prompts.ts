import { resolveModelPrice, tokensToMicroUsd } from "../core/pricing.js";
import { type Finding, known, unavailable } from "../core/types.js";
import { type DetectorContext, isCashEvent } from "./correlate.js";

const AVG_TOKENS_PER_TOOL_SCHEMA = 180;

export function detectToolAndPromptBloat(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const cashEvents = g.pricedEvents.filter(isCashEvent);
    const hasTraces = cashEvents.length > 0;

    // ── L1-03: Dynamic Tool Array Mutation in `prepareStep` (Manus Mask, Don't Remove!) ──
    if (cs?.dynamicToolsFilter) {
      findings.push({
        id: `l1-03-mask-dont-remove-${g.featureKey}`,
        ruleId: "L1-03",
        rootKey: "dynamic_tool_masking",
        uxLevel: "L1",
        economicEvidence: "A",
        category: "D3_TOOLS_PROMPTS",
        severity: "medium",
        featureKey: g.featureKey,
        title: `\`prepareStep\` dynamically mutates \`tools\` definitions instead of keeping schemas fixed with \`activeTools\` / \`allowed_tools\``,
        currentSpendMicroUsd: unavailable("static_only"),
        addressableSpendMicroUsd: unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable("static_only"),
          tokensRange: unavailable("static_only"),
          confidence: "medium",
          requiresBenchVerification: true,
          formula: "addressable_prefix_cache_invalidation_pool (verify provider cache behavior via replay)",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [`${cs.file}:${cs.line} (prepareStep mutates tools list)`],
        falsePositiveGuards: [
          "Must enforce authorization independently on the server; never expose unauthorized tool definitions",
        ],
        remediation: {
          summary: "Keep tool definitions stable in the cached prefix and mask allowed tools via provider-supported `allowed_tools` / `activeTools`.",
          steps: [
            "Register a fixed, deterministically sorted tool catalog in the cached prefix",
            "Restrict per-step tool availability via `activeTools` / `tool_choice.allowed_tools` and verify cache preservation on your provider",
          ],
        },
      });
    }

    // ── L1-04: Eager Binding of Large / Unused Toolsets (MCP Tool Search / `defer_loading`) ──
    // CRITICAL BUG FIX: When all 12+ bound tools ARE called in traces (`unusedNamed.length === 0`),
    // NEVER fall back to `Math.round(boundToolCount * 0.6)` fake unused tools!
    if (cs && cs.boundToolCount >= 12 && !cs.usesDeferredTools && !cs.usesCodeMode) {
      const calledSet = new Set<string>();
      for (const te of g.toolEvents) calledSet.add(te.toolName);
      for (const pe of cashEvents) {
        for (const tn of pe.event.toolCallNames ?? []) calledSet.add(tn);
      }

      const namedBound = cs.boundToolNames;
      const hasObservedToolUsage = hasTraces && calledSet.size > 0 && namedBound.length > 0;
      const unusedNamed = hasObservedToolUsage
        ? namedBound.filter((n) => !calledSet.has(n))
        : [];

      // If traces prove EVERY bound tool was actually used, unused count is 0 -> do NOT emit false unused-tool bloat!
      if (hasObservedToolUsage && unusedNamed.length === 0) {
        continue;
      }

      const unusedCount = hasObservedToolUsage ? unusedNamed.length : cs.boundToolCount;
      const estTokensPerCall = unusedCount * AVG_TOKENS_PER_TOOL_SCHEMA;

      let addressableMicro: number | null = null;
      if (hasTraces) {
        const rule = cashEvents[0]?.priced.rule ?? (cs.modelId ? resolveModelPrice(ctx.catalog, cs.modelId) : null);
        if (rule) {
          const totalInput = cashEvents.reduce((s, e) => s + e.event.totalInputTokens, 0);
          const cacheRead = cashEvents.reduce((s, e) => s + e.event.cacheReadTokens, 0);
          const hitRatio = totalInput > 0 ? cacheRead / totalInput : 0.5;
          const blendedInRate = rule.cacheReadPerMTok * hitRatio + rule.inputPerMTok * (1 - hitRatio);
          addressableMicro = tokensToMicroUsd(estTokensPerCall * cashEvents.length, blendedInRate);
        }
      }

      findings.push({
        id: `l1-04-eager-tool-bloat-${g.featureKey}`,
        ruleId: "L1-04",
        rootKey: "eager_tool_schema_bloat",
        uxLevel: "L1",
        economicEvidence: "A",
        category: "D3_TOOLS_PROMPTS",
        severity: cs.boundToolCount >= 25 || (addressableMicro ?? 0) >= 10_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: hasObservedToolUsage
          ? `${unusedNamed.length}/${cs.boundToolCount} eagerly bound tools had 0 calls (no deferred tool search)`
          : `${cs.boundToolCount} tools eagerly bound on every request without deferred loading / tool search`,
        currentSpendMicroUsd: addressableMicro !== null && addressableMicro > 0 ? known(addressableMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: addressableMicro !== null && addressableMicro > 0 ? known(addressableMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(addressableMicro ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("addressable_spend_only"),
          confidence: hasObservedToolUsage ? "high" : "medium",
          requiresBenchVerification: true,
          formula: "addressable_tool_schema_spend (verify MCP Tool Search / defer_loading net of search turns via bench)",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [
          `${cs.file}:${cs.line} (${cs.boundToolCount} eager tools, deferred=false, codeMode=false)`,
          ...(unusedNamed.length > 0 ? [`Unused tools: ${unusedNamed.slice(0, 6).join(", ")}`] : []),
        ],
        falsePositiveGuards: [
          "Suppressed when runtime traces show all bound tools are actively called (0 unused)",
          "Exempts callsites already using `defer_loading`, `toolSearch()`, or Code Mode",
        ],
        remediation: {
          summary:
            "Move low-frequency tools behind deferred Tool Search (`defer_loading` / `toolSearch()`) or Code Mode, and verify discovery accuracy & net turns via `trimto bench`.",
          steps: [
            "Keep core high-frequency & error-recovery tools eagerly bound; mark secondary tools deferred",
            "Remove tools with 0 calls in the observation window from this workflow's toolset",
            "Verify tool discovery recall and net Cost/Pass (accounting for search turns) with `trimto bench`",
          ],
          benchHint: "Compare eager toolset vs deferred Tool Search on `trimto bench`",
        },
      });
    }

    // ── L1-09: Monolithic Static Prompt / Skill Splitting (Addressable Spend Pool ONLY!) ──
    const prompt = cs?.prompt;
    if (cs && prompt && (prompt.estimatedBytes >= 14_000 || prompt.duplicateBlockTokens >= 200)) {
      const offloadTokens =
        prompt.duplicateBlockTokens >= 200
          ? prompt.duplicateBlockTokens
          : prompt.largeSections.reduce((s, sec) => s + sec.estimatedTokens, 0) || Math.round(prompt.estimatedTokens * 0.35);
      let addressableMicro: number | null = null;
      if (hasTraces) {
        const rule = cashEvents[0]?.priced.rule ?? (cs.modelId ? resolveModelPrice(ctx.catalog, cs.modelId) : null);
        if (rule) {
          const totalInput = cashEvents.reduce((s, e) => s + e.event.totalInputTokens, 0);
          const cacheRead = cashEvents.reduce((s, e) => s + e.event.cacheReadTokens, 0);
          const hitRatio = totalInput > 0 ? cacheRead / totalInput : 0.7;
          const blendedRate = rule.cacheReadPerMTok * hitRatio + rule.inputPerMTok * (1 - hitRatio);
          addressableMicro = tokensToMicroUsd(offloadTokens * cashEvents.length, blendedRate);
        }
      }

      findings.push({
        id: `l1-09-monolithic-prompt-${g.featureKey}`,
        ruleId: "L1-09",
        rootKey: "oversized_static_prompt",
        uxLevel: "L1",
        economicEvidence: "A",
        category: "D3_TOOLS_PROMPTS",
        severity: (addressableMicro ?? 0) >= 15_000_000 ? "medium" : "low",
        featureKey: g.featureKey,
        title:
          prompt.duplicateBlockTokens >= 200
            ? `System prompt (${(prompt.estimatedBytes / 1024).toFixed(1)} KB) contains ~${prompt.duplicateBlockTokens.toLocaleString("en-US")} duplicated tokens`
            : `Monolithic static system prompt (${(prompt.estimatedBytes / 1024).toFixed(1)} KB, ~${prompt.estimatedTokens.toLocaleString("en-US")} tok) loaded on every call`,
        currentSpendMicroUsd: addressableMicro !== null && addressableMicro > 0 ? known(addressableMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: addressableMicro !== null && addressableMicro > 0 ? known(addressableMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(addressableMicro ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("addressable_spend_only"),
          confidence: "low",
          requiresBenchVerification: true,
          formula: "addressable_prompt_section_spend (verify progressive skill disclosure net of load turns via bench)",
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
          summary: "Split multi-workflow prompts into progressive on-demand skills while keeping core safety & policy rules permanently loaded.",
          steps: [
            "Check ROI vs total spend first—well-cached static prompts often represent <1% of billed spend",
            "Split independent workflow guides into indexed skills loaded only when triggered",
            "Verify zero adherence regressions and net Cost/Pass via `trimto bench`",
          ],
          benchHint: "Compare monolithic prompt vs progressive skill loading on `trimto bench`",
        },
      });
    }
  }

  return findings;
}

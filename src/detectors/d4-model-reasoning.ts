import { resolveModelPrice } from "../core/pricing.js";
import { type Finding, known, unavailable } from "../core/types.js";
import { type DetectorContext, medianNumber } from "./correlate.js";

const SCOPED_TASK_RE =
  /\b(?:classif|label|tag|extract|translat|summar|route|router|title|format|triage|parse|categoriz|sentiment|moderation|filter|score|rank|intent|subagent|research|scout)\b/i;

export function detectModelAndReasoningWaste(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const events = g.pricedEvents;
    const hasTraces = events.length > 0;

    // ── D4.1 Flagship Model Routing on Scoped / Routine Tasks (ALWAYS Bench Track!) ──
    const flagshipEvents = events.filter((pe) => pe.priced.rule?.tier === "flagship");
    const flagshipShare = hasTraces ? flagshipEvents.length / events.length : 0;
    const flagshipSpendMicro = flagshipEvents.reduce(
      (s, pe) => s + (pe.priced.costMicroUsd.kind === "known" ? pe.priced.costMicroUsd.value : 0),
      0,
    );

    const staticRule = cs?.modelId ? resolveModelPrice(ctx.catalog, cs.modelId) : null;
    const runtimeRule = flagshipEvents[0]?.priced.rule ?? null;
    const activeRule = runtimeRule ?? staticRule;

    const looksScopedStatically =
      Boolean(cs) &&
      (SCOPED_TASK_RE.test(
        `${cs!.file} ${cs!.enclosingFunction ?? ""} ${cs!.functionId ?? ""} ${cs!.surface ?? ""}`,
      ) ||
        (cs!.hasStructuredOutput && cs!.boundToolCount === 0));

    const medianOut = hasTraces ? medianNumber(events.map((e) => e.event.outputTokens)) : 0;
    const midEvents = events.filter((pe) => pe.priced.rule?.tier === "mid" || pe.priced.rule?.tier === "light");

    // Current-State Recency Guard: avoid recommending a model migration that already shipped
    // mid-window (e.g., 14d history still has 65% flagship, but last 48h is already <5% flagship).
    let alreadyMigratedRecently = false;
    if (hasTraces && flagshipEvents.length > 0) {
      let maxTs = 0;
      for (const pe of events) {
        if (pe.event.timestampMs > maxTs) maxTs = pe.event.timestampMs;
      }
      const recentCutoff = maxTs - 48 * 3_600_000;
      const recentEvs = events.filter((pe) => pe.event.timestampMs >= recentCutoff);
      if (recentEvs.length >= 20) {
        const recentFlagship = recentEvs.filter((pe) => pe.priced.rule?.tier === "flagship").length;
        const recentFlagshipShare = recentFlagship / recentEvs.length;
        if (recentFlagshipShare < 0.05) {
          alreadyMigratedRecently = true;
        }
      }
    }

    const looksSimpleInTraces =
      hasTraces &&
      !alreadyMigratedRecently &&
      flagshipEvents.length >= 15 &&
      ((flagshipShare >= 0.85 && (flagshipSpendMicro >= 5_000_000 || medianOut <= 600)) ||
        (flagshipShare >= 0.5 && flagshipSpendMicro >= 50_000_000));

    if ((staticRule?.tier === "flagship" && looksScopedStatically && !alreadyMigratedRecently) || looksSimpleInTraces) {
      const liveMidModel = midEvents[0]?.event.modelId;
      const midTarget = liveMidModel ?? activeRule?.suggestedMidTier ?? "mid-tier model";
      const midRule = resolveModelPrice(ctx.catalog, midTarget);
      const priceDropRatio =
        activeRule && midRule && activeRule.inputPerMTok > 0
          ? Math.min(0.85, Math.max(0.25, 1 - midRule.inputPerMTok / activeRule.inputPerMTok))
          : 0.55;

      const ceilLo = Math.round(flagshipSpendMicro * priceDropRatio * 0.45);
      const ceilHi = Math.round(flagshipSpendMicro * priceDropRatio * 0.85);
      const flagshipModelName = flagshipEvents[0]?.event.modelId ?? cs?.modelId ?? "flagship";
      const liveSplitNote =
        midEvents.length >= 10 && liveMidModel
          ? `; ${midEvents.length.toLocaleString("en-US")} calls already run on ${liveMidModel}`
          : "";

      findings.push({
        id: `d4-flagship-routing-${g.featureKey}`,
        rootKey: "flagship_model_overprovisioning",
        category: "D4_MODEL_REASONING",
        severity: flagshipSpendMicro >= 25_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: hasTraces
          ? `${(flagshipShare * 100).toFixed(0)}% of calls (${flagshipEvents.length}) ran on flagship \`${flagshipModelName}\` (median ${Math.round(medianOut)} out-tok)`
          : `Flagship model \`${flagshipModelName}\` hardcoded on scoped task (\`${cs?.enclosingFunction ?? g.featureKey}\`)`,
        currentSpendMicroUsd: flagshipSpendMicro > 0 ? known(flagshipSpendMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: flagshipSpendMicro > 0 ? known([ceilLo, ceilHi]) : unavailable("static_only"),
          tokensRange: known([0, 0]),
          confidence: "low",
          requiresBenchVerification: true,
          formula: `flagshipSpend × (1 − midPrice/flagshipPrice=${priceDropRatio.toFixed(2)}) × [0.45, 0.85]`,
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: [
          ...(hasTraces
            ? [
                `${g.featureKey} (${flagshipEvents.length.toLocaleString("en-US")}/${events.length.toLocaleString("en-US")} calls on ${flagshipModelName}, median ${Math.round(medianOut)} out-tok${liveSplitNote})`,
              ]
            : []),
          ...(cs ? [`${cs.file}:${cs.line} (model=${cs.modelId ?? cs.modelRawExpr ?? "flagship"})`] : []),
        ],
        remediation: {
          summary: `Benchmark routing \`${g.featureKey}\` from \`${flagshipModelName}\` to \`${midTarget}\` using \`trimto bench\` before changing defaults.`,
          steps: [
            `Collect 10–30 representative + edge-case replay inputs for \`${g.featureKey}\` into \`cases.jsonl\``,
            `Run \`trimto bench\` comparing \`${flagshipModelName}\` vs \`${midTarget}\` on pass rate, latency, and Cost/Passed-Case`,
            "Promote mid-tier only if verdict is `IMPROVED` with zero critical-case regressions",
          ],
          benchHint: `trimto bench: compare ${flagshipModelName} vs ${midTarget}`,
        },
      });
    }

    // ── D4.2 Excessive Reasoning / Thinking Budget (ALWAYS Bench Track!) ──
    const highReasoningStatic =
      cs &&
      ((cs.reasoningEffort && /^(high|xhigh|max)$/i.test(cs.reasoningEffort)) ||
        (cs.thinkingBudgetTokens !== undefined && cs.thinkingBudgetTokens >= 8000));

    const totalOutTok = events.reduce((s, e) => s + e.event.outputTokens, 0);
    const totalReasonTok = events.reduce((s, e) => s + e.event.reasoningTokens, 0);
    const nonReasonOut = Math.max(1, totalOutTok - totalReasonTok);
    const reasonRatio = totalReasonTok > 0 ? totalReasonTok / nonReasonOut : 0;
    const outputSpendMicro = events.reduce((s, e) => s + e.priced.buckets.output, 0);
    const reasonShareOfOut = totalOutTok > 0 ? Math.min(1, totalReasonTok / totalOutTok) : 0;
    const estReasonSpendMicro = Math.round(outputSpendMicro * reasonShareOfOut);

    const highReasoningRuntime =
      hasTraces && events.length >= 10 && totalReasonTok > 0 && reasonRatio >= 3.0 && estReasonSpendMicro >= 1_000_000;

    if (highReasoningRuntime || (highReasoningStatic && (cs.boundToolCount > 0 || looksScopedStatically))) {
      findings.push({
        id: `d4-reasoning-budget-${g.featureKey}`,
        rootKey: "excessive_reasoning_budget",
        category: "D4_MODEL_REASONING",
        severity: estReasonSpendMicro >= 15_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: highReasoningRuntime
          ? `Reasoning tokens are ${reasonRatio.toFixed(1)}× visible output (${(reasonShareOfOut * 100).toFixed(0)}% of output spend)`
          : `High reasoning effort (\`${cs?.reasoningEffort ?? `${cs?.thinkingBudgetTokens} tok`}\`) enabled on every turn${cs?.boundToolCount ? " inside a multi-step tool loop" : ""}`,
        currentSpendMicroUsd: estReasonSpendMicro > 0 ? known(estReasonSpendMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange:
            estReasonSpendMicro > 0
              ? known([Math.round(estReasonSpendMicro * 0.35), Math.round(estReasonSpendMicro * 0.65)])
              : unavailable("static_only"),
          tokensRange:
            totalReasonTok > 0
              ? known([Math.round(totalReasonTok * 0.35), Math.round(totalReasonTok * 0.65)])
              : unavailable("static_only"),
          confidence: "low",
          requiresBenchVerification: true,
          formula: "reasoningOutputSpend × [0.35, 0.65]",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: [
          ...(highReasoningRuntime
            ? [`${g.featureKey} (reasoning=${Math.round(totalReasonTok / 1000)}k vs visible=${Math.round(nonReasonOut / 1000)}k, ${reasonRatio.toFixed(1)}×)`]
            : []),
          ...(cs ? [`${cs.file}:${cs.line} (reasoning=${cs.reasoningEffort ?? cs.thinkingBudgetTokens})`] : []),
        ],
        remediation: {
          summary: "Test lowering `reasoning` / `reasoningEffort` from `high` to `medium` or `low` on routine/tool-glue turns via `trimto bench`.",
          steps: [
            "Benchmark `reasoning: 'medium'` vs `'high'` on real replay cases using `trimto bench`",
            "Reserve high reasoning budgets strictly for planning/architecture turns rather than routine tool formatting",
          ],
          benchHint: `trimto bench: compare reasoning=${cs?.reasoningEffort ?? "high"} vs medium/low`,
        },
      });
    }
  }

  return findings;
}

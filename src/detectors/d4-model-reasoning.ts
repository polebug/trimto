import { resolveModelPrice } from "../core/pricing.js";
import { type Finding, known, unavailable } from "../core/types.js";
import {
  type DetectorContext,
  cashCostOf,
  isCashEvent,
  medianNumber,
  selectSteadyStateEvents,
} from "./correlate.js";

const SCOPED_TASK_RE =
  /\b(?:classif|label|tag|extract|translat|summar|route|router|title|format|triage|parse|categoriz|sentiment|moderation|filter|score|rank|intent|subagent|research|scout)\b/i;

export function detectModelAndReasoningWaste(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const cashEvents = g.pricedEvents.filter(isCashEvent);
    const hasTraces = cashEvents.length > 0;

    // ── L2-01: Flagship Model Downgrade Candidate (STRICTLY L2, Addressable Spend Pool ONLY!) ──
    const flagshipEvents = cashEvents.filter((pe) => pe.priced.rule?.tier === "flagship");
    const flagshipShare = hasTraces ? flagshipEvents.length / cashEvents.length : 0;
    const flagshipSpendMicro = flagshipEvents.reduce((s, pe) => s + cashCostOf(pe), 0);

    const staticRule = cs?.modelId ? resolveModelPrice(ctx.catalog, cs.modelId) : null;
    const runtimeRule = flagshipEvents[0]?.priced.rule ?? null;
    const activeRule = runtimeRule ?? staticRule;

    const looksScopedStatically =
      Boolean(cs) &&
      (SCOPED_TASK_RE.test(
        `${cs!.file} ${cs!.enclosingFunction ?? ""} ${cs!.functionId ?? ""} ${cs!.surface ?? ""}`,
      ) ||
        (cs!.hasStructuredOutput && cs!.boundToolCount === 0));

    const medianOut = hasTraces ? medianNumber(cashEvents.map((e) => e.event.outputTokens)) : 0;
    const midEvents = cashEvents.filter((pe) => pe.priced.rule?.tier === "mid" || pe.priced.rule?.tier === "light");

    // Current-State / Deployment Recency Guard: suppress stale historical alerts when latest deployment
    // or latest 48h traffic has already migrated off flagship (<5% flagship).
    let alreadyMigratedRecently = false;
    if (hasTraces && flagshipEvents.length > 0) {
      const { recentEvents, usedDeploymentFilter } = selectSteadyStateEvents(cashEvents, 48);
      if (recentEvents.length >= (usedDeploymentFilter ? 5 : 20)) {
        const recentFlagship = recentEvents.filter((pe) => pe.priced.rule?.tier === "flagship").length;
        if (recentFlagship / recentEvents.length < 0.05) {
          alreadyMigratedRecently = true;
        }
      }
    }

    const looksSimpleInTraces =
      hasTraces &&
      !alreadyMigratedRecently &&
      flagshipEvents.length >= 15 &&
      flagshipSpendMicro > 0 &&
      ((flagshipShare >= 0.85 && (flagshipSpendMicro >= 5_000_000 || medianOut <= 600)) ||
        (flagshipShare >= 0.5 && flagshipSpendMicro >= 50_000_000));

    if ((staticRule?.tier === "flagship" && looksScopedStatically && !alreadyMigratedRecently) || looksSimpleInTraces) {
      const liveMidModel = midEvents[0]?.event.modelId;
      const midTarget = liveMidModel ?? activeRule?.suggestedMidTier ?? "mid-tier model";
      const flagshipModelName = flagshipEvents[0]?.event.modelId ?? cs?.modelId ?? "flagship";
      const liveSplitNote =
        midEvents.length >= 10 && liveMidModel
          ? `; ${midEvents.length.toLocaleString("en-US")} calls already run on ${liveMidModel}`
          : "";

      findings.push({
        id: `l2-01-flagship-routing-${g.featureKey}`,
        ruleId: "L2-01",
        rootKey: "flagship_model_overprovisioning",
        uxLevel: "L2",
        economicEvidence: "A",
        category: "D4_MODEL_REASONING",
        severity: flagshipSpendMicro >= 25_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: hasTraces
          ? `${(flagshipShare * 100).toFixed(0)}% of pay-as-you-go calls (${flagshipEvents.length}) ran on flagship \`${flagshipModelName}\` (median ${Math.round(medianOut)} out-tok)`
          : `Flagship model \`${flagshipModelName}\` hardcoded on scoped task (\`${cs?.enclosingFunction ?? g.featureKey}\`)`,
        currentSpendMicroUsd: flagshipSpendMicro > 0 ? known(flagshipSpendMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: flagshipSpendMicro > 0 ? known(flagshipSpendMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(flagshipSpendMicro > 0 ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("addressable_spend_only"),
          confidence: "low",
          requiresBenchVerification: true,
          formula: "addressable_flagship_cash_spend (verify Cost-per-Passed-Task delta via paired trimto bench)",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: [
          ...(hasTraces
            ? [
                `${g.featureKey} (${flagshipEvents.length.toLocaleString("en-US")}/${cashEvents.length.toLocaleString("en-US")} cash calls on ${flagshipModelName}, median ${Math.round(medianOut)} out-tok${liveSplitNote})`,
              ]
            : []),
          ...(cs ? [`${cs.file}:${cs.line} (model=${cs.modelId ?? cs.modelRawExpr ?? "flagship"})`] : []),
        ],
        qualityRisks: [
          "Downgrading from flagship can reduce reasoning depth, tool selection accuracy, edge-case robustness, and safety adherence",
          "Weaker models that take more turns or trigger user retries can increase real Cost per Successful Task (CPP)",
        ],
        falsePositiveGuards: [
          "Excludes $0 fixed-quota subscription calls from cash spend pools",
          "Suppressed automatically if latest deployment or latest 48h traffic already migrated (<5% flagship)",
          "Ranked strictly in L2 (below all L0/L1 lossless fixes) and displays Addressable Spend Pool only until bench passes",
        ],
        remediation: {
          summary: `Run paired \`trimto bench\` on real cases comparing \`${flagshipModelName}\` vs \`${midTarget}\` (CPP + critical-case hard veto) before changing defaults.`,
          steps: [
            `Collect 10–30 representative + critical edge-case replay inputs for \`${g.featureKey}\` into \`.trimto/cases.jsonl\``,
            `Run \`trimto bench\` comparing \`${flagshipModelName}\` vs \`${midTarget}\` on pass rate, latency, and Cost per Successful Task`,
            "Promote mid-tier only if verdict is `IMPROVED` with zero critical-case regressions",
          ],
          benchHint: `trimto bench: compare ${flagshipModelName} vs ${midTarget}`,
        },
      });
    }

    // ── L2-03 / L2-04 / L2-05: Reasoning / Thinking Budget Reduction (STRICTLY L2, Addressable Pool ONLY!) ──
    const highReasoningStatic =
      cs &&
      ((cs.reasoningEffort && /^(high|xhigh|max)$/i.test(cs.reasoningEffort)) ||
        (cs.thinkingBudgetTokens !== undefined && cs.thinkingBudgetTokens >= 8000));

    const totalOutTok = cashEvents.reduce((s, e) => s + e.event.outputTokens, 0);
    const totalReasonTok = cashEvents.reduce((s, e) => s + e.event.reasoningTokens, 0);
    const nonReasonOut = Math.max(1, totalOutTok - totalReasonTok);
    const reasonRatio = totalReasonTok > 0 ? totalReasonTok / nonReasonOut : 0;
    const outputSpendMicro = cashEvents.reduce((s, e) => s + e.priced.buckets.output, 0);
    const reasonShareOfOut = totalOutTok > 0 ? Math.min(1, totalReasonTok / totalOutTok) : 0;
    const estReasonSpendMicro = Math.round(outputSpendMicro * reasonShareOfOut);

    const highReasoningRuntime =
      hasTraces && cashEvents.length >= 10 && totalReasonTok > 0 && reasonRatio >= 3.0 && estReasonSpendMicro >= 1_000_000;

    if (highReasoningRuntime || (highReasoningStatic && (cs.boundToolCount > 0 || looksScopedStatically))) {
      const provider = (cashEvents[0]?.event.provider ?? activeRule?.provider ?? "").toLowerCase();
      const ruleId =
        provider === "anthropic" ? "L2-04" : provider === "google" ? "L2-05" : "L2-03";

      findings.push({
        id: `${ruleId.toLowerCase()}-reasoning-budget-${g.featureKey}`,
        ruleId,
        rootKey: "excessive_reasoning_budget",
        uxLevel: "L2",
        economicEvidence: "A",
        category: "D4_MODEL_REASONING",
        severity: estReasonSpendMicro >= 15_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: highReasoningRuntime
          ? `Reasoning/thinking tokens are ${reasonRatio.toFixed(1)}× visible output (${(reasonShareOfOut * 100).toFixed(0)}% of output spend)`
          : `High reasoning effort (\`${cs?.reasoningEffort ?? `${cs?.thinkingBudgetTokens} tok`}\`) enabled on every turn${cs?.boundToolCount ? " inside a multi-step tool loop" : ""}`,
        currentSpendMicroUsd: estReasonSpendMicro > 0 ? known(estReasonSpendMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: estReasonSpendMicro > 0 ? known(estReasonSpendMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(estReasonSpendMicro > 0 ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("addressable_spend_only"),
          confidence: "low",
          requiresBenchVerification: true,
          formula: "addressable_reasoning_output_spend (verify via paired trimto bench on full task CPP)",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: [
          ...(highReasoningRuntime
            ? [`${g.featureKey} (reasoning=${Math.round(totalReasonTok / 1000)}k vs visible=${Math.round(nonReasonOut / 1000)}k, ${reasonRatio.toFixed(1)}×)`]
            : []),
          ...(cs ? [`${cs.file}:${cs.line} (reasoning=${cs.reasoningEffort ?? cs.thinkingBudgetTokens})`] : []),
        ],
        qualityRisks: [
          "Lowering reasoning/thinking budget can cause shallow planning, missed edge cases, and higher tool failure rates",
          "On Anthropic/Gemini, altering thinking settings can affect cache continuity or thought signatures — always measure full multi-turn CPP",
        ],
        remediation: {
          summary: "Benchmark lowering reasoning/thinking budget to `medium` or `low` on routine turns using paired `trimto bench`.",
          steps: [
            "Compare `reasoning: 'medium'` vs `'high'` on real replay cases with `trimto bench`",
            "Keep high thinking budgets on complex planning nodes; only reduce on verified routine/tool-formatting steps",
          ],
          benchHint: `trimto bench: compare reasoning=${cs?.reasoningEffort ?? "high"} vs medium/low`,
        },
      });
    }

    // ── L2-06: High Verbosity Configuration (Static L2, Separate from Structured Outputs) ──
    if (cs?.verbosity && /^(high|verbose|detailed)$/i.test(cs.verbosity)) {
      findings.push({
        id: `l2-06-verbosity-${g.featureKey}`,
        ruleId: "L2-06",
        rootKey: "verbosity_reduction",
        uxLevel: "L2",
        economicEvidence: "A",
        category: "D4_MODEL_REASONING",
        severity: "low",
        featureKey: g.featureKey,
        title: `Explicit high output verbosity (\`verbosity: "${cs.verbosity}"\`) configured on callsite`,
        currentSpendMicroUsd: outputSpendMicro > 0 ? known(outputSpendMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: outputSpendMicro > 0 ? known(outputSpendMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(outputSpendMicro > 0 ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("addressable_spend_only"),
          confidence: "low",
          requiresBenchVerification: true,
          formula: "addressable_output_spend (verify user-facing detail expectations via bench)",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [`${cs.file}:${cs.line} (verbosity=${cs.verbosity})`],
        qualityRisks: [
          "Lowering verbosity removes explanations, citations, examples, or nuance users may expect",
        ],
        remediation: {
          summary: "Test `verbosity: 'medium'` or `'low'` via `trimto bench` if downstream consumers only need concise answers.",
          steps: [
            "Keep `text.verbosity` control separate from native Structured Outputs (`text.format` / `output_config.format`)",
            "Verify user-facing helpfulness via `trimto bench` before reducing verbosity",
          ],
        },
      });
    }
  }

  return findings;
}

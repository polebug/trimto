import { type CostClaim, type Finding, known, unavailable } from "../core/types.js";
import { type DetectorContext, cashCostOf, isCashEvent } from "./correlate.js";

export function detectCliffsAndTiers(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const cashEvents = g.pricedEvents.filter(isCashEvent);
    if (cashEvents.length === 0) continue;

    // ── L0-40: Priority Tier Surcharge (+50%) ──
    const priorityEvents = cashEvents.filter(
      (pe) => pe.event.serviceTier === "priority" && pe.priced.buckets.tierSurcharge > 0,
    );
    const tierSurcharge = priorityEvents.reduce((s, pe) => s + pe.priced.buckets.tierSurcharge, 0);
    if (tierSurcharge >= 1_000_000) {
      const isOffline = Boolean(cs?.isOfflineWorker);
      const claims: CostClaim[] = isOffline
        ? priorityEvents.map((pe) => ({
            eventId: pe.event.eventId,
            bucket: "tierSurcharge",
            amountMicroUsd: pe.priced.buckets.tierSurcharge,
          }))
        : [];
      findings.push({
        id: `l0-40-priority-tier-${g.featureKey}`,
        ruleId: "L0-40",
        rootKey: "priority_tier_surcharge",
        uxLevel: "L0",
        economicEvidence: isOffline ? "E" : "A",
        category: "D6_CLIFFS_TIERS",
        severity: tierSurcharge >= 10_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: isOffline
          ? `Offline worker paid priority-tier surcharge (+50%) across ${priorityEvents.length} call(s)`
          : `${priorityEvents.length} call(s) paid priority-tier surcharge (+50%) — verify latency SLA requirement`,
        currentSpendMicroUsd: known(tierSurcharge),
        addressableSpendMicroUsd: known(tierSurcharge),
        estimatedSavings: {
          microUsdRange: isOffline
            ? known([tierSurcharge, tierSurcharge])
            : unavailable("addressable_spend_only"),
          tokensRange: known([0, 0]),
          confidence: isOffline ? "high" : "medium",
          requiresBenchVerification: false,
          formula: isOffline
            ? "exact_counterfactual: observed priorityTierSurcharge on non-interactive offline worker"
            : "addressable_priority_tier_surcharge (confirm latency SLA before switching to standard/batch)",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: [`${g.featureKey} (${priorityEvents.length} priority-tier calls)`],
        totalMatches: priorityEvents.length,
        costClaims: claims.length > 0 ? claims : undefined,
        remediation: {
          summary: "Route non-latency-critical or offline jobs off Priority tier onto standard tier or Batch/Background discounted windows.",
          steps: [
            "Reserve `priority` / `fast` tier strictly for user-facing interactive latency SLAs",
            "Move async/offline jobs to Provider Batch API (50% off) or OpenAI Responses 2h (30% off) / 8h (40% off) background windows",
          ],
        },
      });
    }

    // ── L0-41: OpenAI Responses Discounted Background Window (2h 30% off / 8h 40% off) ──
    if (cs?.usesBackgroundMode && cs.isOfflineWorker) {
      const eligibleBg = cashEvents.filter(
        (pe) =>
          (pe.event.provider === "openai" || pe.priced.rule?.provider === "openai") &&
          !pe.event.backgroundCompletionWindow &&
          pe.event.serviceTier !== "batch" &&
          pe.event.serviceTier !== "flex",
      );
      if (eligibleBg.length >= 5) {
        let tokenSpend = 0;
        const claims: CostClaim[] = [];
        for (const pe of eligibleBg) {
          const b = pe.priced.buckets;
          const s = b.uncachedInput + b.cacheRead + b.cacheWriteShort + b.cacheWriteLong + b.output;
          if (s > 0) {
            tokenSpend += s;
            claims.push({ eventId: pe.event.eventId, bucket: "total", amountMicroUsd: Math.round(s * 0.3) });
          }
        }
        const sav30 = Math.round(tokenSpend * 0.3);
        const sav40 = Math.round(tokenSpend * 0.4);
        if (sav30 >= 500_000) {
          findings.push({
            id: `l0-41-responses-background-${g.featureKey}`,
            ruleId: "L0-41",
            rootKey: "responses_background_discount",
            uxLevel: "L0",
            economicEvidence: "E",
            category: "D6_CLIFFS_TIERS",
            severity: sav30 >= 10_000_000 ? "high" : "medium",
            featureKey: g.featureKey,
            title: `${eligibleBg.length} OpenAI Responses \`background: true\` call(s) omit discounted \`completion_window\` (2h -30% / 8h -40%)`,
            currentSpendMicroUsd: known(tokenSpend),
            addressableSpendMicroUsd: known(tokenSpend),
            estimatedSavings: {
              microUsdRange: known([sav30, sav40]),
              tokensRange: known([0, 0]),
              confidence: "high",
              requiresBenchVerification: false,
              formula: "exact_counterfactual: eligibleBackgroundTokenSpend × [0.30 (2h), 0.40 (8h)]",
            },
            codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
            traceEvidenceRefs: [`${cs.file}:${cs.line} (background: true without 2h/8h completion_window)`],
            totalMatches: eligibleBg.length,
            costClaims: claims,
            remediation: {
              summary: "Set an explicit `completion_window` (`2h` for 30% off or `8h` for 40% off) on asynchronous OpenAI Responses background jobs.",
              steps: [
                "Verify task SLA tolerates a 2h or 8h async completion window",
                "Set `completion_window: '2h'` or `'8h'` alongside `background: true` and handle timeout fallback cleanly",
              ],
            },
          });
        }
      }
    }

    // ── L1-24: Verified Long-Context Pricing Cliff (ONLY when model catalog confirms a cliff!) ──
    // Note: claude-opus-4-6, claude-sonnet-4-6, and unknown models NEVER set appliedLongContextCliff=true!
    const cliffEvents = cashEvents.filter((pe) => pe.priced.appliedLongContextCliff);
    if (cliffEvents.length > 0) {
      const cliffSurcharge = cliffEvents.reduce((s, pe) => s + pe.priced.buckets.longContextSurcharge, 0);
      const cliffTotal = cliffEvents.reduce((s, pe) => s + cashCostOf(pe), 0);
      if (cliffSurcharge >= 500_000) {
        findings.push({
          id: `l1-24-long-context-cliff-${g.featureKey}`,
          ruleId: "L1-24",
          rootKey: "long_context_pricing_cliff",
          uxLevel: "L1",
          economicEvidence: "A",
          category: "D6_CLIFFS_TIERS",
          severity: cliffSurcharge >= 10_000_000 ? "high" : "medium",
          featureKey: g.featureKey,
          title: `${cliffEvents.length} call(s) crossed a verified long-context pricing cliff (exact surcharge observed across ${cliffEvents.length} calls)`,
          currentSpendMicroUsd: known(cliffTotal),
          addressableSpendMicroUsd: known(cliffSurcharge),
          estimatedSavings: {
            microUsdRange: unavailable("addressable_spend_only"),
            tokensRange: unavailable("addressable_spend_only"),
            confidence: "high",
            requiresBenchVerification: true,
            formula: "addressable_verified_long_context_surcharge (test lossless projection or cold-boundary cap in trimto replay + bench)",
          },
          codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
          traceEvidenceRefs: cliffEvents
            .sort((a, b) => b.event.totalInputTokens - a.event.totalInputTokens)
            .slice(0, 3)
            .map(
              (e) =>
                `${e.event.traceId ?? e.event.eventId} (input=${Math.round(e.event.totalInputTokens / 1000)}k tok, model=${e.event.modelId})`,
            ),
          totalMatches: cliffEvents.length,
          falsePositiveGuards: [
            "Only triggers on models whose official pricing tier has a verified >200k/>272k cliff (never on Claude 4.6 1M flat-rate or unknown models)",
            "Reports exact observed cliff surcharge as Addressable Spend Pool (A) without heuristic multipliers",
          ],
          remediation: {
            summary:
              "Keep prompts below the model's pricing cliff via lossless tool projection (`toModelOutput`), indexed retrieval, or cold-boundary compaction verified via `trimto replay` + `trimto bench`.",
            steps: [
              "First apply L0 lossless `toModelOutput` projection to shrink large tool outputs below the threshold",
              "Test pre-cliff context caps in `trimto replay` ($0) to confirm cache stability before deploying",
              "Verify zero recall loss on long-context cases via `trimto bench`",
            ],
          },
        });
      }
    }

    // ── L2-16: Server-Side Web Search / Grounding Tool Fees (STRICTLY L2 — affects freshness & factual accuracy!) ──
    const serverToolSpend = cashEvents.reduce((s, pe) => s + pe.priced.buckets.serverTool, 0);
    if (serverToolSpend >= 1_000_000) {
      const totalCalls = cashEvents.reduce((s, pe) => s + (pe.event.serverToolCalls ?? 0), 0);
      findings.push({
        id: `l2-16-server-tools-${g.featureKey}`,
        ruleId: "L2-16",
        rootKey: "server_tool_fees",
        uxLevel: "L2",
        economicEvidence: "A",
        category: "D6_CLIFFS_TIERS",
        severity: serverToolSpend >= 10_000_000 ? "medium" : "low",
        featureKey: g.featureKey,
        title: `${totalCalls} server-side web-search / grounding call(s) incurred per-call fees`,
        currentSpendMicroUsd: known(serverToolSpend),
        addressableSpendMicroUsd: known(serverToolSpend),
        estimatedSavings: {
          microUsdRange: unavailable("addressable_spend_only"),
          tokensRange: known([0, 0]),
          confidence: "medium",
          requiresBenchVerification: true,
          formula: "addressable_server_tool_fees (verify freshness & factual accuracy before caching/gating live search)",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: [`${g.featureKey} (${totalCalls} server web-search calls)`],
        qualityRisks: [
          "Reducing or stale-caching live web search can degrade factual accuracy, freshness, and source citations",
        ],
        remediation: {
          summary: "Deduplicate identical repeated search queries with short TTL caching or restrict live search on internal-only workflows after factual verification.",
          steps: [
            "Cache identical normalized queries in Redis/KV with an explicit freshness TTL matching domain requirements",
            "Verify citation completeness and factual accuracy on `trimto bench` before reducing search frequency",
          ],
        },
      });
    }
  }

  return findings;
}

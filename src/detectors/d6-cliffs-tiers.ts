import { type Finding, known } from "../core/types.js";
import type { DetectorContext } from "./correlate.js";

export function detectCliffsAndTiers(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const events = g.pricedEvents;
    if (events.length === 0) continue;

    // ── D6.1 Long-Context Pricing Cliff (>200k / >272k) ──
    const cliffEvents = events.filter((pe) => pe.priced.appliedLongContextCliff);
    if (cliffEvents.length > 0) {
      const cliffSurcharge = cliffEvents.reduce((s, pe) => s + pe.priced.buckets.longContextSurcharge, 0);
      const cliffTotal = cliffEvents.reduce(
        (s, pe) => s + (pe.priced.costMicroUsd.kind === "known" ? pe.priced.costMicroUsd.value : 0),
        0,
      );
      if (cliffSurcharge >= 500_000) {
        findings.push({
          id: `d6-long-context-cliff-${g.featureKey}`,
          rootKey: "long_context_pricing_cliff",
          category: "D6_CLIFFS_TIERS",
          severity: cliffSurcharge >= 10_000_000 ? "high" : "medium",
          featureKey: g.featureKey,
          title: `${cliffEvents.length} call(s) crossed the long-context pricing cliff (>200k/>272k, 2× input surcharge)`,
          currentSpendMicroUsd: known(cliffTotal),
          estimatedSavings: {
            microUsdRange: known([Math.round(cliffSurcharge * 0.55), Math.round(cliffSurcharge * 0.9)]),
            tokensRange: known([0, 0]),
            confidence: "high",
            requiresBenchVerification: false,
            formula: "longContextCliffSurcharge × [0.55, 0.90]",
          },
          codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
          traceEvidenceRefs: cliffEvents
            .sort((a, b) => b.event.totalInputTokens - a.event.totalInputTokens)
            .slice(0, 3)
            .map((e) => `${e.event.traceId ?? e.event.eventId} (input=${Math.round(e.event.totalInputTokens / 1000)}k tok, model=${e.event.modelId})`),
          totalMatches: cliffEvents.length,
          remediation: {
            summary: "Compact or trim context before crossing vendor 200k/272k pricing cliffs (crossing the threshold doubles the unit rate of the entire prompt).",
            steps: [
              "Set an application-level compaction or context-trim trigger at ~160k–180k input tokens",
              "Offload large documents/tool outputs to indexed retrieval instead of full inline stuffing",
            ],
          },
        });
      }
    }

    // ── D6.2 Priority Tier / Server-Tool Surcharges ──
    const tierSurcharge = events.reduce((s, pe) => s + pe.priced.buckets.tierSurcharge, 0);
    if (tierSurcharge >= 1_000_000) {
      const priorityCount = events.filter((pe) => pe.event.serviceTier === "priority").length;
      findings.push({
        id: `d6-priority-tier-${g.featureKey}`,
        rootKey: "priority_tier_surcharge",
        category: "D6_CLIFFS_TIERS",
        severity: tierSurcharge >= 10_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: `${priorityCount} call(s) paid priority-tier surcharge (+50%)`,
        currentSpendMicroUsd: known(tierSurcharge),
        estimatedSavings: {
          microUsdRange: known([Math.round(tierSurcharge * 0.5), tierSurcharge]),
          tokensRange: known([0, 0]),
          confidence: "high",
          requiresBenchVerification: false,
          formula: "priorityTierSurcharge × [0.50, 1.00]",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: [`${g.featureKey} (${priorityCount} priority-tier calls)`],
        remediation: {
          summary: "Route non-latency-critical or background jobs to standard or async Batch API (50% discount) instead of priority tier.",
          steps: [
            "Reserve `priority` tier strictly for user-facing streaming latency SLAs",
            "Move nightly/async jobs to provider Batch API for an automatic 50% token discount",
          ],
        },
      });
    }

    const serverToolSpend = events.reduce((s, pe) => s + pe.priced.buckets.serverTool, 0);
    if (serverToolSpend >= 1_000_000) {
      const totalCalls = events.reduce((s, pe) => s + (pe.event.serverToolCalls ?? 0), 0);
      findings.push({
        id: `d6-server-tools-${g.featureKey}`,
        rootKey: "server_tool_fees",
        category: "D6_CLIFFS_TIERS",
        severity: "medium",
        featureKey: g.featureKey,
        title: `${totalCalls} server-side web-search / grounding tool call(s) incurred per-call fees`,
        currentSpendMicroUsd: known(serverToolSpend),
        estimatedSavings: {
          microUsdRange: known([Math.round(serverToolSpend * 0.3), Math.round(serverToolSpend * 0.7)]),
          tokensRange: known([0, 0]),
          confidence: "medium",
          requiresBenchVerification: false,
          formula: "serverToolFees × [0.30, 0.70]",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: [`${g.featureKey} (${totalCalls} server web-search calls)`],
        remediation: {
          summary: "Cache repeated search queries at the application layer and gate server-side search behind local knowledge-base checks.",
          steps: [
            "Deduplicate/cache search results in Redis/KV for repeated queries within a TTL window",
            "Disable server-side web search on workflows that only need internal database or doc context",
          ],
        },
      });
    }
  }

  return findings;
}

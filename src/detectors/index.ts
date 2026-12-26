import type { LedgerAggregation } from "../core/ledger.js";
import type { PriceCatalog } from "../core/pricing.js";
import { type CanonicalToolEvent, type Finding, type RepoScanResult, known } from "../core/types.js";
import { type DetectorContext, correlateCodeAndTraces } from "./correlate.js";
import { detectCacheIssues } from "./d1-cache.js";
import { detectLoopAndContextWaste } from "./d2-loops-context.js";
import { detectToolAndPromptBloat } from "./d3-tools-prompts.js";
import { detectModelAndReasoningWaste } from "./d4-model-reasoning.js";
import { detectRetryAndBatchingWaste } from "./d5-retries-batching.js";
import { detectCliffsAndTiers } from "./d6-cliffs-tiers.js";
import { detectObservabilityBlindSpots } from "./d7-observability.js";

const SEV_RANK: Record<Finding["severity"], number> = { high: 3, medium: 2, low: 1 };

export function runDetectors(
  scan: RepoScanResult,
  ledger: LedgerAggregation,
  toolEvents: CanonicalToolEvent[],
  catalog: PriceCatalog,
  windowDays: number,
): Finding[] {
  const groups = correlateCodeAndTraces(scan, ledger, toolEvents);
  const ctx: DetectorContext = {
    scan,
    ledger,
    toolEvents,
    groups,
    catalog,
    windowDays,
  };

  const rawAll: Finding[] = [
    ...detectCacheIssues(ctx),
    ...detectLoopAndContextWaste(ctx),
    ...detectToolAndPromptBloat(ctx),
    ...detectModelAndReasoningWaste(ctx),
    ...detectRetryAndBatchingWaste(ctx),
    ...detectCliffsAndTiers(ctx),
    ...detectObservabilityBlindSpots(ctx),
  ];

  // Hard accounting invariant: no finding's attributed spend or savings may exceed the feature's actual billed spend.
  const all: Finding[] = rawAll.map((f) => {
    const featBucket = ledger.byFeature[f.featureKey];
    if (
      !featBucket ||
      featBucket.costMicroUsd.kind !== "known" ||
      f.currentSpendMicroUsd.kind !== "known"
    ) {
      return f;
    }
    const maxSpend = featBucket.costMicroUsd.value;
    if (f.currentSpendMicroUsd.value <= maxSpend) {
      if (f.estimatedSavings.microUsdRange.kind === "known") {
        const [lo, hi] = f.estimatedSavings.microUsdRange.value;
        if (hi <= f.currentSpendMicroUsd.value) return f;
        const clampedHi = Math.min(hi, f.currentSpendMicroUsd.value);
        const clampedLo = Math.min(lo, clampedHi);
        return {
          ...f,
          estimatedSavings: { ...f.estimatedSavings, microUsdRange: known([clampedLo, clampedHi]) },
        };
      }
      return f;
    }
    const scale = maxSpend / Math.max(1, f.currentSpendMicroUsd.value);
    const nextRange =
      f.estimatedSavings.microUsdRange.kind === "known"
        ? known<[number, number]>([
            Math.min(maxSpend, Math.round(f.estimatedSavings.microUsdRange.value[0] * scale)),
            Math.min(maxSpend, Math.round(f.estimatedSavings.microUsdRange.value[1] * scale)),
          ])
        : f.estimatedSavings.microUsdRange;
    return {
      ...f,
      currentSpendMicroUsd: known(maxSpend),
      estimatedSavings: { ...f.estimatedSavings, microUsdRange: nextRange },
    };
  });

  // Sort deterministically by max savings desc -> spend desc -> severity desc
  all.sort((a, b) => {
    const sa = a.estimatedSavings.microUsdRange.kind === "known" ? a.estimatedSavings.microUsdRange.value[1] : 0;
    const sb = b.estimatedSavings.microUsdRange.kind === "known" ? b.estimatedSavings.microUsdRange.value[1] : 0;
    if (sb !== sa) return sb - sa;
    const pa = a.currentSpendMicroUsd.kind === "known" ? a.currentSpendMicroUsd.value : 0;
    const pb = b.currentSpendMicroUsd.kind === "known" ? b.currentSpendMicroUsd.value : 0;
    if (pb !== pa) return pb - pa;
    if (SEV_RANK[b.severity] !== SEV_RANK[a.severity]) return SEV_RANK[b.severity] - SEV_RANK[a.severity];
    return a.id.localeCompare(b.id);
  });

  return all;
}

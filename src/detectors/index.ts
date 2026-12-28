import type { LedgerAggregation } from "../core/ledger.js";
import type { PriceCatalog } from "../core/pricing.js";
import {
  type CanonicalToolEvent,
  type Finding,
  type RepoScanResult,
  known,
} from "../core/types.js";
import { type DetectorContext, correlateCodeAndTraces } from "./correlate.js";
import { compareFindingsLexicographically, evidenceOf, uxLevelOf } from "./ranking.js";
import { getAllRules } from "../rules/registry.js";
import type { TrimToRule } from "../rules/types.js";

export { compareFindingsLexicographically, evidenceOf, uxLevelOf };

/**
 * Prevents cross-rule double counting of identical (eventId, bucket) savings claims:
 * Processes findings in strict priority order (L0 -> L1 -> L2, E -> B -> S) and computes
 * marginal unclaimed savings `C(S) - C(S U {i})`.
 */
function deduplicateMarginalSavings(
  sortedFindings: Finding[],
  ledger: LedgerAggregation,
): Finding[] {
  const eventCashCap = new Map<string, number>();
  for (const pe of ledger.pricedEvents) {
    if (pe.priced.cashCostMicroUsd.kind === "known") {
      eventCashCap.set(pe.event.eventId, pe.priced.cashCostMicroUsd.value);
    }
  }

  const claimedByEvent = new Map<string, number>();

  return sortedFindings.map((f) => {
    if (!f.costClaims || f.costClaims.length === 0 || f.estimatedSavings.microUsdRange.kind !== "known") {
      return f;
    }

    let rawClaimTotal = 0;
    let marginalTotal = 0;
    for (const c of f.costClaims) {
      const cap = eventCashCap.get(c.eventId);
      rawClaimTotal += c.amountMicroUsd;
      if (cap === undefined) {
        marginalTotal += c.amountMicroUsd;
        continue;
      }
      const already = claimedByEvent.get(c.eventId) ?? 0;
      const remaining = Math.max(0, cap - already);
      const granted = Math.min(c.amountMicroUsd, remaining);
      claimedByEvent.set(c.eventId, already + granted);
      marginalTotal += granted;
    }

    if (rawClaimTotal <= 0 || marginalTotal >= rawClaimTotal) return f;

    const scale = marginalTotal / rawClaimTotal;
    const [lo, hi] = f.estimatedSavings.microUsdRange.value;
    const nextLo = Math.round(lo * scale);
    const nextHi = Math.round(hi * scale);
    return {
      ...f,
      estimatedSavings: {
        ...f.estimatedSavings,
        microUsdRange: known([nextLo, nextHi]),
        formula: `${f.estimatedSavings.formula} [marginal after higher-priority CostClaim dedup]`,
      },
    };
  });
}

function clampToFeatureBudget(rawFindings: Finding[], ledger: LedgerAggregation): Finding[] {
  return rawFindings.map((f) => {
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
      addressableSpendMicroUsd:
        f.addressableSpendMicroUsd?.kind === "known"
          ? known(Math.min(maxSpend, f.addressableSpendMicroUsd.value))
          : f.addressableSpendMicroUsd,
      estimatedSavings: { ...f.estimatedSavings, microUsdRange: nextRange },
    };
  });
}

export interface DetectorRunOptions {
  readonly customRules?: readonly TrimToRule[];
  readonly disabledRuleIds?: readonly string[];
}

export interface DetectorRunOutput {
  readonly findings: Finding[];
  readonly ledgerHealthIssues: Finding[];
}

export function runDetectorsDetailed(
  scan: RepoScanResult,
  ledger: LedgerAggregation,
  toolEvents: CanonicalToolEvent[],
  catalog: PriceCatalog,
  windowDays: number,
  opts?: DetectorRunOptions,
): DetectorRunOutput {
  const groups = correlateCodeAndTraces(scan, ledger, toolEvents);
  const ctx: DetectorContext = {
    scan,
    ledger,
    toolEvents,
    groups,
    catalog,
    windowDays,
  };

  const activeRules = getAllRules(opts);
  const rawOptimization: Finding[] = [];
  const ledgerHealthIssues: Finding[] = [];

  for (const rule of activeRules) {
    const emitted = rule.evaluate(ctx);
    for (const f of emitted) {
      // Auto-populate rule metadata defaults so custom/community rules stay boilerplate-free
      const normalized: Finding = {
        ...f,
        ruleId: f.ruleId ?? rule.ruleId,
        uxLevel: f.uxLevel ?? rule.uxLevel,
        economicEvidence: f.economicEvidence ?? rule.defaultEvidence,
        isLedgerHealth: f.isLedgerHealth ?? rule.isLedgerHealth,
        falsePositiveGuards:
          f.falsePositiveGuards && f.falsePositiveGuards.length > 0
            ? f.falsePositiveGuards
            : rule.falsePositiveGuards.length > 0
              ? [...rule.falsePositiveGuards]
              : undefined,
        qualityRisks:
          f.qualityRisks && f.qualityRisks.length > 0
            ? f.qualityRisks
            : rule.qualityRisks.length > 0
              ? [...rule.qualityRisks]
              : undefined,
      };
      if (normalized.isLedgerHealth) ledgerHealthIssues.push(normalized);
      else rawOptimization.push(normalized);
    }
  }

  const clamped = clampToFeatureBudget(rawOptimization, ledger);
  clamped.sort(compareFindingsLexicographically);
  const deduped = deduplicateMarginalSavings(clamped, ledger);
  deduped.sort(compareFindingsLexicographically);

  return { findings: deduped, ledgerHealthIssues };
}

export function runDetectors(
  scan: RepoScanResult,
  ledger: LedgerAggregation,
  toolEvents: CanonicalToolEvent[],
  catalog: PriceCatalog,
  windowDays: number,
  opts?: DetectorRunOptions,
): Finding[] {
  return runDetectorsDetailed(scan, ledger, toolEvents, catalog, windowDays, opts).findings;
}

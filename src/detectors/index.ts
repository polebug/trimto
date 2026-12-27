import type { LedgerAggregation } from "../core/ledger.js";
import type { PriceCatalog } from "../core/pricing.js";
import {
  type CanonicalToolEvent,
  type EconomicEvidenceKind,
  type Finding,
  type RepoScanResult,
  type UxSafetyLevel,
  known,
} from "../core/types.js";
import { type DetectorContext, correlateCodeAndTraces } from "./correlate.js";
import { detectCacheIssues } from "./d1-cache.js";
import { detectLoopAndContextWaste } from "./d2-loops-context.js";
import { detectToolAndPromptBloat } from "./d3-tools-prompts.js";
import { detectModelAndReasoningWaste } from "./d4-model-reasoning.js";
import { detectRetryAndBatchingWaste } from "./d5-retries-batching.js";
import { detectCliffsAndTiers } from "./d6-cliffs-tiers.js";
import { detectObservabilityBlindSpots } from "./d7-observability.js";

const UX_RANK: Record<UxSafetyLevel, number> = { L0: 0, L1: 1, L2: 2 };
const EVIDENCE_RANK: Record<EconomicEvidenceKind, number> = { E: 0, B: 1, S: 2, A: 3, L: 4 };
const SEV_RANK: Record<Finding["severity"], number> = { high: 3, medium: 2, low: 1 };

export function uxLevelOf(f: Finding): UxSafetyLevel {
  if (f.uxLevel) return f.uxLevel;
  if (f.category === "D4_MODEL_REASONING") return "L2";
  if (f.estimatedSavings.requiresBenchVerification) return "L1";
  return "L0";
}

export function evidenceOf(f: Finding): EconomicEvidenceKind {
  if (f.economicEvidence) return f.economicEvidence;
  if (f.isLedgerHealth || f.category === "D7_OBSERVABILITY") return "L";
  return f.estimatedSavings.microUsdRange.kind === "known" ? "S" : "A";
}

/**
 * Strict lexicographical ranking (v2):
 * 1. UX Safety Level: L0 -> L1 -> L2  (A $52 L0 lossless fix ALWAYS beats a $2,500 L2 model downgrade!)
 * 2. Evidence Reliability: E -> B -> S -> A -> L
 * 3. Verified / Exact / Simulated Net Savings (desc)
 * 4. Addressable Spend Pool (desc)
 * 5. Severity (high -> medium -> low) -> deterministic id
 */
export function compareFindingsLexicographically(a: Finding, b: Finding): number {
  const ua = UX_RANK[uxLevelOf(a)];
  const ub = UX_RANK[uxLevelOf(b)];
  if (ua !== ub) return ua - ub;

  const ea = EVIDENCE_RANK[evidenceOf(a)];
  const eb = EVIDENCE_RANK[evidenceOf(b)];
  if (ea !== eb) return ea - eb;

  const sa = a.estimatedSavings.microUsdRange.kind === "known" ? a.estimatedSavings.microUsdRange.value[1] : 0;
  const sb = b.estimatedSavings.microUsdRange.kind === "known" ? b.estimatedSavings.microUsdRange.value[1] : 0;
  if (sb !== sa) return sb - sa;

  const pa =
    a.addressableSpendMicroUsd?.kind === "known"
      ? a.addressableSpendMicroUsd.value
      : a.currentSpendMicroUsd.kind === "known"
        ? a.currentSpendMicroUsd.value
        : 0;
  const pb =
    b.addressableSpendMicroUsd?.kind === "known"
      ? b.addressableSpendMicroUsd.value
      : b.currentSpendMicroUsd.kind === "known"
        ? b.currentSpendMicroUsd.value
        : 0;
  if (pb !== pa) return pb - pa;

  if (SEV_RANK[b.severity] !== SEV_RANK[a.severity]) return SEV_RANK[b.severity] - SEV_RANK[a.severity];
  return a.id.localeCompare(b.id);
}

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

  const rawOptimization: Finding[] = [
    ...detectCacheIssues(ctx),
    ...detectLoopAndContextWaste(ctx),
    ...detectToolAndPromptBloat(ctx),
    ...detectModelAndReasoningWaste(ctx),
    ...detectRetryAndBatchingWaste(ctx),
    ...detectCliffsAndTiers(ctx),
  ];

  const ledgerHealthIssues = detectObservabilityBlindSpots(ctx);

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
): Finding[] {
  return runDetectorsDetailed(scan, ledger, toolEvents, catalog, windowDays).findings;
}

import type { EconomicEvidenceKind, Finding, UxSafetyLevel } from "../core/types.js";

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
 * 1. UX Safety Level: L0 -> L1 -> L2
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

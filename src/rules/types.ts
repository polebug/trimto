import type {
  EconomicEvidenceKind,
  Finding,
  FindingCategory,
  UxSafetyLevel,
} from "../core/types.js";
import type { DetectorContext } from "../detectors/correlate.js";

export interface RuleLocalizedCopy {
  readonly title: string;
  readonly mechanism: string;
  readonly actionSummary: string;
  readonly steps: readonly string[];
  readonly verifyNote: string;
}

export interface TrimToRule {
  /** Stable unique identifier: L0-XX, L1-XX, L2-XX, or D7.X (ledger health). */
  readonly ruleId: string;
  /** Root-cause grouping key shared across features/callsites. */
  readonly rootKey: string;
  /** UX safety tier: L0 (zero UX risk) -> L1 (low-risk arch) -> L2 (quality-sensitive). */
  readonly uxLevel: UxSafetyLevel;
  /** Primary economic evidence kind emitted before bench/replay verification. */
  readonly defaultEvidence: EconomicEvidenceKind;
  /** Set true ONLY for ledger/billing/observability integrity checks (excluded from savings). */
  readonly isLedgerHealth?: boolean;
  readonly category: FindingCategory;
  /** Applicable LLM providers (e.g. ["anthropic", "openai", "google"] or ["all"]). */
  readonly providers: readonly string[];
  /** Bilingual report copy owned directly by the rule (contributors never edit explain.ts). */
  readonly copy: {
    readonly en: RuleLocalizedCopy;
    readonly zh: RuleLocalizedCopy;
  };
  /** Explicit false-positive guards enforced by `evaluate(ctx)`. */
  readonly falsePositiveGuards: readonly string[];
  /** Explicit UX / answer-quality risks (REQUIRED and non-empty for all L2 rules). */
  readonly qualityRisks: readonly string[];
  /** Pure, deterministic, read-only evaluation function (must never mutate repo or call paid APIs). */
  evaluate(ctx: DetectorContext): Finding[];
}

export interface TrimToRuleConfig {
  /** Optional custom rules loaded from `trimto.config.mjs` or `.trimto/rules/*.mjs`. */
  readonly rules?: readonly TrimToRule[];
  /** Optional rule IDs (e.g. ["L2-06"]) or rootKeys to disable for this repository. */
  readonly disableRules?: readonly string[];
}

/** Identity helper giving contributors full TypeScript autocomplete & type checking. */
export function defineRule(rule: TrimToRule): TrimToRule {
  return rule;
}

/** Validates basic runtime shape of an externally loaded custom rule plugin. */
export function isTrimToRule(value: unknown): value is TrimToRule {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<TrimToRule>;
  return (
    typeof r.ruleId === "string" &&
    r.ruleId.trim().length > 0 &&
    typeof r.rootKey === "string" &&
    r.rootKey.trim().length > 0 &&
    (r.uxLevel === "L0" || r.uxLevel === "L1" || r.uxLevel === "L2") &&
    (r.defaultEvidence === "E" ||
      r.defaultEvidence === "S" ||
      r.defaultEvidence === "A" ||
      r.defaultEvidence === "B" ||
      r.defaultEvidence === "L") &&
    typeof r.category === "string" &&
    Array.isArray(r.providers) &&
    Boolean(r.copy?.en?.title) &&
    Boolean(r.copy?.zh?.title) &&
    Array.isArray(r.falsePositiveGuards) &&
    Array.isArray(r.qualityRisks) &&
    typeof r.evaluate === "function"
  );
}

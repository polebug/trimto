import { calibrateCandidateSavings } from "./calibration.js";
import {
  type BenchCalibratedMonthlyEstimate,
  type BenchCalibrationFlag,
  type BenchProductionCalibration,
  type BenchVariantConfig,
  type BenchVariantSummary,
  type BenchVariantVerdict,
  type BenchVerdictKind,
  type Value,
  known,
  unavailable,
} from "./types.js";

export interface VerdictOptions {
  readonly budgetTripped?: boolean;
  readonly monthlyCalls?: number;
  readonly eligibleShare?: number;
  readonly targetRootKey?: string;
  readonly calibration?: BenchProductionCalibration;
  readonly variantConfig?: BenchVariantConfig;
  readonly minImprovementPct?: number; // Default 5%
}

export function evaluateVariantVerdict(
  baseline: BenchVariantSummary,
  candidate: BenchVariantSummary,
  opts: VerdictOptions = {},
): BenchVariantVerdict {
  const minImp = opts.minImprovementPct ?? 5;
  const reasons: string[] = [];

  const passDelta = candidate.passed - baseline.passed;
  const monthlyCalls = opts.monthlyCalls && opts.monthlyCalls > 0 ? opts.monthlyCalls : undefined;
  const eligibleShare =
    typeof opts.eligibleShare === "number" && opts.eligibleShare > 0 && opts.eligibleShare <= 1
      ? opts.eligibleShare
      : 1;

  const costPerPassedDeltaPct =
    baseline.costPerPassedMicroUsd.kind === "known" &&
    baseline.costPerPassedMicroUsd.value > 0 &&
    candidate.costPerPassedMicroUsd.kind === "known"
      ? ((candidate.costPerPassedMicroUsd.value - baseline.costPerPassedMicroUsd.value) /
          baseline.costPerPassedMicroUsd.value) *
        100
      : null;

  let calibratedMonthly: BenchCalibratedMonthlyEstimate | undefined;
  let calibrationFlags: BenchCalibrationFlag[] | undefined;

  let projBase: Value<number>;
  let projCand: Value<number>;
  let projSav: Value<number>;

  if (opts.calibration) {
    calibratedMonthly = calibrateCandidateSavings({
      baseline,
      candidate,
      calibration: opts.calibration,
      targetRootKey: opts.targetRootKey,
      variantConfig: opts.variantConfig,
      costPerPassedDeltaPct,
    });
    calibrationFlags = calibratedMonthly.flags.length > 0 ? calibratedMonthly.flags : undefined;
    projBase = known(calibratedMonthly.affectedMonthlyBaselineMicroUsd);
    const midSav = Math.round(
      (calibratedMonthly.savingsRangeMicroUsd[0] + calibratedMonthly.savingsRangeMicroUsd[1]) / 2,
    );
    projSav = known(midSav);
    projCand = known(Math.max(0, calibratedMonthly.affectedMonthlyBaselineMicroUsd - midSav));
  } else {
    const standaloneFlags: BenchCalibrationFlag[] = ["UNANCHORED"];
    if (baseline.total < 10) standaloneFlags.push("SMALL_SAMPLE");
    calibrationFlags = standaloneFlags;

    const scaledVolume = monthlyCalls ? monthlyCalls * eligibleShare : undefined;
    projBase =
      scaledVolume && baseline.totalCostMicroUsd.kind === "known" && baseline.total > 0
        ? known(Math.round((baseline.totalCostMicroUsd.value / baseline.total) * scaledVolume))
        : unavailable("no_monthly_volume_or_cost");
    projCand =
      scaledVolume && candidate.totalCostMicroUsd.kind === "known" && candidate.total > 0
        ? known(Math.round((candidate.totalCostMicroUsd.value / candidate.total) * scaledVolume))
        : unavailable("no_monthly_volume_or_cost");
    projSav =
      projBase.kind === "known" && projCand.kind === "known"
        ? known(projBase.value - projCand.value)
        : unavailable("no_monthly_volume_or_cost");
  }

  // 1. Check critical-case hard veto FIRST (even if budget tripped or 80% cheaper)
  const baselineCritPassed = new Set(
    baseline.outcomes.filter((o) => o.critical && o.passed).map((o) => o.caseId),
  );
  const regressedCrit = candidate.outcomes
    .filter((o) => o.critical && baselineCritPassed.has(o.caseId) && !o.passed)
    .map((o) => o.caseId);

  if (regressedCrit.length > 0) {
    reasons.push(`Critical case regression (hard veto): ${regressedCrit.join(", ")}`);
    return makeVerdict("REGRESSED");
  }

  // 2. Check INCOMPLETE guards
  if (opts.budgetTripped) {
    reasons.push("Hard USD budget circuit breaker tripped before full matrix completed");
    return makeVerdict("INCOMPLETE");
  }
  if (baseline.passed === 0) {
    reasons.push("Baseline passed 0 cases; cannot establish quality floor");
    return makeVerdict("INCOMPLETE");
  }
  if (
    baseline.costPerPassedMicroUsd.kind === "unavailable" ||
    candidate.costPerPassedMicroUsd.kind === "unavailable"
  ) {
    reasons.push(
      candidate.passed === 0
        ? "Candidate passed 0 cases"
        : "Cost telemetry unavailable for baseline or candidate",
    );
    return makeVerdict(candidate.passed === 0 ? "REGRESSED" : "INCOMPLETE");
  }

  // 3. Overall quality regression check
  if (candidate.passed < baseline.passed) {
    reasons.push(
      `Pass count dropped (${candidate.passed}/${candidate.total} vs baseline ${baseline.passed}/${baseline.total})`,
    );
    return makeVerdict("REGRESSED");
  }

  // 4. Quality held or improved -> evaluate CostPerPassedTask delta
  const deltaPct = costPerPassedDeltaPct ?? 0;
  if (deltaPct <= -minImp) {
    reasons.push(
      `Quality held (${candidate.passed}/${candidate.total}) with Cost/Pass ${deltaPct.toFixed(1)}% lower`,
    );
    return makeVerdict("IMPROVED");
  }
  if (candidate.passed > baseline.passed && deltaPct > 0) {
    reasons.push(
      `Quality improved (+${passDelta} passed) at +${deltaPct.toFixed(1)}% Cost/Pass (quality-cost tradeoff)`,
    );
    return makeVerdict("NEUTRAL_OR_TRADEOFF");
  }
  if (deltaPct > minImp) {
    reasons.push(
      `Same pass count (${candidate.passed}/${candidate.total}) but Cost/Pass increased +${deltaPct.toFixed(1)}%`,
    );
    return makeVerdict("REGRESSED");
  }

  reasons.push(
    `Cost/Pass within ±${minImp}% noise band (${deltaPct >= 0 ? "+" : ""}${deltaPct.toFixed(1)}%)`,
  );
  return makeVerdict("NEUTRAL_OR_TRADEOFF");

  function makeVerdict(verdict: BenchVerdictKind): BenchVariantVerdict {
    return {
      variantName: candidate.name,
      verdict,
      reasons,
      passDelta,
      costPerPassedDeltaPct,
      projectedMonthlyBaselineMicroUsd: projBase,
      projectedMonthlyCandidateMicroUsd: projCand,
      projectedMonthlySavingsMicroUsd: projSav,
      ...(calibratedMonthly ? { calibratedMonthly } : {}),
      ...(calibrationFlags ? { calibrationFlags } : {}),
    };
  }
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

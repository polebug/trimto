import type { LedgerAggregation } from "./ledger.js";
import {
  type BenchCalibratedMonthlyEstimate,
  type BenchCalibrationFlag,
  type BenchProductionCalibration,
  type BenchResult,
  type BenchVariantConfig,
  type BenchVariantSummary,
  type CanonicalToolEvent,
  type Finding,
  type TokenTotals,
  known,
} from "./types.js";
import { evaluateVariantVerdict } from "./verdict.js";

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function sumOutcomeTokens(summary: BenchVariantSummary): TokenTotals {
  let uncachedInput = 0;
  let cacheRead = 0;
  let cacheWriteShort = 0;
  let cacheWriteLong = 0;
  let output = 0;
  let reasoning = 0;
  for (const o of summary.outcomes) {
    uncachedInput += o.tokens.uncachedInput;
    cacheRead += o.tokens.cacheRead;
    cacheWriteShort += o.tokens.cacheWriteShort;
    cacheWriteLong += o.tokens.cacheWriteLong;
    output += o.tokens.output;
    reasoning += o.tokens.reasoning;
  }
  return { uncachedInput, cacheRead, cacheWriteShort, cacheWriteLong, output, reasoning };
}

function totalInputOf(t: TokenTotals): number {
  return t.uncachedInput + t.cacheRead + t.cacheWriteShort + t.cacheWriteLong;
}

const CACHE_WRITE_ROOT_KEYS = new Set([
  "cache_write_cost_dominance",
  "cold_history_cache_write",
  "sliding_window_prefix_bust",
]);

const LOOP_ROOT_KEYS = new Set(["unbounded_agent_loop", "runaway_agent_loop"]);

function impliesAuxiliaryOverhead(targetRootKey: string | undefined, cand: BenchVariantSummary): boolean {
  const rk = (targetRootKey ?? "").toLowerCase();
  if (
    CACHE_WRITE_ROOT_KEYS.has(rk) ||
    rk === "long_context_pricing_cliff" ||
    rk === "oversized_tool_output"
  ) {
    return true;
  }
  const text = `${cand.name} ${cand.description ?? ""}`.toLowerCase();
  return /\b(?:summary|summariz|compact|compress|route|router|fallback|lookup|project(?:ion)?)\b/.test(text);
}

function impliesPrefixMutation(
  targetRootKey: string | undefined,
  cand: BenchVariantSummary,
  variantConfig?: BenchVariantConfig,
): boolean {
  if (variantConfig?.invalidatesPrefixCache) return true;
  const rk = (targetRootKey ?? "").toLowerCase();
  if (CACHE_WRITE_ROOT_KEYS.has(rk) || rk === "long_context_pricing_cliff") return true;
  const text = `${cand.name} ${cand.description ?? ""}`.toLowerCase();
  return /\b(?:summary|summariz|compact|compress|rolling|slice|drop)\b/.test(text);
}

/**
 * Derive a production spend & traffic-mix anchor for a specific feature (+ optional root cause)
 * directly from real runtime traces & detector findings.
 */
export function buildProductionCalibrationFromLedger(opts: {
  readonly feature: string;
  readonly functionId?: string;
  readonly targetRootKey?: string;
  readonly ledger: LedgerAggregation;
  readonly toolEvents?: readonly CanonicalToolEvent[];
  readonly findings?: readonly Finding[];
  readonly windowDays: number;
  readonly volumeUnit?: "calls" | "runs";
}): BenchProductionCalibration | undefined {
  const keysToTry = [opts.feature, opts.functionId].filter((k): k is string => Boolean(k && k.trim()));
  let matchedFeatureKey: string | undefined;
  for (const k of keysToTry) {
    if (opts.ledger.byFeature[k]) {
      matchedFeatureKey = k;
      break;
    }
  }
  if (!matchedFeatureKey) return undefined;

  const breakdown = opts.ledger.byFeature[matchedFeatureKey];
  if (breakdown.costMicroUsd.kind !== "known" || breakdown.costMicroUsd.value <= 0) {
    return undefined;
  }

  const featureWindowSpend = breakdown.costMicroUsd.value;
  const monthScale = 30 / Math.max(1, opts.windowDays);
  const prodMonthlyFeatureSpendMicroUsd = Math.round(featureWindowSpend * monthScale);

  const rk = (opts.targetRootKey ?? "").toLowerCase();
  const volumeUnit: "calls" | "runs" =
    opts.volumeUnit ??
    (LOOP_ROOT_KEYS.has(rk) && breakdown.traces > 0 ? "runs" : "calls");

  const featEvents = opts.ledger.pricedEvents.filter(
    (pe) => (pe.event.functionId ?? pe.event.feature) === matchedFeatureKey,
  );
  const sumCost = (arr: typeof featEvents) =>
    arr.reduce((s, pe) => s + (pe.priced.costMicroUsd.kind === "known" ? pe.priced.costMicroUsd.value : 0), 0);
  const countUnits = (arr: typeof featEvents): number => {
    if (volumeUnit === "runs") {
      const ids = new Set(arr.map((pe) => pe.event.traceId ?? pe.event.eventId));
      return ids.size;
    }
    return arr.length;
  };

  // Determine affected spend slice AND affected unit count strictly <= feature totals
  let affectedWindowSpend = featureWindowSpend;
  let affectedUnitCount = volumeUnit === "runs" ? Math.max(1, breakdown.traces) : Math.max(1, breakdown.calls);
  let anchorBasis = `Full ${matchedFeatureKey} spend (${opts.windowDays}d → 30d)`;

  const matchingFinding = (opts.findings ?? []).find(
    (f) =>
      opts.targetRootKey &&
      f.rootKey === opts.targetRootKey &&
      (f.featureKey === matchedFeatureKey || f.featureKey === opts.feature || f.featureKey === opts.functionId) &&
      f.currentSpendMicroUsd.kind === "known" &&
      f.currentSpendMicroUsd.value > 0,
  );

  // Estimate slice unit count from events matching the root-cause trigger so sampleSkew compares
  // bench fixtures against the AFFECTED slice's average cost (not diluted by unaffected short calls).
  if (rk === "long_context_pricing_cliff") {
    const cliffEvs = featEvents.filter(
      (pe) => pe.priced.appliedLongContextCliff || pe.event.totalInputTokens >= 200_000,
    );
    const cliffSpend = sumCost(cliffEvs);
    if (cliffSpend > 0) {
      affectedWindowSpend = Math.min(featureWindowSpend, cliffSpend);
      affectedUnitCount = Math.max(1, countUnits(cliffEvs));
      anchorBasis = `Long-context cliff calls (>=200k/272k) on \`${matchedFeatureKey}\``;
    }
  } else if (CACHE_WRITE_ROOT_KEYS.has(rk)) {
    const cwEvs = featEvents.filter(
      (pe) => pe.event.cacheWriteShortTokens + pe.event.cacheWriteLongTokens > 0,
    );
    const cwSpend =
      breakdown.costBucketsMicroUsd.cacheWriteShort + breakdown.costBucketsMicroUsd.cacheWriteLong;
    if (cwSpend > 0) {
      affectedWindowSpend = Math.min(featureWindowSpend, cwSpend);
      if (cwEvs.length > 0) affectedUnitCount = Math.max(1, countUnits(cwEvs));
      anchorBasis = `Cache-write spend slice on \`${matchedFeatureKey}\``;
    }
  } else if (rk === "oversized_tool_output" && opts.toolEvents && opts.toolEvents.length > 0) {
    const bigTraceIds = new Set(
      opts.toolEvents
        .filter((t) => (t.outputBytes ?? 0) >= 4096 && t.traceId)
        .map((t) => t.traceId!),
    );
    const bigEvs = featEvents.filter((pe) => pe.event.traceId && bigTraceIds.has(pe.event.traceId));
    const bigSpend = sumCost(bigEvs);
    if (bigSpend > 0) {
      affectedWindowSpend = Math.min(featureWindowSpend, bigSpend);
      affectedUnitCount = Math.max(1, countUnits(bigEvs));
      anchorBasis = `Runs containing >=4 KB tool outputs on \`${matchedFeatureKey}\``;
    }
  } else if (LOOP_ROOT_KEYS.has(rk)) {
    const stepsByTrace = new Map<string, number>();
    for (const pe of featEvents) {
      if (!pe.event.traceId) continue;
      stepsByTrace.set(pe.event.traceId, (stepsByTrace.get(pe.event.traceId) ?? 0) + 1);
    }
    const runawayEvs = featEvents.filter(
      (pe) => pe.event.traceId && (stepsByTrace.get(pe.event.traceId) ?? 0) >= 10,
    );
    const runawaySpend = sumCost(runawayEvs);
    if (runawaySpend > 0) {
      affectedWindowSpend = Math.min(featureWindowSpend, runawaySpend);
      affectedUnitCount = Math.max(1, countUnits(runawayEvs));
      anchorBasis = `Multi-step runs (>=10 steps) on \`${matchedFeatureKey}\``;
    }
  } else if (rk === "flagship_model_overprovisioning") {
    const flagEvs = featEvents.filter((pe) => pe.priced.rule?.tier === "flagship");
    const flagSpend = sumCost(flagEvs);
    if (flagSpend > 0) {
      affectedWindowSpend = Math.min(featureWindowSpend, flagSpend);
      affectedUnitCount = Math.max(1, countUnits(flagEvs));
      anchorBasis = `Flagship-tier calls on \`${matchedFeatureKey}\``;
    }
  }

  // Prefer matched detector finding's exact spend when narrower & available
  if (matchingFinding && matchingFinding.currentSpendMicroUsd.kind === "known") {
    const fSpend = Math.min(featureWindowSpend, matchingFinding.currentSpendMicroUsd.value);
    if (fSpend > 0 && fSpend <= affectedWindowSpend) {
      affectedWindowSpend = fSpend;
      anchorBasis = `Matched finding slice \`${opts.targetRootKey}\` on \`${matchedFeatureKey}\` (${opts.windowDays}d → 30d)`;
    }
  }

  const affectedMonthlySpendMicroUsd = Math.round(affectedWindowSpend * monthScale);
  const eligibleShare = clamp(affectedWindowSpend / featureWindowSpend, 0.005, 1.0);

  const prodMonthlyVolume = Math.round(affectedUnitCount * monthScale);
  const prodAvgCostPerUnitMicroUsd = Math.round(affectedWindowSpend / Math.max(1, affectedUnitCount));

  const totalIn = totalInputOf(breakdown.tokens);
  const prodCacheHitRate = totalIn > 0 ? clamp(breakdown.tokens.cacheRead / totalIn, 0, 1) : 0;

  const cb = breakdown.costBucketsMicroUsd;
  const cwTotal = cb.cacheWriteShort + cb.cacheWriteLong;
  const otherTotal = cb.longContextSurcharge + cb.tierSurcharge + cb.serverTool;
  const cbSum = cb.uncachedInput + cb.cacheRead + cwTotal + cb.output + otherTotal;

  const prodCostWeights =
    cbSum > 0
      ? {
          uncachedInput: cb.uncachedInput / cbSum,
          cacheRead: cb.cacheRead / cbSum,
          cacheWrite: cwTotal / cbSum,
          output: cb.output / cbSum,
          other: otherTotal / cbSum,
        }
      : { uncachedInput: 0.5, cacheRead: 0.1, cacheWrite: 0.1, output: 0.3, other: 0 };

  return {
    source: "traces",
    volumeUnit,
    prodMonthlyFeatureSpendMicroUsd,
    affectedMonthlySpendMicroUsd,
    eligibleShare,
    prodMonthlyVolume,
    prodAvgCostPerUnitMicroUsd,
    prodCacheHitRate,
    prodCostWeights,
    anchorBasis,
  };
}

/**
 * Calibrate candidate monthly savings against real production spend, cache hit rate,
 * sample skew, and auxiliary overhead so bench results never exaggerate real-world savings.
 */
export function calibrateCandidateSavings(opts: {
  readonly baseline: BenchVariantSummary;
  readonly candidate: BenchVariantSummary;
  readonly calibration: BenchProductionCalibration;
  readonly targetRootKey?: string;
  readonly variantConfig?: BenchVariantConfig;
  readonly costPerPassedDeltaPct: number | null;
}): BenchCalibratedMonthlyEstimate {
  const { baseline, candidate, calibration, targetRootKey, variantConfig } = opts;
  const flags: BenchCalibrationFlag[] = [];

  // 1. Sample skew check: bench baseline avg cost/case vs affected production slice avg cost/unit
  const benchBaseAvg =
    baseline.totalCostMicroUsd.kind === "known" && baseline.total > 0
      ? baseline.totalCostMicroUsd.value / baseline.total
      : null;
  const sampleSkewRatio =
    benchBaseAvg !== null && calibration.prodAvgCostPerUnitMicroUsd > 0
      ? Math.round((benchBaseAvg / calibration.prodAvgCostPerUnitMicroUsd) * 100) / 100
      : null;
  if (sampleSkewRatio !== null && (sampleSkewRatio >= 1.5 || sampleSkewRatio <= 0.5)) {
    flags.push("SAMPLE_SKEW");
  }

  // 2. Cold-cache bias check: production has warm cache (>=40%) while bench ran cold (<10%)
  const baseTok = sumOutcomeTokens(baseline);
  const candTok = sumOutcomeTokens(candidate);
  const baseIn = totalInputOf(baseTok);
  const candIn = totalInputOf(candTok);
  const benchCacheHit = baseIn > 0 ? baseTok.cacheRead / baseIn : 0;
  if (calibration.prodCacheHitRate >= 0.4 && benchCacheHit < 0.1) {
    flags.push("COLD_CACHE_BIAS");
  }

  // 3. Unaccounted auxiliary overhead check (summarizer / router / fallback lookup)
  const hasReportedOverhead =
    candidate.outcomes.some((o) => (o.overheadCostMicroUsd ?? 0) > 0) ||
    (variantConfig?.overheadCostPerCallUsd ?? 0) > 0;
  const needsOverhead = impliesAuxiliaryOverhead(targetRootKey, candidate);
  if (needsOverhead && !hasReportedOverhead) {
    flags.push("UNACCOUNTED_OVERHEAD");
  }

  // 4. Small sample size warning
  if (baseline.total < 10) {
    flags.push("SMALL_SAMPLE");
  }

  const affectedBase = calibration.affectedMonthlySpendMicroUsd;
  const rawDeltaPct = opts.costPerPassedDeltaPct ?? 0;
  const rawReduction = -rawDeltaPct / 100; // positive = savings, negative = cost increase

  // Cost increased or flat -> preserve honest negative/zero delta without optimistic clamping
  if (rawReduction <= 0) {
    const increaseRatio = Math.abs(rawReduction);
    const extraMicro = Math.round(affectedBase * increaseRatio);
    return {
      affectedMonthlyBaselineMicroUsd: affectedBase,
      afterMonthlyRangeMicroUsd: [affectedBase + extraMicro, affectedBase + extraMicro],
      savingsRangeMicroUsd: [-extraMicro, -extraMicro],
      effectiveReductionPctRange: [
        Math.round(rawReduction * 1000) / 10,
        Math.round(rawReduction * 1000) / 10,
      ],
      sampleSkewRatio,
      flags,
    };
  }

  const isModelSwitch =
    baseline.modelLabel.trim().toLowerCase() !== candidate.modelLabel.trim().toLowerCase();

  const inCut = baseIn > 0 ? clamp(1 - candIn / baseIn, -0.5, 0.98) : rawReduction;
  const baseOut = baseTok.output + baseTok.reasoning;
  const candOut = candTok.output + candTok.reasoning;
  const outCut = baseOut > 0 ? clamp(1 - candOut / baseOut, -0.5, 0.95) : 0;

  let expectedRed: number;
  let conservativeRed: number;

  if (isModelSwitch) {
    expectedRed = clamp(rawReduction, 0, 0.95);
    conservativeRed = expectedRed * (flags.includes("SMALL_SAMPLE") ? 0.8 : 0.9);
  } else {
    const w = calibration.prodCostWeights;
    const rk = (targetRootKey ?? "").toLowerCase();
    const prefixMutating = impliesPrefixMutation(targetRootKey, candidate, variantConfig);

    let warmBucketRed: number;
    if (rk === "long_context_pricing_cliff") {
      // Eliminating >200k/>272k cliff removes the 2x surcharge (~50% of cliff cost) plus input/output shrink
      const surchargeShare = Math.max(w.other, 0.4);
      const baseShare = 1 - surchargeShare;
      warmBucketRed =
        surchargeShare +
        baseShare *
          ((w.uncachedInput + w.cacheWrite + w.cacheRead) * Math.max(0, inCut) + w.output * outCut);
    } else if (CACHE_WRITE_ROOT_KEYS.has(rk)) {
      const inputWeight = clamp(w.uncachedInput + w.cacheWrite + w.cacheRead, 0.4, 0.95);
      warmBucketRed = inputWeight * Math.max(0, inCut) + w.output * outCut;
    } else {
      warmBucketRed =
        (w.uncachedInput + w.cacheWrite) * Math.max(0, inCut) +
        w.cacheRead * Math.max(0, inCut) +
        w.output * outCut;
    }

    expectedRed = Math.min(rawReduction, Math.max(0, warmBucketRed));

    if (flags.includes("COLD_CACHE_BIAS")) {
      const warmDamp = prefixMutating ? 0.72 : 0.82;
      expectedRed *= warmDamp;
    }

    if (sampleSkewRatio !== null && sampleSkewRatio >= 1.5) {
      const skewFactor = clamp(1 / Math.pow(sampleSkewRatio, 0.25), 0.65, 0.92);
      expectedRed *= skewFactor;
    }

    if (flags.includes("UNACCOUNTED_OVERHEAD")) {
      const overheadRetention = prefixMutating ? 0.85 : 0.88;
      expectedRed *= overheadRetention;
    }

    let consRatio = 0.72;
    if (prefixMutating) consRatio *= 0.88;
    if (flags.includes("UNACCOUNTED_OVERHEAD")) consRatio *= 0.9;
    if (flags.includes("SMALL_SAMPLE")) consRatio *= 0.88;
    conservativeRed = expectedRed * clamp(consRatio, 0.45, 0.85);
  }

  expectedRed = clamp(expectedRed, 0, 0.95);
  conservativeRed = clamp(conservativeRed, 0, expectedRed);

  const savLo = Math.min(affectedBase, Math.round(affectedBase * conservativeRed));
  const savHi = Math.min(affectedBase, Math.round(affectedBase * expectedRed));
  const afterBest = Math.max(0, affectedBase - savHi);
  const afterCons = Math.max(0, affectedBase - savLo);

  return {
    affectedMonthlyBaselineMicroUsd: affectedBase,
    afterMonthlyRangeMicroUsd: [afterBest, afterCons],
    savingsRangeMicroUsd: [savLo, savHi],
    effectiveReductionPctRange: [
      Math.round(conservativeRed * 1000) / 10,
      Math.round(expectedRed * 1000) / 10,
    ],
    sampleSkewRatio,
    flags,
  };
}

/**
 * Re-calibrate a completed BenchResult against a real AuditReport ledger so
 * `trimto audit --traces <file> --bench <path>` always produces trace-anchored,
 * non-exaggerated monthly savings even if `bench` originally ran standalone.
 */
export function recalibrateBenchResultWithLedger(
  result: BenchResult,
  ledger: LedgerAggregation,
  toolEvents: readonly CanonicalToolEvent[],
  findings: readonly Finding[],
  windowDays: number,
): BenchResult {
  const calibration = buildProductionCalibrationFromLedger({
    feature: result.feature,
    functionId: result.functionId,
    targetRootKey: result.targetRootKey,
    ledger,
    toolEvents,
    findings,
    windowDays,
    volumeUnit: result.calibration?.volumeUnit,
  });

  if (!calibration) {
    // Still surface honest UNANCHORED / SMALL_SAMPLE flags when no priced trace anchor exists
    const standaloneFlags: BenchCalibrationFlag[] = ["UNANCHORED"];
    if (result.baseline.total < 10) standaloneFlags.push("SMALL_SAMPLE");
    return {
      ...result,
      verdicts: result.verdicts.map((v) => ({
        ...v,
        calibrationFlags: v.calibrationFlags ?? standaloneFlags,
      })),
    };
  }

  const recalibratedVerdicts = result.candidates.map((cand) =>
    evaluateVariantVerdict(result.baseline, cand, {
      budgetTripped: result.budgetTripped,
      monthlyCalls: calibration.prodMonthlyVolume,
      targetRootKey: result.targetRootKey,
      calibration,
    }),
  );

  return {
    ...result,
    calibration,
    monthlyCalls: calibration.prodMonthlyVolume,
    verdicts: recalibratedVerdicts.map((v) => ({
      ...v,
      projectedMonthlyBaselineMicroUsd: v.calibratedMonthly
        ? known(v.calibratedMonthly.affectedMonthlyBaselineMicroUsd)
        : v.projectedMonthlyBaselineMicroUsd,
    })),
  };
}

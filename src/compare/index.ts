import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildLedger } from "../core/ledger.js";
import { type PriceCatalog, loadPriceCatalog } from "../core/pricing.js";
import { redactCompareResult } from "../core/redact.js";
import type {
  BenchResult,
  CanonicalLlmEvent,
  CompareFeatureDelta,
  CompareFlag,
  CompareResult,
  CompareVerdictKind,
  CompareWindowMetrics,
  ReplayResult,
} from "../core/types.js";
import { loadTraces, loadTracesFromText } from "../traces/index.js";

export interface RunCompareOptions {
  readonly beforePath?: string;
  readonly afterPath?: string;
  readonly beforeText?: string;
  readonly afterText?: string;
  /** Alternative to before/after: a single continuous trace file split at `splitAt`. */
  readonly tracesPath?: string;
  readonly tracesText?: string;
  /** ISO-8601 timestamp or epoch ms marking deploy / flag-flip cutoff. */
  readonly splitAt?: string | number;
  /** Optional rollout transition buffer (minutes after splitAt) excluded from after-window. */
  readonly excludeWarmupMins?: number;
  readonly featureFilter?: string;
  /** Path to a pre-deploy replay or bench result.json to compare expected vs realized savings. */
  readonly expectPath?: string;
  /** Explicit expected unit-cost delta percentage (negative = savings, e.g. -25). */
  readonly expectedDeltaPct?: number;
  readonly minCalls?: number;
  readonly minHours?: number;
  readonly priceCatalogPath?: string;
  readonly share?: boolean;
}

function parseTimestampMs(raw: string | number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --split-at timestamp: "${raw}". Use ISO-8601 (e.g. 2026-12-22T00:00:00Z) or epoch ms.`);
  }
  return parsed;
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return Math.round(sorted[idx]);
}

function extractExpectationFromFile(expectPath: string): { pct: number; label: string } | null {
  const abs = resolve(expectPath);
  if (!existsSync(abs)) return null;
  try {
    const raw = JSON.parse(readFileSync(abs, "utf8")) as Partial<ReplayResult> | Partial<BenchResult>;
    if (raw.schemaVersion === "trimto.replay.v1" && Array.isArray(raw.verdicts)) {
      const verified = raw.verdicts
        .filter((v) => v.verdict === "COST_VERIFIED")
        .sort((a, b) => a.dailyDeltaPct - b.dailyDeltaPct)[0];
      if (verified) {
        return {
          pct: verified.dailyDeltaPct,
          label: `replay:${verified.variantName} (${verified.dailyDeltaPct.toFixed(1)}%)`,
        };
      }
    }
    if (raw.schemaVersion === "trimto.bench.v2" && Array.isArray(raw.verdicts)) {
      const improved = raw.verdicts.find((v) => v.verdict === "IMPROVED");
      if (improved?.calibratedMonthly) {
        const [lo, hi] = improved.calibratedMonthly.effectiveReductionPctRange;
        const mid = -Math.round(((lo + hi) / 2) * 10) / 10;
        return {
          pct: mid,
          label: `bench:${improved.variantName} (-${lo.toFixed(0)}%–${hi.toFixed(0)}%)`,
        };
      }
      if (improved && improved.costPerPassedDeltaPct !== null) {
        return {
          pct: improved.costPerPassedDeltaPct,
          label: `bench:${improved.variantName} (${improved.costPerPassedDeltaPct.toFixed(1)}%)`,
        };
      }
    }
  } catch {
    // Ignore unreadable expectation file
  }
  return null;
}

function filterByFeature(events: readonly CanonicalLlmEvent[], featureFilter?: string): CanonicalLlmEvent[] {
  if (!featureFilter?.trim()) return [...events];
  const key = featureFilter.trim();
  return events.filter((e) => e.functionId === key || e.feature === key);
}

function summarizeWindow(
  label: string,
  events: readonly CanonicalLlmEvent[],
  catalog: PriceCatalog,
): {
  metrics: CompareWindowMetrics;
  byFeature: Map<
    string,
    {
      calls: number;
      runs: number;
      costMicroUsd: number;
      cacheReadTokens: number;
      totalInputTokens: number;
      cacheWriteCostMicroUsd: number;
      errorCalls: number;
    }
  >;
  modelShares: Map<string, number>;
} {
  const ledger = buildLedger([...events], catalog);
  const priced = ledger.pricedEvents;
  const calls = priced.length;

  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = 0;
  let totalCost = 0;
  let bUncached = 0;
  let bCacheRead = 0;
  let bCacheWrite = 0;
  let bOutput = 0;
  let bCliff = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let cliffCalls = 0;
  let errorCalls = 0;
  const runIds = new Set<string>();
  const sessionIds = new Set<string>();
  const latencies: number[] = [];
  const modelCounts = new Map<string, number>();

  const featAccum = new Map<
    string,
    {
      calls: number;
      runs: Set<string>;
      costMicroUsd: number;
      cacheReadTokens: number;
      totalInputTokens: number;
      cacheWriteCostMicroUsd: number;
      errorCalls: number;
    }
  >();

  for (const pe of priced) {
    const ev = pe.event;
    if (ev.timestampMs < minTs) minTs = ev.timestampMs;
    if (ev.timestampMs > maxTs) maxTs = ev.timestampMs;

    const evCost = pe.priced.costMicroUsd.kind === "known" ? pe.priced.costMicroUsd.value : 0;
    const buckets = pe.priced.buckets;
    const cwCost = buckets.cacheWriteShort + buckets.cacheWriteLong;

    totalCost += evCost;
    bUncached += buckets.uncachedInput;
    bCacheRead += buckets.cacheRead;
    bCacheWrite += cwCost;
    bOutput += buckets.output;
    bCliff += buckets.longContextSurcharge;

    totalInputTokens += ev.totalInputTokens;
    totalCacheReadTokens += ev.cacheReadTokens;
    totalOutputTokens += ev.outputTokens;
    if (buckets.longContextSurcharge > 0) cliffCalls += 1;
    if (ev.status === "error" || ev.status === "timeout") errorCalls += 1;
    if (ev.durationMs !== undefined && ev.durationMs > 0) latencies.push(ev.durationMs);

    const rKey = ev.traceId ?? ev.eventId;
    runIds.add(rKey);
    if (ev.sessionId) sessionIds.add(ev.sessionId);
    modelCounts.set(ev.modelId, (modelCounts.get(ev.modelId) ?? 0) + 1);

    const feat = ev.functionId ?? ev.feature ?? "unattributed";
    let f = featAccum.get(feat);
    if (!f) {
      f = {
        calls: 0,
        runs: new Set<string>(),
        costMicroUsd: 0,
        cacheReadTokens: 0,
        totalInputTokens: 0,
        cacheWriteCostMicroUsd: 0,
        errorCalls: 0,
      };
      featAccum.set(feat, f);
    }
    f.calls += 1;
    f.runs.add(rKey);
    f.costMicroUsd += evCost;
    f.cacheReadTokens += ev.cacheReadTokens;
    f.totalInputTokens += ev.totalInputTokens;
    f.cacheWriteCostMicroUsd += cwCost;
    if (ev.status === "error" || ev.status === "timeout") f.errorCalls += 1;
  }

  latencies.sort((a, b) => a - b);
  const spanMs = Number.isFinite(minTs) && maxTs > minTs ? maxTs - minTs : 0;
  const spanHours = calls > 0 ? Math.max(1 / 60, spanMs / 3_600_000) : 0;
  const spanDays = calls > 0 ? Math.max(1 / 24, spanMs / 86_400_000) : 0;
  const runs = runIds.size;
  const sessions = sessionIds.size;
  const denomCalls = Math.max(1, calls);
  const denomRuns = Math.max(1, runs);

  const byFeature = new Map<
    string,
    {
      calls: number;
      runs: number;
      costMicroUsd: number;
      cacheReadTokens: number;
      totalInputTokens: number;
      cacheWriteCostMicroUsd: number;
      errorCalls: number;
    }
  >();
  for (const [k, v] of featAccum) {
    byFeature.set(k, {
      calls: v.calls,
      runs: v.runs.size,
      costMicroUsd: v.costMicroUsd,
      cacheReadTokens: v.cacheReadTokens,
      totalInputTokens: v.totalInputTokens,
      cacheWriteCostMicroUsd: v.cacheWriteCostMicroUsd,
      errorCalls: v.errorCalls,
    });
  }

  const modelShares = new Map<string, number>();
  for (const [m, c] of modelCounts) modelShares.set(m, c / denomCalls);

  return {
    metrics: {
      label,
      spanDays: Math.round(spanDays * 100) / 100,
      spanHours: Math.round(spanHours * 10) / 10,
      calls,
      runs,
      sessions,
      totalCostMicroUsd: totalCost,
      dailyCostMicroUsd: spanDays > 0 ? Math.round(totalCost / spanDays) : 0,
      costPer1kCallsMicroUsd: calls > 0 ? Math.round((totalCost / calls) * 1000) : 0,
      costPerRunMicroUsd: runs > 0 ? Math.round(totalCost / runs) : 0,
      costPerSessionMicroUsd: sessions > 0 ? Math.round(totalCost / sessions) : null,
      cacheHitRate: totalInputTokens > 0 ? totalCacheReadTokens / totalInputTokens : 0,
      cacheWritePer1kCallsMicroUsd: calls > 0 ? Math.round((bCacheWrite / calls) * 1000) : 0,
      cliffRate: calls > 0 ? cliffCalls / calls : 0,
      avgInputTokens: calls > 0 ? Math.round(totalInputTokens / calls) : 0,
      avgOutputTokens: calls > 0 ? Math.round(totalOutputTokens / calls) : 0,
      avgStepsPerRun: runs > 0 ? Math.round((calls / denomRuns) * 100) / 100 : 0,
      errorRate: calls > 0 ? errorCalls / calls : 0,
      p50LatencyMs: percentile(latencies, 0.5),
      p95LatencyMs: percentile(latencies, 0.95),
      bucketsPer1kCallsMicroUsd: {
        uncachedInput: calls > 0 ? Math.round((bUncached / calls) * 1000) : 0,
        cacheRead: calls > 0 ? Math.round((bCacheRead / calls) * 1000) : 0,
        cacheWrite: calls > 0 ? Math.round((bCacheWrite / calls) * 1000) : 0,
        output: calls > 0 ? Math.round((bOutput / calls) * 1000) : 0,
        cliffSurcharge: calls > 0 ? Math.round((bCliff / calls) * 1000) : 0,
      },
    },
    byFeature,
    modelShares,
  };
}

function totalVariationPct(a: Map<string, number>, b: Map<string, number>): number {
  const keys = new Set([...a.keys(), ...b.keys()]);
  let l1 = 0;
  for (const k of keys) {
    l1 += Math.abs((a.get(k) ?? 0) - (b.get(k) ?? 0));
  }
  return Math.round(0.5 * l1 * 1000) / 10;
}

export function runCompare(opts: RunCompareOptions): CompareResult {
  const catalog = loadPriceCatalog(opts.priceCatalogPath);

  let beforeEvents: CanonicalLlmEvent[];
  let afterEvents: CanonicalLlmEvent[];
  let beforeSource: string;
  let afterSource: string;
  let splitAtIso: string | undefined;

  if (opts.tracesPath || opts.tracesText) {
    if (opts.splitAt === undefined || String(opts.splitAt).trim() === "") {
      throw new Error("When comparing a single trace file (--traces), you must provide --split-at <ISO timestamp>.");
    }
    const splitMs = parseTimestampMs(opts.splitAt);
    const warmupMs = Math.max(0, opts.excludeWarmupMins ?? 0) * 60_000;
    splitAtIso = new Date(splitMs).toISOString();
    const loaded = opts.tracesPath
      ? loadTraces(opts.tracesPath, catalog)
      : loadTracesFromText(opts.tracesText!, catalog, { sourceLabel: "<pasted-traces>" });
    beforeEvents = loaded.llmEvents.filter((e) => e.timestampMs < splitMs);
    afterEvents = loaded.llmEvents.filter((e) => e.timestampMs >= splitMs + warmupMs);
    beforeSource = `${loaded.sourcePath} (< ${splitAtIso})`;
    afterSource = `${loaded.sourcePath} (>= ${new Date(splitMs + warmupMs).toISOString()})`;
  } else if ((opts.beforePath || opts.beforeText) && (opts.afterPath || opts.afterText)) {
    const bLoaded = opts.beforePath
      ? loadTraces(opts.beforePath, catalog)
      : loadTracesFromText(opts.beforeText!, catalog, { sourceLabel: "<before-text>" });
    const aLoaded = opts.afterPath
      ? loadTraces(opts.afterPath, catalog)
      : loadTracesFromText(opts.afterText!, catalog, { sourceLabel: "<after-text>" });
    beforeEvents = bLoaded.llmEvents;
    afterEvents = aLoaded.llmEvents;
    beforeSource = bLoaded.sourcePath;
    afterSource = aLoaded.sourcePath;
  } else {
    throw new Error("Provide either (--before <file> --after <file>) or (--traces <file> --split-at <ISO>).");
  }

  beforeEvents = filterByFeature(beforeEvents, opts.featureFilter);
  afterEvents = filterByFeature(afterEvents, opts.featureFilter);

  const bSum = summarizeWindow("before", beforeEvents, catalog);
  const aSum = summarizeWindow("after", afterEvents, catalog);
  const before = bSum.metrics;
  const after = aSum.metrics;

  const rawUnitCostDeltaPct =
    before.costPer1kCallsMicroUsd > 0
      ? Math.round(
          ((after.costPer1kCallsMicroUsd - before.costPer1kCallsMicroUsd) / before.costPer1kCallsMicroUsd) * 1000,
        ) / 10
      : 0;

  // Compute feature shares & Laspeyres mix-adjusted unit cost delta
  const beforeFeatShares = new Map<string, number>();
  const afterFeatShares = new Map<string, number>();
  for (const [k, v] of bSum.byFeature) beforeFeatShares.set(k, v.calls / Math.max(1, before.calls));
  for (const [k, v] of aSum.byFeature) afterFeatShares.set(k, v.calls / Math.max(1, after.calls));

  const featureMixShiftPct = totalVariationPct(beforeFeatShares, afterFeatShares);
  const modelMixShiftPct = totalVariationPct(bSum.modelShares, aSum.modelShares);

  let laspBefore = 0;
  let laspAfter = 0;
  let commonShare = 0;
  const byFeature: CompareFeatureDelta[] = [];

  const allFeatures = new Set([...bSum.byFeature.keys(), ...aSum.byFeature.keys()]);
  for (const feat of allFeatures) {
    const bf = bSum.byFeature.get(feat);
    const af = aSum.byFeature.get(feat);
    const bCalls = bf?.calls ?? 0;
    const aCalls = af?.calls ?? 0;
    const bShare = bCalls / Math.max(1, before.calls);
    const aShare = aCalls / Math.max(1, after.calls);
    const bPer1k = bCalls > 0 ? Math.round(((bf!.costMicroUsd) / bCalls) * 1000) : 0;
    const aPer1k = aCalls > 0 ? Math.round(((af!.costMicroUsd) / aCalls) * 1000) : 0;
    const unitDelta = bPer1k > 0 && aCalls > 0 ? Math.round(((aPer1k - bPer1k) / bPer1k) * 1000) / 10 : 0;

    if (bCalls > 0 && aCalls > 0 && bPer1k > 0) {
      laspBefore += bShare * bPer1k;
      laspAfter += bShare * aPer1k;
      commonShare += bShare;
    }

    const bHit = bf && bf.totalInputTokens > 0 ? bf.cacheReadTokens / bf.totalInputTokens : 0;
    const aHit = af && af.totalInputTokens > 0 ? af.cacheReadTokens / af.totalInputTokens : 0;
    const bCw1k = bCalls > 0 ? (bf!.cacheWriteCostMicroUsd / bCalls) * 1000 : 0;
    const aCw1k = aCalls > 0 ? (af!.cacheWriteCostMicroUsd / aCalls) * 1000 : 0;
    const cwDeltaPct = bCw1k > 0 && aCalls > 0 ? Math.round(((aCw1k - bCw1k) / bCw1k) * 1000) / 10 : null;
    const bSteps = bf && bf.runs > 0 ? bf.calls / bf.runs : 0;
    const aSteps = af && af.runs > 0 ? af.calls / af.runs : 0;
    const stepsDelta = bSteps > 0 && aSteps > 0 ? Math.round(((aSteps - bSteps) / bSteps) * 1000) / 10 : null;
    const bErr = bCalls > 0 ? bf!.errorCalls / bCalls : 0;
    const aErr = aCalls > 0 ? af!.errorCalls / aCalls : 0;

    byFeature.push({
      feature: feat,
      beforeCalls: bCalls,
      afterCalls: aCalls,
      beforeShare: Math.round(bShare * 1000) / 1000,
      afterShare: Math.round(aShare * 1000) / 1000,
      beforeDailyMicroUsd: before.spanDays > 0 ? Math.round((bf?.costMicroUsd ?? 0) / before.spanDays) : 0,
      afterDailyMicroUsd: after.spanDays > 0 ? Math.round((af?.costMicroUsd ?? 0) / after.spanDays) : 0,
      beforePer1kMicroUsd: bPer1k,
      afterPer1kMicroUsd: aPer1k,
      unitCostDeltaPct: unitDelta,
      cacheHitDeltaPp: Math.round((aHit - bHit) * 1000) / 10,
      cacheWritePer1kDeltaPct: cwDeltaPct,
      avgStepsDeltaPct: stepsDelta,
      errorRateDeltaPp: Math.round((aErr - bErr) * 1000) / 10,
    });
  }

  byFeature.sort(
    (x, y) => Math.max(y.beforeDailyMicroUsd, y.afterDailyMicroUsd) - Math.max(x.beforeDailyMicroUsd, x.afterDailyMicroUsd),
  );

  const mixAdjustedUnitCostDeltaPct =
    commonShare >= 0.5 && laspBefore > 0
      ? Math.round(((laspAfter - laspBefore) / laspBefore) * 1000) / 10
      : null;

  const flags: CompareFlag[] = [];
  const minCalls = opts.minCalls ?? 200;
  const minHours = opts.minHours ?? 6;

  if (before.calls < minCalls || after.calls < minCalls) flags.push("INSUFFICIENT_CALLS");
  if (after.spanHours < minHours || before.spanHours < minHours) flags.push("INSUFFICIENT_DURATION");
  if (!opts.featureFilter && featureMixShiftPct >= 20) flags.push("MIX_SHIFT_WARNING");
  if (before.avgStepsPerRun > 0 && after.avgStepsPerRun >= before.avgStepsPerRun * 1.2 && after.avgStepsPerRun - before.avgStepsPerRun >= 0.4) {
    flags.push("STEP_INFLATION");
  }
  if (after.errorRate - before.errorRate >= 0.03) flags.push("ERROR_RATE_SPIKE");
  if (
    before.p95LatencyMs !== null &&
    after.p95LatencyMs !== null &&
    after.p95LatencyMs >= before.p95LatencyMs * 1.35 &&
    after.p95LatencyMs - before.p95LatencyMs >= 500
  ) {
    flags.push("LATENCY_REGRESSION");
  }
  if (before.cacheHitRate >= 0.3 && before.cacheHitRate - after.cacheHitRate >= 0.08) {
    flags.push("CACHE_HIT_DROP");
  }

  const useMixAdjusted = !opts.featureFilter && featureMixShiftPct >= 20 && mixAdjustedUnitCostDeltaPct !== null;
  const effectiveUnitCostDeltaPct = useMixAdjusted ? mixAdjustedUnitCostDeltaPct! : rawUnitCostDeltaPct;

  // Resolve expectation
  let expectedDeltaPct = opts.expectedDeltaPct;
  let expectedSourceLabel: string | undefined;
  if (expectedDeltaPct === undefined && opts.expectPath) {
    const exp = extractExpectationFromFile(opts.expectPath);
    if (exp) {
      expectedDeltaPct = exp.pct;
      expectedSourceLabel = exp.label;
    }
  } else if (expectedDeltaPct !== undefined) {
    expectedSourceLabel = `target (${expectedDeltaPct.toFixed(1)}%)`;
  }

  // Annualized 30d dollar impact evaluated at post-deploy traffic volume using effective unit cost change
  const effectiveRatio = 1 + effectiveUnitCostDeltaPct / 100;
  const counterfactualAfterDaily =
    effectiveRatio > 0.05 ? Math.round(after.dailyCostMicroUsd / effectiveRatio) : after.dailyCostMicroUsd;
  const annualizedDeltaMicroUsd = Math.round((after.dailyCostMicroUsd - counterfactualAfterDaily) * 30);

  // Verdict adjudication
  const reasons: string[] = [];
  let verdict: CompareVerdictKind;

  if (flags.includes("INSUFFICIENT_CALLS") || flags.includes("INSUFFICIENT_DURATION")) {
    verdict = "INSUFFICIENT_DATA";
    reasons.push(
      `Sample below confidence gate (before: ${before.calls} calls / ${before.spanHours}h, after: ${after.calls} calls / ${after.spanHours}h; need >=${minCalls} calls & >=${minHours}h).`,
    );
  } else if (
    effectiveUnitCostDeltaPct >= 3.0 ||
    (flags.includes("ERROR_RATE_SPIKE") && effectiveUnitCostDeltaPct > -5.0)
  ) {
    verdict = "PROD_REGRESSION";
    const drivers: string[] = [];
    if (effectiveUnitCostDeltaPct >= 3.0) {
      drivers.push(`normalized unit cost +${effectiveUnitCostDeltaPct.toFixed(1)}%`);
    }
    if (flags.includes("CACHE_HIT_DROP")) {
      drivers.push(`cache hit dropped ${(before.cacheHitRate * 100).toFixed(1)}% -> ${(after.cacheHitRate * 100).toFixed(1)}%`);
    }
    if (flags.includes("STEP_INFLATION")) {
      drivers.push(`avg steps/run ${before.avgStepsPerRun.toFixed(2)} -> ${after.avgStepsPerRun.toFixed(2)}`);
    }
    if (flags.includes("ERROR_RATE_SPIKE")) {
      drivers.push(`error rate ${(before.errorRate * 100).toFixed(1)}% -> ${(after.errorRate * 100).toFixed(1)}%`);
    }
    reasons.push(`Production regression detected (${drivers.join("; ")}) — consider toggling feature flag off or rolling back.`);
  } else if (expectedDeltaPct !== undefined && expectedDeltaPct < -2.0) {
    const realizedShare = effectiveUnitCostDeltaPct / expectedDeltaPct;
    if (effectiveUnitCostDeltaPct <= -3.0 && realizedShare >= 0.5) {
      verdict = "SAVINGS_REALIZED";
      reasons.push(
        `Normalized unit cost ${effectiveUnitCostDeltaPct.toFixed(1)}% (${useMixAdjusted ? "mix-adjusted" : "raw"}) achieved ${Math.round(realizedShare * 100)}% of expected ${expectedDeltaPct.toFixed(1)}% savings.`,
      );
    } else if (effectiveUnitCostDeltaPct < -1.0) {
      verdict = "BELOW_EXPECTATION";
      reasons.push(
        `Realized ${effectiveUnitCostDeltaPct.toFixed(1)}% unit cost reduction, below expected ${expectedDeltaPct.toFixed(1)}% (${Math.round(Math.max(0, realizedShare) * 100)}% realization).`,
      );
    } else {
      verdict = "NO_CHANGE";
      reasons.push(
        `Normalized unit cost changed ${effectiveUnitCostDeltaPct >= 0 ? "+" : ""}${effectiveUnitCostDeltaPct.toFixed(1)}%, missing expected ${expectedDeltaPct.toFixed(1)}% savings.`,
      );
    }
  } else if (effectiveUnitCostDeltaPct <= -3.0) {
    verdict = "SAVINGS_REALIZED";
    reasons.push(
      `Verified ${effectiveUnitCostDeltaPct.toFixed(1)}% normalized unit cost reduction (${useMixAdjusted ? "mix-adjusted" : "raw"}; cache hit ${(before.cacheHitRate * 100).toFixed(1)}% -> ${(after.cacheHitRate * 100).toFixed(1)}%).`,
    );
  } else {
    verdict = "NO_CHANGE";
    reasons.push(
      `Normalized unit cost stayed flat (${effectiveUnitCostDeltaPct >= 0 ? "+" : ""}${effectiveUnitCostDeltaPct.toFixed(1)}%, within +/-3% noise band).`,
    );
  }

  if (flags.includes("MIX_SHIFT_WARNING")) {
    reasons.push(
      `Feature traffic mix shifted ${featureMixShiftPct.toFixed(1)}% between windows (raw ${rawUnitCostDeltaPct >= 0 ? "+" : ""}${rawUnitCostDeltaPct.toFixed(1)}% vs mix-adjusted ${effectiveUnitCostDeltaPct >= 0 ? "+" : ""}${effectiveUnitCostDeltaPct.toFixed(1)}%).`,
    );
  }
  if (flags.includes("STEP_INFLATION") && verdict !== "PROD_REGRESSION") {
    reasons.push(`Watch out: avg steps/run increased ${before.avgStepsPerRun.toFixed(2)} -> ${after.avgStepsPerRun.toFixed(2)}.`);
  }
  if (flags.includes("LATENCY_REGRESSION")) {
    reasons.push(`Watch out: p95 latency rose ${before.p95LatencyMs}ms -> ${after.p95LatencyMs}ms.`);
  }

  const result: CompareResult = {
    schemaVersion: "trimto.compare.v1",
    generatedAt: new Date().toISOString(),
    beforeSource,
    afterSource,
    splitAtIso,
    featureFilter: opts.featureFilter,
    expectedDeltaPct,
    expectedSourceLabel,
    verdict,
    flags,
    before,
    after,
    rawUnitCostDeltaPct,
    mixAdjustedUnitCostDeltaPct,
    effectiveUnitCostDeltaPct,
    featureMixShiftPct,
    modelMixShiftPct,
    annualizedDeltaMicroUsd,
    byFeature,
    reasons,
  };

  return opts.share ? redactCompareResult(result) : result;
}

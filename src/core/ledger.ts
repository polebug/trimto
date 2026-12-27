import { type PriceCatalog, type PricedEventResult, priceEvent } from "./pricing.js";
import {
  type BucketBreakdown,
  type CanonicalLlmEvent,
  type CostBucketsMicroUsd,
  type LedgerHealthSummary,
  type OutlierRunSummary,
  type SteadyStateSummary,
  type TokenTotals,
  known,
  unavailable,
} from "./types.js";

export interface PricedLlmEvent {
  readonly event: CanonicalLlmEvent;
  readonly priced: PricedEventResult;
}

export interface LedgerAggregation {
  readonly pricedEvents: PricedLlmEvent[];
  readonly overall: BucketBreakdown;
  readonly byFeature: Record<string, BucketBreakdown>;
  readonly byModel: Record<string, BucketBreakdown>;
  readonly outlierRuns: OutlierRunSummary[];
  readonly ledgerHealth: Omit<LedgerHealthSummary, "uninstrumentedCallsites" | "totalCallsites" | "issues">;
  readonly steadyState: SteadyStateSummary;
}

interface MutableBucket {
  calls: number;
  traces: Set<string>;
  uncachedInput: number;
  cacheRead: number;
  cacheWriteShort: number;
  cacheWriteLong: number;
  output: number;
  reasoning: number;
  costMicroUsd: number;
  hasPriced: boolean;
  buckets: {
    uncachedInput: number;
    cacheRead: number;
    cacheWriteShort: number;
    cacheWriteLong: number;
    output: number;
    longContextSurcharge: number;
    tierSurcharge: number;
    serverTool: number;
    unallocated: number;
  };
  unpricedModels: Set<string>;
  errorCalls: number;
  durationSum: number;
  durationCount: number;
}

function createMutableBucket(): MutableBucket {
  return {
    calls: 0,
    traces: new Set<string>(),
    uncachedInput: 0,
    cacheRead: 0,
    cacheWriteShort: 0,
    cacheWriteLong: 0,
    output: 0,
    reasoning: 0,
    costMicroUsd: 0,
    hasPriced: false,
    buckets: {
      uncachedInput: 0,
      cacheRead: 0,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      output: 0,
      longContextSurcharge: 0,
      tierSurcharge: 0,
      serverTool: 0,
      unallocated: 0,
    },
    unpricedModels: new Set<string>(),
    errorCalls: 0,
    durationSum: 0,
    durationCount: 0,
  };
}

function addEventToBucket(b: MutableBucket, pe: PricedLlmEvent): void {
  const { event, priced } = pe;
  b.calls += 1;
  b.traces.add(event.traceId ?? event.sessionId ?? event.eventId);
  b.uncachedInput += event.inputTokens;
  b.cacheRead += event.cacheReadTokens;
  b.cacheWriteShort += event.cacheWriteShortTokens;
  b.cacheWriteLong += event.cacheWriteLongTokens;
  b.output += event.outputTokens;
  b.reasoning += event.reasoningTokens;
  if (event.status !== "ok") b.errorCalls += 1;
  if (typeof event.durationMs === "number" && event.durationMs >= 0) {
    b.durationSum += event.durationMs;
    b.durationCount += 1;
  }

  if (priced.cashCostMicroUsd.kind === "known") {
    b.hasPriced = true;
    b.costMicroUsd += priced.cashCostMicroUsd.value;
    if (priced.priceSource !== "subscription") {
      b.buckets.uncachedInput += priced.buckets.uncachedInput;
      b.buckets.cacheRead += priced.buckets.cacheRead;
      b.buckets.cacheWriteShort += priced.buckets.cacheWriteShort;
      b.buckets.cacheWriteLong += priced.buckets.cacheWriteLong;
      b.buckets.output += priced.buckets.output;
      b.buckets.longContextSurcharge += priced.buckets.longContextSurcharge;
      b.buckets.tierSurcharge += priced.buckets.tierSurcharge;
      b.buckets.serverTool += priced.buckets.serverTool;
      b.buckets.unallocated += priced.buckets.unallocated ?? 0;
    }
  } else {
    b.unpricedModels.add(event.modelId || "unknown");
  }
}

export function finalizeBucket(b: MutableBucket): BucketBreakdown {
  const tokens: TokenTotals = {
    uncachedInput: b.uncachedInput,
    cacheRead: b.cacheRead,
    cacheWriteShort: b.cacheWriteShort,
    cacheWriteLong: b.cacheWriteLong,
    output: b.output,
    reasoning: b.reasoning,
  };
  const costBucketsMicroUsd: CostBucketsMicroUsd = { ...b.buckets };
  return {
    calls: b.calls,
    traces: b.traces.size,
    tokens,
    costMicroUsd: b.hasPriced
      ? known(b.costMicroUsd)
      : unavailable(b.calls === 0 ? "no_runtime_traces" : "no_priced_calls"),
    costBucketsMicroUsd,
    unpricedModels: Array.from(b.unpricedModels).sort(),
    errorCalls: b.errorCalls,
    avgDurationMs: b.durationCount > 0 ? Math.round(b.durationSum / b.durationCount) : undefined,
  };
}

export function emptyBreakdown(): BucketBreakdown {
  return finalizeBucket(createMutableBucket());
}

export function featureKeyOf(ev: CanonicalLlmEvent): string {
  if (ev.functionId && ev.functionId.trim()) return ev.functionId.trim();
  if (ev.feature && ev.feature.trim()) return ev.feature.trim();
  return "unattributed";
}

export function totalTokensOf(t: TokenTotals): number {
  return (
    t.uncachedInput +
    t.cacheRead +
    t.cacheWriteShort +
    t.cacheWriteLong +
    t.output
  );
}

export function buildLedger(
  events: CanonicalLlmEvent[],
  catalog: PriceCatalog,
): LedgerAggregation {
  // L0-02: Deduplicate duplicate telemetry events sharing providerRequestId (+ iterationIndex)
  const seenProviderReq = new Set<string>();
  const dedupedEvents: CanonicalLlmEvent[] = [];
  let duplicateTelemetryEvents = 0;
  let duplicateTelemetrySpendMicroUsd = 0;

  for (const ev of events) {
    if (ev.providerRequestId) {
      const reqKey = `${ev.providerRequestId}::${ev.iterationIndex ?? 0}`;
      if (seenProviderReq.has(reqKey)) {
        duplicateTelemetryEvents += 1;
        const dupPriced = priceEvent(ev, catalog);
        if (dupPriced.cashCostMicroUsd.kind === "known") {
          duplicateTelemetrySpendMicroUsd += dupPriced.cashCostMicroUsd.value;
        }
        continue;
      }
      seenProviderReq.add(reqKey);
    }
    dedupedEvents.push(ev);
  }

  const pricedEvents: PricedLlmEvent[] = dedupedEvents.map((event) => ({
    event,
    priced: priceEvent(event, catalog),
  }));

  const overallMut = createMutableBucket();
  const byFeatureMut = new Map<string, MutableBucket>();
  const byModelMut = new Map<string, MutableBucket>();
  const pricingUnknownReportedModels = new Set<string>();
  let nonCashSubscriptionCalls = 0;
  let missingUsageFieldCalls = 0;
  let eligibleReadSum = 0;
  let eligibleTotalSum = 0;

  interface RunAcc {
    traceId: string;
    feature: string;
    functionId?: string;
    modelId: string;
    startedAtMs: number;
    steps: number;
    peakInputTokens: number;
    totalTokens: number;
    costMicroUsd: number;
    hasPriced: boolean;
    hasCliff: boolean;
    errorSteps: number;
  }
  const byRun = new Map<string, RunAcc>();

  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = 0;

  for (const pe of pricedEvents) {
    if (pe.event.timestampMs < minTs) minTs = pe.event.timestampMs;
    if (pe.event.timestampMs > maxTs) maxTs = pe.event.timestampMs;

    if (pe.priced.priceSource === "subscription") {
      nonCashSubscriptionCalls += 1;
    }
    if (pe.priced.pricingUnknown && pe.priced.priceSource === "reported") {
      pricingUnknownReportedModels.add(pe.event.modelId || "unknown");
    }
    if (pe.event.usageCompleteness === "missing" || pe.event.usageCompleteness === "partial") {
      missingUsageFieldCalls += 1;
    }
    if (pe.event.eligiblePrefixTokens !== undefined && pe.event.eligiblePrefixTokens > 0) {
      eligibleReadSum += Math.min(pe.event.cacheReadTokens, pe.event.eligiblePrefixTokens);
      eligibleTotalSum += pe.event.eligiblePrefixTokens;
    }

    addEventToBucket(overallMut, pe);

    const fKey = featureKeyOf(pe.event);
    let fm = byFeatureMut.get(fKey);
    if (!fm) {
      fm = createMutableBucket();
      byFeatureMut.set(fKey, fm);
    }
    addEventToBucket(fm, pe);

    const mKey = pe.event.modelId || "unknown";
    let mm = byModelMut.get(mKey);
    if (!mm) {
      mm = createMutableBucket();
      byModelMut.set(mKey, mm);
    }
    addEventToBucket(mm, pe);

    const runKey = pe.event.traceId ?? pe.event.sessionId ?? pe.event.eventId;
    let r = byRun.get(runKey);
    if (!r) {
      r = {
        traceId: runKey,
        feature: fKey,
        functionId: pe.event.functionId,
        modelId: mKey,
        startedAtMs: pe.event.timestampMs,
        steps: 0,
        peakInputTokens: 0,
        totalTokens: 0,
        costMicroUsd: 0,
        hasPriced: false,
        hasCliff: false,
        errorSteps: 0,
      };
      byRun.set(runKey, r);
    }
    r.startedAtMs = Math.min(r.startedAtMs, pe.event.timestampMs);
    r.steps += 1;
    r.peakInputTokens = Math.max(r.peakInputTokens, pe.event.totalInputTokens);
    r.totalTokens += pe.event.totalInputTokens + pe.event.outputTokens;
    if (pe.priced.cashCostMicroUsd.kind === "known") {
      r.hasPriced = true;
      r.costMicroUsd += pe.priced.cashCostMicroUsd.value;
    }
    if (pe.priced.appliedLongContextCliff) r.hasCliff = true;
    if (pe.event.status !== "ok") r.errorSteps += 1;
  }

  const byFeature: Record<string, BucketBreakdown> = {};
  for (const [k, v] of byFeatureMut) byFeature[k] = finalizeBucket(v);

  const byModel: Record<string, BucketBreakdown> = {};
  for (const [k, v] of byModelMut) byModel[k] = finalizeBucket(v);

  const overall = finalizeBucket(overallMut);

  // Separate full observation window vs recent steady-state run rate (last 2 days when span >= 3d)
  const spanDays =
    pricedEvents.length > 0 && Number.isFinite(minTs) && maxTs >= minTs
      ? Math.max(1 / 24, (maxTs - minTs) / 86_400_000)
      : 0;
  const recentWindowDays = spanDays >= 3 ? 2 : Math.max(1 / 24, spanDays);
  const recentCutoff = maxTs - recentWindowDays * 86_400_000;
  let recentCostMicro = 0;
  let recentHasPriced = false;
  for (const pe of pricedEvents) {
    if (pe.event.timestampMs >= recentCutoff && pe.priced.cashCostMicroUsd.kind === "known") {
      recentCostMicro += pe.priced.cashCostMicroUsd.value;
      recentHasPriced = true;
    }
  }

  const steadyState: SteadyStateSummary = {
    recentDays: Math.round(recentWindowDays * 10) / 10,
    windowDailySpendMicroUsd:
      overall.costMicroUsd.kind === "known" && spanDays > 0
        ? known(Math.round(overall.costMicroUsd.value / Math.max(1, spanDays)))
        : unavailable("no_runtime_traces"),
    recentDailySpendMicroUsd:
      recentHasPriced && recentWindowDays > 0
        ? known(Math.round(recentCostMicro / Math.max(1, recentWindowDays)))
        : unavailable("no_runtime_traces"),
    subscriptionCallsExcluded: nonCashSubscriptionCalls,
    eligibleCacheHitRate:
      eligibleTotalSum > 0
        ? known(eligibleReadSum / eligibleTotalSum)
        : unavailable("no_eligible_prefix_data"),
  };

  const outlierRuns: OutlierRunSummary[] = Array.from(byRun.values())
    .sort((a, b) => {
      if (b.costMicroUsd !== a.costMicroUsd) return b.costMicroUsd - a.costMicroUsd;
      return b.totalTokens - a.totalTokens;
    })
    .slice(0, 15)
    .map((r) => {
      const fBucket = byFeature[r.feature];
      const fCost = fBucket?.costMicroUsd.kind === "known" ? fBucket.costMicroUsd.value : 0;
      const flags: string[] = [];
      if (r.steps >= 15) flags.push("HIGH_STEPS");
      if (r.hasCliff) flags.push("LONG_CTX_CLIFF");
      if (r.errorSteps >= 2) flags.push("RETRIES");
      return {
        traceId: r.traceId,
        feature: r.feature,
        functionId: r.functionId,
        modelId: r.modelId,
        startedAtMs: r.startedAtMs,
        steps: r.steps,
        peakInputTokens: r.peakInputTokens,
        totalTokens: r.totalTokens,
        costMicroUsd: r.hasPriced ? known(r.costMicroUsd) : unavailable("unpriced"),
        shareOfFeatureCost: fCost > 0 ? r.costMicroUsd / fCost : 0,
        flags,
      };
    });

  return {
    pricedEvents,
    overall,
    byFeature,
    byModel,
    outlierRuns,
    ledgerHealth: {
      duplicateTelemetryEvents,
      duplicateTelemetrySpendMicroUsd,
      unpricedModels: overall.unpricedModels,
      pricingUnknownWithReportedCostModels: Array.from(pricingUnknownReportedModels).sort(),
      nonCashSubscriptionCalls,
      missingUsageFieldCalls,
    },
    steadyState,
  };
}

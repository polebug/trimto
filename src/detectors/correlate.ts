import { type LedgerAggregation, type PricedLlmEvent, featureKeyOf } from "../core/ledger.js";
import { type PriceCatalog, normalizeModelId } from "../core/pricing.js";
import type {
  BucketBreakdown,
  CanonicalToolEvent,
  CodeCallsite,
  RepoScanResult,
} from "../core/types.js";

export interface CorrelatedGroup {
  readonly featureKey: string;
  readonly callsite?: CodeCallsite;
  readonly matchConfidence: "exact" | "high" | "medium" | "runtime_only" | "static_only";
  readonly pricedEvents: PricedLlmEvent[];
  readonly toolEvents: CanonicalToolEvent[];
  readonly breakdown?: BucketBreakdown;
}

export interface DetectorContext {
  readonly scan: RepoScanResult;
  readonly ledger: LedgerAggregation;
  readonly toolEvents: CanonicalToolEvent[];
  readonly groups: CorrelatedGroup[];
  readonly catalog: PriceCatalog;
  readonly windowDays: number;
}

const GENERIC_SCOPE_NAMES = new Set([
  "result",
  "response",
  "res",
  "completion",
  "output",
  "data",
  "message",
  "msg",
  "text",
  "generate",
  "stream",
  "call",
  "run",
  "handler",
  "post",
  "get",
  "put",
  "patch",
  "anonymous",
  "anonymous_tool",
]);

function callsiteLabel(cs: CodeCallsite): string {
  if (cs.functionId) return cs.functionId;
  if (cs.surface) return cs.surface;
  if (cs.enclosingFunction && !GENERIC_SCOPE_NAMES.has(cs.enclosingFunction.toLowerCase())) {
    return cs.enclosingFunction;
  }
  const stem = cs.file.replace(/^.*\//, "").replace(/\.[a-z0-9]+$/i, "");
  if (stem && stem !== "index" && stem !== "route") return stem;
  const parts = cs.file.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : stem || cs.file;
}

/**
 * Deterministic 4-level fallback join connecting runtime LLM trace buckets back to source callsites:
 * 1) Exact `functionId` match
 * 2) `surface` + normalized `modelId` match
 * 3) Unique `modelId` match across repository
 * 4) Unmatched runtime hotspot (`runtime_only`) or uncalled static callsite (`static_only`)
 */
export function correlateCodeAndTraces(
  scan: RepoScanResult,
  ledger: LedgerAggregation,
  toolEvents: CanonicalToolEvent[],
): CorrelatedGroup[] {
  const byFeatureEvents = new Map<string, PricedLlmEvent[]>();
  for (const pe of ledger.pricedEvents) {
    const key = featureKeyOf(pe.event);
    const list = byFeatureEvents.get(key);
    if (list) list.push(pe);
    else byFeatureEvents.set(key, [pe]);
  }

  const byFeatureTools = new Map<string, CanonicalToolEvent[]>();
  for (const te of toolEvents) {
    const key = te.functionId?.trim() || "unattributed";
    const list = byFeatureTools.get(key);
    if (list) list.push(te);
    else byFeatureTools.set(key, [te]);
  }

  const byFunctionId = new Map<string, CodeCallsite>();
  const bySurfaceModel = new Map<string, CodeCallsite>();
  const byModelCount = new Map<string, CodeCallsite[]>();

  for (const cs of scan.callsites) {
    if (cs.functionId && !byFunctionId.has(cs.functionId)) {
      byFunctionId.set(cs.functionId, cs);
    }
    const normModel = cs.modelId ? normalizeModelId(cs.modelId) : "";
    if (cs.surface && normModel) {
      const smKey = `${cs.surface}::${normModel}`;
      if (!bySurfaceModel.has(smKey)) bySurfaceModel.set(smKey, cs);
    }
    if (normModel) {
      const arr = byModelCount.get(normModel) ?? [];
      arr.push(cs);
      byModelCount.set(normModel, arr);
    }
  }

  const matchedCallsiteIds = new Set<string>();
  const groups: CorrelatedGroup[] = [];

  for (const [fKey, events] of byFeatureEvents) {
    const dominantModel = events[0]?.event.modelId ? normalizeModelId(events[0].event.modelId) : "";
    const dominantSurface = events[0]?.event.feature ?? "";

    let matched: CodeCallsite | undefined;
    let confidence: CorrelatedGroup["matchConfidence"] = "runtime_only";

    if (byFunctionId.has(fKey)) {
      matched = byFunctionId.get(fKey);
      confidence = "exact";
    } else if (dominantSurface && dominantModel && bySurfaceModel.has(`${dominantSurface}::${dominantModel}`)) {
      matched = bySurfaceModel.get(`${dominantSurface}::${dominantModel}`);
      confidence = "high";
    } else if (dominantModel && (byModelCount.get(dominantModel)?.length ?? 0) === 1) {
      matched = byModelCount.get(dominantModel)![0];
      confidence = "medium";
    }

    if (matched) matchedCallsiteIds.add(matched.id);

    groups.push({
      featureKey: fKey,
      callsite: matched,
      matchConfidence: confidence,
      pricedEvents: events,
      toolEvents: byFeatureTools.get(fKey) ?? [],
      breakdown: ledger.byFeature[fKey],
    });
  }

  for (const cs of scan.callsites) {
    if (matchedCallsiteIds.has(cs.id)) continue;
    groups.push({
      featureKey: callsiteLabel(cs),
      callsite: cs,
      matchConfidence: "static_only",
      pricedEvents: [],
      toolEvents: [],
    });
  }

  return groups;
}

export function medianNumber(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Marginal cash spend of a priced event (0 for fixed subscription quota calls). */
export function cashCostOf(pe: PricedLlmEvent): number {
  return pe.priced.cashCostMicroUsd.kind === "known" ? pe.priced.cashCostMicroUsd.value : 0;
}

export function isCashEvent(pe: PricedLlmEvent): boolean {
  return pe.priced.priceSource !== "subscription";
}

/**
 * Returns the active/steady-state slice of events (latest deployment if deploymentId is present,
 * otherwise latest `recentHours` when trace span exceeds `recentHours`).
 */
export function selectSteadyStateEvents(
  events: readonly PricedLlmEvent[],
  recentHours = 48,
): { recentEvents: PricedLlmEvent[]; usedDeploymentFilter: boolean } {
  if (events.length === 0) return { recentEvents: [], usedDeploymentFilter: false };

  let maxTs = 0;
  let minTs = Number.POSITIVE_INFINITY;
  for (const pe of events) {
    if (pe.event.timestampMs > maxTs) maxTs = pe.event.timestampMs;
    if (pe.event.timestampMs < minTs) minTs = pe.event.timestampMs;
  }

  // If deploymentId is tracked on recent events, isolate the latest deployment!
  const withDeploy = events.filter((pe) => Boolean(pe.event.deploymentId));
  if (withDeploy.length >= 10) {
    const latestEv = withDeploy.reduce((a, b) => (b.event.timestampMs > a.event.timestampMs ? b : a));
    const latestDep = latestEv.event.deploymentId!;
    const depEvents = withDeploy.filter((pe) => pe.event.deploymentId === latestDep);
    if (depEvents.length >= 5) {
      return { recentEvents: depEvents, usedDeploymentFilter: true };
    }
  }

  const cutoff = maxTs - recentHours * 3_600_000;
  if (maxTs - minTs < recentHours * 3_600_000) {
    return { recentEvents: [...events], usedDeploymentFilter: false };
  }
  return {
    recentEvents: events.filter((pe) => pe.event.timestampMs >= cutoff),
    usedDeploymentFilter: false,
  };
}

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { type ModelPriceRule, type PriceCatalog, resolveModelPrice, tokensToMicroUsd } from "../core/pricing.js";
import {
  type CanonicalLlmEvent,
  type ReplayCapability,
  type ReplayConfig,
  type ReplayPolicyConfig,
  type ReplayResult,
  type ReplayVariantSummary,
  type ReplayVariantVerdict,
  type ReplayVerdictKind,
  known,
  unavailable,
} from "../core/types.js";

const TTL_5M_MS = 5 * 60 * 1000;
const TTL_1H_MS = 60 * 60 * 1000;

export interface ReplayStepDecision {
  readonly skip?: boolean;
  readonly modelId?: string;
  readonly prefixKey: string;
  readonly prefixTokens: number;
  readonly newTailTokens: number;
  readonly outputTokens: number;
  readonly cacheTtl?: "5m" | "1h";
  readonly disableCaching?: boolean;
  readonly overheadCostMicroUsd?: number;
  readonly triggered?: boolean;
}

interface SessionCacheState {
  lastActiveMs: number | null;
  prefixKey: string | null;
  cachedTokens: number;
  ttlMs: number;
  /** Tracks current compacted prefix size/key for stateful builtin policies */
  activeCompactedKey: string | null;
  activeCompactedTokens: number;
  lastObservedPrefix: number;
  staticFloorTokens: number;
}

interface TimelineItem {
  readonly idx: number;
  readonly sessionKey: string;
  readonly runKey: string;
  readonly stepInRun: number;
  readonly event: CanonicalLlmEvent;
}

function ttlToMs(ttl: "5m" | "1h"): number {
  return ttl === "1h" ? TTL_1H_MS : TTL_5M_MS;
}

/**
 * Solve a small N×N linear system A x = b via Gaussian elimination with partial pivoting.
 * Returns null if singular.
 */
function solveLinearSystem(aIn: number[][], bIn: number[]): number[] | null {
  const n = bIn.length;
  const a = aIn.map((row) => [...row]);
  const b = [...bIn];

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotVal = Math.abs(a[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(a[r][col]);
      if (v > pivotVal) {
        pivotVal = v;
        pivotRow = r;
      }
    }
    if (pivotVal < 1e-12) return null;
    if (pivotRow !== col) {
      [a[col], a[pivotRow]] = [a[pivotRow], a[col]];
      [b[col], b[pivotRow]] = [b[pivotRow], b[col]];
    }
    const diag = a[col][col];
    for (let c = col; c < n; c++) a[col][c] /= diag;
    b[col] /= diag;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = a[r][col];
      if (factor === 0) continue;
      for (let c = col; c < n; c++) a[r][c] -= factor * a[col][c];
      b[r] -= factor * b[col];
    }
  }
  return b;
}

/**
 * Derive empirical price rules for any unlisted/custom gateway models directly from
 * authoritative `reportedCostUsd` rows in the trace so replay calibration fits accurately
 * even without custom entries in `~/.config/trimto/prices.json`.
 *
 * Uses proportional token-weight prior + regularized least-squares refinement on non-cliff
 * rows so non-standard cache-read discounts (e.g. 0.05x vs 0.10x) or enterprise discounts
 * calibrate accurately without overfitting weakly-observed buckets.
 */
function buildEmpiricalRules(
  events: readonly CanonicalLlmEvent[],
  catalog: PriceCatalog,
): Map<string, ModelPriceRule> {
  interface ModelAccum {
    costUsd: number;
    weightedTokens: number;
    isAnthropicLike: boolean;
    rows: Array<{ inM: number; crM: number; cw5M: number; cw1hM: number; outM: number; cost: number }>;
  }
  const accum = new Map<string, ModelAccum>();

  for (const ev of events) {
    if (resolveModelPrice(catalog, ev.modelId)) continue;
    if (ev.reportedCostUsd === undefined || ev.reportedCostUsd <= 0) continue;
    const isGpt = /(?:^|\/)gpt-/i.test(ev.modelId);
    const cliffThreshold = isGpt ? 272_000 : 200_000;
    const isCliff = ev.totalInputTokens > cliffThreshold;
    const cw5m = ev.cacheWriteShortTokens;
    const cw1h = ev.cacheWriteLongTokens;
    const isAnthropicLike =
      cw5m + cw1h > 0 || /claude|anthropic/i.test(ev.modelId) || ev.provider === "anthropic";
    const wIn = ev.inputTokens * 1.0 + ev.cacheReadTokens * 0.1 + cw5m * 1.25 + cw1h * 2.0;
    const wOut = ev.outputTokens * 5.0;
    const multIn = isCliff ? 2.0 : 1.0;
    const multOut = isCliff ? 1.5 : 1.0;
    const wTotal = wIn * multIn + wOut * multOut;
    if (wTotal <= 0) continue;

    const cur = accum.get(ev.modelId) ?? { costUsd: 0, weightedTokens: 0, isAnthropicLike, rows: [] };
    cur.costUsd += ev.reportedCostUsd;
    cur.weightedTokens += wTotal;
    cur.isAnthropicLike = cur.isAnthropicLike || isAnthropicLike;
    if (!isCliff && cur.rows.length < 4000) {
      cur.rows.push({
        inM: ev.inputTokens / 1_000_000,
        crM: ev.cacheReadTokens / 1_000_000,
        cw5M: cw5m / 1_000_000,
        cw1hM: cw1h / 1_000_000,
        outM: ev.outputTokens / 1_000_000,
        cost: ev.reportedCostUsd,
      });
    }
    accum.set(ev.modelId, cur);
  }

  const rules = new Map<string, ModelPriceRule>();
  for (const [modelId, st] of accum) {
    if (st.weightedTokens <= 0) continue;
    const baseRate = (st.costUsd * 1_000_000) / st.weightedTokens;
    const isGpt = /(?:^|\/)gpt-/i.test(modelId);
    const prior = [
      baseRate,
      baseRate * 0.1,
      st.isAnthropicLike ? baseRate * 1.25 : 0,
      st.isAnthropicLike ? baseRate * 2.0 : 0,
      baseRate * 5.0,
    ];

    let rates = [...prior];
    if (st.rows.length >= 10) {
      // Ridge regression: (X^T X + lambda * I) beta = X^T y + lambda * prior
      const xtx = Array.from({ length: 5 }, () => [0, 0, 0, 0, 0]);
      const xty = [0, 0, 0, 0, 0];
      let traceDiag = 0;
      for (const r of st.rows) {
        const x = [r.inM, r.crM, r.cw5M, r.cw1hM, r.outM];
        for (let i = 0; i < 5; i++) {
          xty[i] += x[i] * r.cost;
          traceDiag += x[i] * x[i];
          for (let j = 0; j < 5; j++) xtx[i][j] += x[i] * x[j];
        }
      }
      const lambda = Math.max(1e-7, traceDiag * 1e-5);
      for (let i = 0; i < 5; i++) {
        xtx[i][i] += lambda;
        xty[i] += lambda * prior[i];
      }
      const solved = solveLinearSystem(xtx, xty);
      if (
        solved &&
        solved.every((v) => Number.isFinite(v) && v >= -0.05) &&
        solved[4] > 0
      ) {
        rates = solved.map((v, idx) => {
          const clamped = Math.max(0, v);
          if (!st.isAnthropicLike && (idx === 2 || idx === 3)) return 0;
          // If a bucket was barely observed, anchor to prior ratio
          const colEnergy = xtx[idx][idx] - lambda;
          if (colEnergy < 1e-7) return prior[idx];
          return clamped;
        });
        // Keep uncached input at least as high as cache read and sane relative to cw5m
        if (rates[0] < rates[1]) rates[0] = Math.max(prior[0], rates[2] > 0 ? rates[2] / 1.25 : prior[0]);
      }
    }

    rules.set(modelId, {
      pattern: modelId,
      provider: st.isAnthropicLike ? "anthropic" : isGpt ? "openai" : "custom",
      tier: "mid",
      inputSemantics: st.isAnthropicLike ? "disjoint" : "inclusive",
      inputPerMTok: rates[0],
      cacheReadPerMTok: rates[1],
      cacheWriteShortPerMTok: st.isAnthropicLike ? rates[2] : 0,
      cacheWriteLongPerMTok: st.isAnthropicLike ? rates[3] : 0,
      outputPerMTok: rates[4],
      longContextThreshold: isGpt ? 272_000 : 200_000,
      longContextInputMultiplier: 2.0,
      longContextOutputMultiplier: 1.5,
    });
  }
  return rules;
}

/**
 * Auto-detect shared global static prefix size (e.g. shared system prompt + tool definitions
 * cached at breakpoint 1 across all user sessions) per `(modelId, utcDay)`.
 *
 * Returns 0 when cold turns genuinely start at 0 cache_read (single-tier caching).
 */
function inferGlobalStaticPrefixes(
  timeline: readonly TimelineItem[],
  defaultTtlMs: number,
): Map<string, number> {
  const lastBySession = new Map<string, number>();
  const coldByKey = new Map<string, { total: number; positiveCr: number[] }>();

  for (const item of timeline) {
    const prev = lastBySession.get(item.sessionKey);
    const isCold = prev === undefined || item.event.timestampMs - prev >= defaultTtlMs;
    lastBySession.set(item.sessionKey, item.event.timestampMs);
    if (!isCold) continue;

    const dayKey = `${item.event.modelId}::${new Date(item.event.timestampMs).toISOString().slice(0, 10)}`;
    const bucket = coldByKey.get(dayKey) ?? { total: 0, positiveCr: [] };
    bucket.total += 1;
    if (item.event.cacheReadTokens >= 1000) bucket.positiveCr.push(item.event.cacheReadTokens);
    coldByKey.set(dayKey, bucket);
  }

  const out = new Map<string, number>();
  for (const [key, b] of coldByKey) {
    if (b.total >= 3 && b.positiveCr.length / b.total >= 0.25) {
      const sorted = [...b.positiveCr].sort((a, c) => a - c);
      // p20 isolates the shared static system+tools floor without counting warm history hits
      const idx = Math.floor((sorted.length - 1) * 0.2);
      out.set(key, sorted[idx]);
    }
  }
  return out;
}

function getEffectiveRule(
  modelId: string,
  catalog: PriceCatalog,
  empirical: Map<string, ModelPriceRule>,
): ModelPriceRule | null {
  return resolveModelPrice(catalog, modelId) ?? empirical.get(modelId) ?? null;
}

function priceSimulatedStep(opts: {
  readonly rule: ModelPriceRule;
  readonly uncachedInput: number;
  readonly cacheRead: number;
  readonly cacheWriteShort: number;
  readonly cacheWriteLong: number;
  readonly output: number;
}): {
  readonly uncachedInput: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly cliffSurcharge: number;
  readonly isCliff: boolean;
} {
  const { rule } = opts;
  const uMicro = tokensToMicroUsd(opts.uncachedInput, rule.inputPerMTok);
  const crMicro = tokensToMicroUsd(opts.cacheRead, rule.cacheReadPerMTok);
  const cwShortRate = rule.cacheWriteShortPerMTok && rule.cacheWriteShortPerMTok > 0
    ? rule.cacheWriteShortPerMTok
    : rule.inputPerMTok;
  const cwLongRate = rule.cacheWriteLongPerMTok && rule.cacheWriteLongPerMTok > 0
    ? rule.cacheWriteLongPerMTok
    : cwShortRate;
  const cwMicro =
    tokensToMicroUsd(opts.cacheWriteShort, cwShortRate) +
    tokensToMicroUsd(opts.cacheWriteLong, cwLongRate);
  const outMicro = tokensToMicroUsd(opts.output, rule.outputPerMTok);

  const totalIn = opts.uncachedInput + opts.cacheRead + opts.cacheWriteShort + opts.cacheWriteLong;
  let cliffSurcharge = 0;
  let isCliff = false;
  if (rule.longContextThreshold && totalIn > rule.longContextThreshold) {
    isCliff = true;
    const inMult = Math.max(0, (rule.longContextInputMultiplier ?? 1) - 1);
    const outMult = Math.max(0, (rule.longContextOutputMultiplier ?? 1) - 1);
    cliffSurcharge =
      Math.round((uMicro + crMicro + cwMicro) * inMult) + Math.round(outMicro * outMult);
  }

  return {
    uncachedInput: uMicro,
    cacheRead: crMicro,
    cacheWrite: cwMicro,
    output: outMicro,
    cliffSurcharge,
    isCliff,
  };
}

function detectCapability(events: readonly CanonicalLlmEvent[]): ReplayCapability {
  if (events.length === 0) return "single_event";
  const withSession = events.filter((e) => Boolean(e.sessionId)).length;
  if (withSession / events.length >= 0.2) return "cross_session";
  const traceCounts = new Map<string, number>();
  for (const e of events) {
    if (e.traceId) traceCounts.set(e.traceId, (traceCounts.get(e.traceId) ?? 0) + 1);
  }
  const multiStepTraces = Array.from(traceCounts.values()).filter((c) => c > 1).length;
  if (multiStepTraces > 0) return "intra_run";
  return "single_event";
}

function buildTimeline(events: readonly CanonicalLlmEvent[], capability: ReplayCapability): TimelineItem[] {
  const sorted = [...events].sort(
    (a, b) => a.timestampMs - b.timestampMs || (a.stepIndex ?? 0) - (b.stepIndex ?? 0) || a.eventId.localeCompare(b.eventId),
  );
  const stepCounters = new Map<string, number>();
  return sorted.map((event, idx) => {
    const runKey = event.traceId ?? event.eventId;
    const seen = stepCounters.get(runKey) ?? 0;
    const stepInRun = event.stepIndex ?? seen;
    stepCounters.set(runKey, seen + 1);
    const sessionKey =
      capability === "cross_session"
        ? (event.sessionId ?? event.traceId ?? event.eventId)
        : (event.traceId ?? event.eventId);
    return { idx, sessionKey, runKey, stepInRun, event };
  });
}

function runCommandPolicy(
  policy: ReplayPolicyConfig,
  timeline: readonly TimelineItem[],
  defaultTtl: "5m" | "1h",
  projectPath: string,
): Map<number, ReplayStepDecision> {
  const lastBySession = new Map<string, number>();
  const defaultTtlMs = ttlToMs(defaultTtl);
  const inputLines = timeline.map((item) => {
    const prev = lastBySession.get(item.sessionKey);
    const gapMs = prev !== undefined ? Math.max(0, item.event.timestampMs - prev) : null;
    lastBySession.set(item.sessionKey, item.event.timestampMs);
    return JSON.stringify({
      idx: item.idx,
      sessionKey: item.sessionKey,
      runId: item.runKey,
      stepIndex: item.stepInRun,
      timestampMs: item.event.timestampMs,
      gapMs,
      isWarm: gapMs !== null && gapMs < defaultTtlMs,
      modelId: item.event.modelId,
      totalInputTokens: item.event.totalInputTokens,
      inputTokens: item.event.inputTokens,
      cacheReadTokens: item.event.cacheReadTokens,
      cacheWriteShortTokens: item.event.cacheWriteShortTokens,
      cacheWriteLongTokens: item.event.cacheWriteLongTokens,
      outputTokens: item.event.outputTokens,
    });
  });

  const stdout = execFileSync("sh", ["-c", policy.command!], {
    cwd: policy.cwd ? resolve(projectPath, policy.cwd) : projectPath,
    env: { ...process.env, ...(policy.env ?? {}) },
    input: `${inputLines.join("\n")}\n`,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const decisions = new Map<number, ReplayStepDecision>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const idx = typeof obj.idx === "number" ? obj.idx : decisions.size;
    const item = timeline[idx];
    if (!item) continue;
    // Allow real modified code hooks to return either an explicit prefixKey, a precomputed prefixHash,
    // or raw prefixText (hashed byte-for-byte with SHA-256) so any 1-char mutation inside a warm TTL
    // window triggers an authentic warm-prefix cache eviction.
    const prefixKey =
      typeof obj.prefixHash === "string" && obj.prefixHash.trim()
        ? `hash:${obj.prefixHash.trim()}`
        : typeof obj.prefixText === "string"
          ? `sha256:${createHash("sha256").update(obj.prefixText).digest("hex").slice(0, 16)}`
          : typeof obj.prefixKey === "string"
            ? obj.prefixKey
            : "default";
    decisions.set(idx, {
      skip: Boolean(obj.skip),
      modelId: typeof obj.modelId === "string" ? obj.modelId : item.event.modelId,
      prefixKey,
      prefixTokens:
        typeof obj.prefixTokens === "number"
          ? Math.max(0, Math.round(obj.prefixTokens))
          : Math.max(0, item.event.totalInputTokens - item.event.inputTokens),
      newTailTokens:
        typeof obj.newTailTokens === "number"
          ? Math.max(0, Math.round(obj.newTailTokens))
          : item.event.inputTokens,
      outputTokens:
        typeof obj.outputTokens === "number"
          ? Math.max(0, Math.round(obj.outputTokens))
          : item.event.outputTokens,
      cacheTtl: obj.cacheTtl === "1h" ? "1h" : obj.cacheTtl === "5m" ? "5m" : undefined,
      disableCaching: Boolean(obj.disableCaching),
      overheadCostMicroUsd:
        typeof obj.overheadCostUsd === "number" && obj.overheadCostUsd > 0
          ? Math.round(obj.overheadCostUsd * 1_000_000)
          : 0,
      triggered: Boolean(obj.triggered),
    });
  }
  return decisions;
}

function evaluateBuiltinPolicy(
  policy: ReplayPolicyConfig,
  item: TimelineItem,
  state: SessionCacheState,
  isWarm: boolean,
  defaultTtl: "5m" | "1h",
): ReplayStepDecision {
  const ev = item.event;
  const observedTtl: "5m" | "1h" = ev.cacheWriteLongTokens > 0 ? "1h" : defaultTtl;
  const observedPrefix = ev.cacheReadTokens + ev.cacheWriteShortTokens + ev.cacheWriteLongTokens;
  const observedTail = ev.inputTokens;
  const rule = policy.rule ?? "baseline";

  // Detect whether baseline trace itself suffered a prefix reset during a warm window
  // (for multi-tenant shared static prompts, cache_read drops back to staticFloorTokens rather than 0)
  const observedWarmReset =
    isWarm &&
    ev.cacheReadTokens <= state.staticFloorTokens + 512 &&
    ev.cacheWriteShortTokens + ev.cacheWriteLongTokens >= 2_000 &&
    state.cachedTokens > state.staticFloorTokens + 2_000;
  const basePrefixKey = observedWarmReset
    ? `base-reset-${item.idx}`
    : (state.prefixKey ?? "base-0");

  if (rule === "baseline") {
    return {
      modelId: ev.modelId,
      prefixKey: basePrefixKey,
      prefixTokens: observedPrefix,
      newTailTokens: observedTail,
      outputTokens: ev.outputTokens,
      cacheTtl: observedTtl,
      triggered: false,
    };
  }

  if (rule === "cache_ttl") {
    const newTtl = policy.cacheTtl ?? "5m";
    return {
      modelId: ev.modelId,
      prefixKey: basePrefixKey,
      prefixTokens: observedPrefix,
      newTailTokens: observedTail,
      outputTokens: ev.outputTokens,
      cacheTtl: newTtl,
      triggered: newTtl !== observedTtl,
    };
  }

  if (rule === "model_swap") {
    const targetModel = policy.model ?? ev.modelId;
    return {
      modelId: targetModel,
      prefixKey: basePrefixKey,
      prefixTokens: observedPrefix,
      newTailTokens: observedTail,
      outputTokens: ev.outputTokens,
      cacheTtl: policy.cacheTtl ?? observedTtl,
      triggered: targetModel !== ev.modelId,
    };
  }

  if (rule === "step_cap") {
    const maxSteps = policy.maxSteps ?? 12;
    if (item.stepInRun >= maxSteps) {
      return {
        skip: true,
        modelId: ev.modelId,
        prefixKey: basePrefixKey,
        prefixTokens: 0,
        newTailTokens: 0,
        outputTokens: 0,
        triggered: true,
      };
    }
    return {
      modelId: ev.modelId,
      prefixKey: basePrefixKey,
      prefixTokens: observedPrefix,
      newTailTokens: observedTail,
      outputTokens: ev.outputTokens,
      cacheTtl: policy.cacheTtl ?? observedTtl,
      triggered: false,
    };
  }

  if (rule === "long_context_cap") {
    const trigger = policy.triggerTokens ?? 180_000;
    const target = policy.targetPrefixTokens ?? 140_000;
    const preserveWarm = policy.preserveWarmCache ?? true;
    const overhead = Math.round((policy.overheadCostPerTriggerUsd ?? 0) * 1_000_000);

    if (ev.totalInputTokens > trigger) {
      const nextKey = preserveWarm && state.activeCompactedKey ? state.activeCompactedKey : `cliff-cap-${item.idx}`;
      state.activeCompactedKey = nextKey;
      state.activeCompactedTokens = target;
      return {
        modelId: ev.modelId,
        prefixKey: nextKey,
        prefixTokens: Math.min(target, ev.totalInputTokens),
        newTailTokens: Math.min(observedTail, 2000),
        outputTokens: ev.outputTokens,
        cacheTtl: policy.cacheTtl ?? observedTtl,
        overheadCostMicroUsd: overhead,
        triggered: true,
      };
    }
    return {
      modelId: ev.modelId,
      prefixKey: state.activeCompactedKey && isWarm ? state.activeCompactedKey : basePrefixKey,
      prefixTokens: observedPrefix,
      newTailTokens: observedTail,
      outputTokens: ev.outputTokens,
      cacheTtl: policy.cacheTtl ?? observedTtl,
      triggered: false,
    };
  }

  if (rule === "window_cut" || rule === "cold_compaction") {
    const trigger = policy.triggerTokens ?? (rule === "window_cut" ? 40_000 : 16_000);
    const keepTarget = policy.targetPrefixTokens ?? (rule === "window_cut" ? Math.round(trigger * 0.5) : 6_000);
    const sumTok = rule === "cold_compaction" ? (policy.summaryTokens ?? 1_400) : 0;
    const preserveWarm = policy.preserveWarmCache ?? true;
    const overhead =
      rule === "cold_compaction" ? Math.round((policy.overheadCostPerTriggerUsd ?? 0.002) * 1_000_000) : 0;
    const minCompactedFloor = Math.max(keepTarget + sumTok, state.staticFloorTokens + sumTok);

    // Cold trigger: thread returns after TTL expired above triggerTokens
    if (!isWarm && ev.totalInputTokens >= trigger) {
      const compactedPrefix = Math.min(observedPrefix, minCompactedFloor);
      const newKey = `${rule}-${item.idx}`;
      state.activeCompactedKey = newKey;
      state.activeCompactedTokens = compactedPrefix;
      return {
        modelId: ev.modelId,
        prefixKey: newKey,
        prefixTokens: compactedPrefix,
        newTailTokens: Math.min(observedTail, 1_500),
        outputTokens: ev.outputTokens,
        cacheTtl: policy.cacheTtl ?? observedTtl,
        overheadCostMicroUsd: overhead,
        triggered: true,
      };
    }

    // Cold non-triggered turn clears any prior compacted window state from an older session burst
    if (!isWarm) {
      state.activeCompactedKey = null;
      state.activeCompactedTokens = 0;
    }

    // Warm follow-up after an earlier cold compaction/cut:
    if (isWarm && state.activeCompactedKey) {
      // If baseline itself dropped to a shorter slice or reset its window, stay bounded by observedPrefix
      if (observedWarmReset) {
        const resetPrefix = Math.min(observedPrefix, minCompactedFloor);
        const resetKey = `${rule}-reset-${item.idx}`;
        state.activeCompactedKey = resetKey;
        state.activeCompactedTokens = resetPrefix;
        return {
          modelId: ev.modelId,
          prefixKey: resetKey,
          prefixTokens: resetPrefix,
          newTailTokens: Math.min(observedTail, 1_500),
          outputTokens: ev.outputTokens,
          cacheTtl: policy.cacheTtl ?? observedTtl,
          triggered: true,
        };
      }
      if (preserveWarm) {
        // Keep the exact same cached prefixKey + append incremental delta, never exceeding observedPrefix
        const growth = Math.max(0, observedPrefix - state.lastObservedPrefix);
        const nextPrefix = Math.min(
          observedPrefix,
          state.activeCompactedTokens + Math.min(growth, 8_000),
        );
        state.activeCompactedTokens = nextPrefix;
        return {
          modelId: ev.modelId,
          prefixKey: state.activeCompactedKey,
          prefixTokens: nextPrefix,
          newTailTokens: Math.min(observedTail, 1_500),
          outputTokens: ev.outputTokens,
          cacheTtl: policy.cacheTtl ?? observedTtl,
          triggered: true,
        };
      }
      // preserveWarmCache = false: mutating prefix on every warm turn causes WARM PREFIX EVICTION!
      const brokenKey = `${rule}-bust-${item.idx}`;
      const rewrittenPrefix = Math.min(observedPrefix, minCompactedFloor);
      state.activeCompactedKey = brokenKey;
      state.activeCompactedTokens = rewrittenPrefix;
      return {
        modelId: ev.modelId,
        prefixKey: brokenKey,
        prefixTokens: rewrittenPrefix,
        newTailTokens: Math.min(observedTail, 1_500),
        outputTokens: ev.outputTokens,
        cacheTtl: policy.cacheTtl ?? observedTtl,
        overheadCostMicroUsd: overhead,
        triggered: true,
      };
    }

    // Warm turn above trigger when preserveWarmCache = false (e.g. moving window mid-TTL evicts cached prefix)
    if (isWarm && !preserveWarm && ev.totalInputTokens >= trigger) {
      const brokenKey = `${rule}-warm-evict-${item.idx}`;
      return {
        modelId: ev.modelId,
        prefixKey: brokenKey,
        prefixTokens: observedPrefix,
        newTailTokens: observedTail,
        outputTokens: ev.outputTokens,
        cacheTtl: policy.cacheTtl ?? observedTtl,
        overheadCostMicroUsd: overhead,
        triggered: true,
      };
    }

    // Normal passthrough
    return {
      modelId: ev.modelId,
      prefixKey: basePrefixKey,
      prefixTokens: observedPrefix,
      newTailTokens: observedTail,
      outputTokens: ev.outputTokens,
      cacheTtl: policy.cacheTtl ?? observedTtl,
      triggered: false,
    };
  }

  return {
    modelId: ev.modelId,
    prefixKey: basePrefixKey,
    prefixTokens: observedPrefix,
    newTailTokens: observedTail,
    outputTokens: ev.outputTokens,
    cacheTtl: observedTtl,
    triggered: false,
  };
}

function simulatePolicy(opts: {
  readonly policy: ReplayPolicyConfig;
  readonly timeline: readonly TimelineItem[];
  readonly daysCovered: number;
  readonly defaultTtl: "5m" | "1h";
  readonly catalog: PriceCatalog;
  readonly empirical: Map<string, ModelPriceRule>;
  readonly globalStaticPrefixes: Map<string, number>;
  readonly projectPath: string;
}): { readonly summary: ReplayVariantSummary; readonly coldUnexpectedHistoryHitShare: number } {
  const { policy, timeline, daysCovered, defaultTtl, catalog, empirical, globalStaticPrefixes, projectPath } = opts;
  const cmdDecisions =
    policy.adapter === "command"
      ? runCommandPolicy(policy, timeline, defaultTtl, projectPath)
      : undefined;

  const states = new Map<string, SessionCacheState>();
  const globalLastByModel = new Map<string, number>();
  const defaultTtlMs = ttlToMs(defaultTtl);

  let eventsReplayed = 0;
  let triggeredEvents = 0;
  let warmHits = 0;
  let warmPrefixEvictions = 0;
  let coldMisses = 0;
  let coldUnexpectedHistoryHits = 0;
  let cliffEvents = 0;
  let warmPrefixEvictionCostMicroUsd = 0;

  let bUncached = 0;
  let bCacheRead = 0;
  let bCacheWrite = 0;
  let bOutput = 0;
  let bCliff = 0;
  let bOverhead = 0;

  for (const item of timeline) {
    const dayKey = `${item.event.modelId}::${new Date(item.event.timestampMs).toISOString().slice(0, 10)}`;
    const staticFloorTokens = globalStaticPrefixes.get(dayKey) ?? 0;
    const itemObservedPrefix =
      item.event.cacheReadTokens + item.event.cacheWriteShortTokens + item.event.cacheWriteLongTokens;

    let st = states.get(item.sessionKey);
    if (!st) {
      st = {
        lastActiveMs: null,
        prefixKey: null,
        cachedTokens: 0,
        ttlMs: defaultTtlMs,
        activeCompactedKey: null,
        activeCompactedTokens: 0,
        lastObservedPrefix: itemObservedPrefix,
        staticFloorTokens,
      };
      states.set(item.sessionKey, st);
    } else {
      st.staticFloorTokens = staticFloorTokens;
    }

    const isWarm = st.lastActiveMs !== null && item.event.timestampMs - st.lastActiveMs < st.ttlMs;
    if (!isWarm && item.event.cacheReadTokens > staticFloorTokens + 5_000) {
      coldUnexpectedHistoryHits += 1;
    }
    const dec = cmdDecisions
      ? (cmdDecisions.get(item.idx) ??
        evaluateBuiltinPolicy({ name: "fallback", adapter: "builtin", rule: "baseline" }, item, st, isWarm, defaultTtl))
      : evaluateBuiltinPolicy(policy, item, st, isWarm, defaultTtl);

    st.lastObservedPrefix = itemObservedPrefix;

    if (dec.triggered) triggeredEvents += 1;
    if (dec.skip) {
      eventsReplayed += 1;
      continue;
    }

    const modelId = dec.modelId ?? item.event.modelId;
    const rule = getEffectiveRule(modelId, catalog, empirical);
    if (!rule) {
      eventsReplayed += 1;
      continue;
    }

    const stepTtl = dec.cacheTtl ?? defaultTtl;
    const stepTtlMs = ttlToMs(stepTtl);
    const hasExplicitCacheWrite = (rule.cacheWriteShortPerMTok ?? 0) > 0;
    const cachingOn = !dec.disableCaching && dec.prefixTokens > 0;

    const modelDayKey = `${modelId}::${new Date(item.event.timestampMs).toISOString().slice(0, 10)}`;
    const modelStaticFloor = globalStaticPrefixes.get(modelDayKey) ?? staticFloorTokens;
    const prevGlobalMs = globalLastByModel.get(modelId);
    const isGlobalWarm = prevGlobalMs !== undefined && item.event.timestampMs - prevGlobalMs < stepTtlMs;
    const globalHit =
      cachingOn && isGlobalWarm && modelStaticFloor > 0
        ? Math.min(dec.prefixTokens, modelStaticFloor)
        : 0;

    let uncached = 0;
    let cacheRead = 0;
    let cwShort = 0;
    let cwLong = 0;

    if (!cachingOn) {
      uncached = dec.prefixTokens + dec.newTailTokens;
      coldMisses += 1;
    } else if (isWarm && st.prefixKey === dec.prefixKey) {
      // WARM CACHE HIT!
      warmHits += 1;
      cacheRead = Math.min(dec.prefixTokens, Math.max(st.cachedTokens, globalHit));
      const addedPrefix = Math.max(0, dec.prefixTokens - cacheRead);
      if (hasExplicitCacheWrite) {
        if (stepTtl === "1h") cwLong = addedPrefix;
        else cwShort = addedPrefix;
        uncached = dec.newTailTokens;
      } else {
        uncached = addedPrefix + dec.newTailTokens;
      }
    } else if (isWarm && st.prefixKey !== null && st.prefixKey !== dec.prefixKey) {
      // WARM PREFIX EVICTION — conversation prefix changed inside active TTL window!
      // Any globally cached static system prompt + tools above breakpoint 1 still hits cache_read.
      warmPrefixEvictions += 1;
      cacheRead = globalHit;
      const rewrittenPrefix = Math.max(0, dec.prefixTokens - globalHit);
      if (hasExplicitCacheWrite) {
        if (stepTtl === "1h") cwLong = rewrittenPrefix;
        else cwShort = rewrittenPrefix;
        uncached = dec.newTailTokens;
      } else {
        uncached = rewrittenPrefix + dec.newTailTokens;
      }
      // Measure exact eviction penalty on the conversation tokens above global static prefix
      const wouldHaveHit = Math.max(0, Math.min(dec.prefixTokens, st.cachedTokens) - globalHit);
      const writeRate =
        hasExplicitCacheWrite
          ? stepTtl === "1h"
            ? (rule.cacheWriteLongPerMTok ?? rule.inputPerMTok)
            : (rule.cacheWriteShortPerMTok ?? rule.inputPerMTok)
          : rule.inputPerMTok;
      warmPrefixEvictionCostMicroUsd += Math.max(
        0,
        tokensToMicroUsd(wouldHaveHit, writeRate - rule.cacheReadPerMTok),
      );
    } else {
      // COLD MISS (first event or session TTL expired)
      coldMisses += 1;
      cacheRead = globalHit;
      const coldWritePrefix = Math.max(0, dec.prefixTokens - globalHit);
      if (hasExplicitCacheWrite) {
        if (stepTtl === "1h") cwLong = coldWritePrefix;
        else cwShort = coldWritePrefix;
        uncached = dec.newTailTokens;
      } else {
        uncached = coldWritePrefix + dec.newTailTokens;
      }
    }

    const priced = priceSimulatedStep({
      rule,
      uncachedInput: uncached,
      cacheRead,
      cacheWriteShort: cwShort,
      cacheWriteLong: cwLong,
      output: dec.outputTokens,
    });

    bUncached += priced.uncachedInput;
    bCacheRead += priced.cacheRead;
    bCacheWrite += priced.cacheWrite;
    bOutput += priced.output;
    bCliff += priced.cliffSurcharge;
    bOverhead += dec.overheadCostMicroUsd ?? 0;
    if (priced.isCliff) cliffEvents += 1;

    st.lastActiveMs = item.event.timestampMs;
    st.prefixKey = cachingOn ? dec.prefixKey : null;
    // Explicit cache_control (Anthropic) caches up to prefixTokens (cr+cw); automatic caching caches full input
    st.cachedTokens = cachingOn
      ? (hasExplicitCacheWrite ? dec.prefixTokens : dec.prefixTokens + dec.newTailTokens)
      : 0;
    st.ttlMs = stepTtlMs;
    if (cachingOn) globalLastByModel.set(modelId, item.event.timestampMs);
    eventsReplayed += 1;
  }

  const totalCostMicroUsd = bUncached + bCacheRead + bCacheWrite + bOutput + bCliff + bOverhead;
  const denomDays = Math.max(1 / 24, daysCovered);
  const dailyCostMicroUsd = Math.round(totalCostMicroUsd / denomDays);

  return {
    summary: {
      name: policy.name,
      description: policy.description,
      adapter: policy.adapter,
      eventsReplayed,
      sessionsReplayed: states.size,
      triggeredEvents,
      warmHits,
      warmPrefixEvictions,
      coldMisses,
      cliffEvents,
      totalCostMicroUsd,
      dailyCostMicroUsd,
      bucketsMicroUsd: {
        uncachedInput: bUncached,
        cacheRead: bCacheRead,
        cacheWrite: bCacheWrite,
        output: bOutput,
        cliffSurcharge: bCliff,
        overhead: bOverhead,
      },
      warmPrefixEvictionCostMicroUsd,
    },
    coldUnexpectedHistoryHitShare: coldMisses > 0 ? coldUnexpectedHistoryHits / coldMisses : 0,
  };
}

export function evaluateReplayVerdict(opts: {
  readonly baseline: ReplayVariantSummary;
  readonly candidate: ReplayVariantSummary;
  readonly daysCovered: number;
  readonly baselineFitErrorPct: number | null;
  readonly maxFitErrorPct: number;
  readonly minSavingsPct: number;
  readonly minDailySavingsMicroUsd: number;
  readonly capability: ReplayCapability;
  readonly policy: ReplayPolicyConfig;
  readonly coldUnexpectedHistoryHitShare?: number;
}): ReplayVariantVerdict {
  const { baseline, candidate, daysCovered, baselineFitErrorPct, maxFitErrorPct } = opts;
  const denomDays = Math.max(1 / 24, daysCovered);
  const dailyDeltaMicroUsd = candidate.dailyCostMicroUsd - baseline.dailyCostMicroUsd;
  const dailyDeltaPct =
    baseline.dailyCostMicroUsd > 0 ? (dailyDeltaMicroUsd / baseline.dailyCostMicroUsd) * 100 : 0;
  const monthlyDeltaMicroUsd = Math.round(dailyDeltaMicroUsd * 30);

  const cwDailyDelta = Math.round(
    (candidate.bucketsMicroUsd.cacheWrite - baseline.bucketsMicroUsd.cacheWrite) / denomDays,
  );
  const overheadDailyDelta = Math.round(
    (candidate.bucketsMicroUsd.overhead - baseline.bucketsMicroUsd.overhead) / denomDays,
  );
  const warmPrefixEvictionDelta = candidate.warmPrefixEvictions - baseline.warmPrefixEvictions;

  const reasons: string[] = [];

  // 1. Refuse cross-session TTL / cold-compaction rules if trace lacks session_id
  const needsCrossSession =
    opts.policy.adapter === "builtin" &&
    (opts.policy.rule === "cache_ttl" || opts.policy.rule === "cold_compaction" || opts.policy.rule === "window_cut");
  if (needsCrossSession && opts.capability !== "cross_session") {
    reasons.push(
      `Trace lacks session_id/conversation_id (capability=${opts.capability}); cannot verify cross-session TTL or cold-start policies accurately`,
    );
    return make("MODEL_MISMATCH");
  }

  // 2. Mandatory Baseline Self-Calibration Gate
  if (baselineFitErrorPct !== null && Math.abs(baselineFitErrorPct) > maxFitErrorPct) {
    reasons.push(
      `Baseline fit error ${baselineFitErrorPct >= 0 ? "+" : ""}${baselineFitErrorPct.toFixed(1)}% exceeds ±${maxFitErrorPct}% calibration gate`,
    );
    if (baselineFitErrorPct > maxFitErrorPct && (opts.coldUnexpectedHistoryHitShare ?? 0) >= 0.15) {
      reasons.push(
        `${Math.round((opts.coldUnexpectedHistoryHitShare ?? 0) * 100)}% of simulated cold starts still hit real cache_read above the static prompt floor — session_id is likely per-run instead of per-conversation/user thread`,
      );
    }
    return make("MODEL_MISMATCH");
  }

  // 3. Cost Regression Gate (catches +$6/day warm-prefix evictions & overhead regressions!)
  if (dailyDeltaMicroUsd > 0 && (dailyDeltaPct >= 0.5 || dailyDeltaMicroUsd >= 500_000)) {
    const drivers: string[] = [];
    if (warmPrefixEvictionDelta > 0) {
      const evictDaily = Math.round(
        (candidate.warmPrefixEvictionCostMicroUsd - baseline.warmPrefixEvictionCostMicroUsd) / denomDays,
      );
      drivers.push(
        `+${warmPrefixEvictionDelta} warm-prefix evictions (+$${(Math.max(0, evictDaily) / 1e6).toFixed(2)}/day)`,
      );
    }
    if (cwDailyDelta > 200_000) {
      drivers.push(`cache_write +$${(cwDailyDelta / 1e6).toFixed(2)}/day`);
    }
    if (overheadDailyDelta > 100_000) {
      drivers.push(`auxiliary overhead +$${(overheadDailyDelta / 1e6).toFixed(2)}/day`);
    }
    reasons.push(
      `Policy is +$${(dailyDeltaMicroUsd / 1e6).toFixed(2)}/day (+${dailyDeltaPct.toFixed(1)}%) MORE expensive than baseline${drivers.length > 0 ? `: ${drivers.join(", ")}` : ""}`,
    );
    return make("COST_REGRESSION");
  }

  // 4. Zero-Impact Gate (kills $0/day speculative over-engineering!)
  const savingsDaily = -dailyDeltaMicroUsd;
  const savingsPct = -dailyDeltaPct;
  if (candidate.triggeredEvents === 0 || (savingsPct < opts.minSavingsPct && savingsDaily < opts.minDailySavingsMicroUsd)) {
    reasons.push(
      candidate.triggeredEvents === 0
        ? "Policy triggered 0 times across the multi-day timeline ($0.00/day impact)"
        : `Net savings $${(savingsDaily / 1e6).toFixed(2)}/day (${savingsPct.toFixed(1)}%) below materiality threshold`,
    );
    return make("ZERO_IMPACT");
  }

  // 5. Verified Net Multi-Day Savings!
  const extras: string[] = [];
  if (cwDailyDelta < -200_000) extras.push(`cache_write -$${(Math.abs(cwDailyDelta) / 1e6).toFixed(2)}/day`);
  if (overheadDailyDelta > 50_000) extras.push(`incl. overhead +$${(overheadDailyDelta / 1e6).toFixed(2)}/day`);
  reasons.push(
    `Verified -$${(savingsDaily / 1e6).toFixed(2)}/day (-${savingsPct.toFixed(1)}%) across ${daysCovered.toFixed(1)}d (${candidate.triggeredEvents.toLocaleString("en-US")} triggered)${extras.length > 0 ? `; ${extras.join(", ")}` : ""}`,
  );
  return make("COST_VERIFIED");

  function make(verdict: ReplayVerdictKind): ReplayVariantVerdict {
    return {
      variantName: candidate.name,
      verdict,
      dailyDeltaMicroUsd,
      dailyDeltaPct: Math.round(dailyDeltaPct * 100) / 100,
      monthlyDeltaMicroUsd,
      cacheWriteDailyDeltaMicroUsd: cwDailyDelta,
      overheadDailyDeltaMicroUsd: overheadDailyDelta,
      warmPrefixEvictionDelta,
      reasons,
    };
  }
}

export function simulateMultiDayReplay(opts: {
  readonly events: readonly CanonicalLlmEvent[];
  readonly config: ReplayConfig;
  readonly catalog: PriceCatalog;
  readonly projectPath: string;
  readonly traceSourcePath: string;
  readonly runId: string;
}): ReplayResult {
  const { config, catalog, projectPath, traceSourcePath, runId } = opts;

  // Filter events to target feature/functionId if specified
  const filterKey = config.functionId ?? config.feature;
  const scopedEvents = filterKey
    ? opts.events.filter((e) => e.functionId === filterKey || e.feature === filterKey)
    : opts.events;
  const activeEvents = scopedEvents.length > 0 ? scopedEvents : opts.events;

  const capability = detectCapability(activeEvents);
  const timeline = buildTimeline(activeEvents, capability);

  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = 0;
  let reportedCostSumUsd = 0;
  let reportedCount = 0;
  for (const item of timeline) {
    if (item.event.timestampMs < minTs) minTs = item.event.timestampMs;
    if (item.event.timestampMs > maxTs) maxTs = item.event.timestampMs;
    if (item.event.reportedCostUsd !== undefined && item.event.reportedCostUsd >= 0) {
      reportedCostSumUsd += item.event.reportedCostUsd;
      reportedCount += 1;
    }
  }

  const spanDays =
    Number.isFinite(minTs) && maxTs > minTs
      ? Math.max(1 / 24, (maxTs - minTs) / 86_400_000)
      : 1;
  // Round display days cleanly (e.g. 3.98d -> 4.0d)
  const daysCovered = Math.round(spanDays * 10) / 10;

  const empirical = buildEmpiricalRules(activeEvents, catalog);
  const defaultTtl = config.defaultCacheTtl ?? "5m";
  const globalStaticPrefixes = inferGlobalStaticPrefixes(timeline, ttlToMs(defaultTtl));
  const maxFitErrorPct = config.maxFitErrorPct ?? 15;
  const minSavingsPct = config.minSavingsPct ?? 1.0;
  const minDailySavingsMicroUsd = Math.round((config.minDailySavingsUsd ?? 0.5) * 1_000_000);

  const baselinePolicy: ReplayPolicyConfig = config.baseline ?? {
    name: "baseline",
    description: "Current production behavior",
    adapter: "builtin",
    rule: "baseline",
  };

  const baselineSim = simulatePolicy({
    policy: baselinePolicy,
    timeline,
    daysCovered: spanDays,
    defaultTtl,
    catalog,
    empirical,
    globalStaticPrefixes,
    projectPath,
  });
  const baseline = baselineSim.summary;

  const hasReportedAnchor = timeline.length > 0 && reportedCount / timeline.length >= 0.5 && reportedCostSumUsd > 0;
  const actualDailyMicro = hasReportedAnchor ? Math.round((reportedCostSumUsd * 1_000_000) / spanDays) : null;
  const baselineFitErrorPct =
    actualDailyMicro !== null && actualDailyMicro > 0
      ? Math.round(((baseline.dailyCostMicroUsd - actualDailyMicro) / actualDailyMicro) * 10000) / 100
      : null;

  const candidates = config.candidates.map((policy) =>
    simulatePolicy({
      policy,
      timeline,
      daysCovered: spanDays,
      defaultTtl,
      catalog,
      empirical,
      globalStaticPrefixes,
      projectPath,
    }).summary,
  );

  const verdicts = candidates.map((cand, idx) =>
    evaluateReplayVerdict({
      baseline,
      candidate: cand,
      daysCovered: spanDays,
      baselineFitErrorPct,
      maxFitErrorPct,
      minSavingsPct,
      minDailySavingsMicroUsd,
      capability,
      policy: config.candidates[idx],
      coldUnexpectedHistoryHitShare: baselineSim.coldUnexpectedHistoryHitShare,
    }),
  );

  return {
    schemaVersion: "trimto.replay.v1",
    runId,
    generatedAt: new Date().toISOString(),
    projectPath: resolve(projectPath),
    traceSourcePath,
    feature: config.feature ?? filterKey ?? "all",
    functionId: config.functionId,
    targetRootKey: config.targetRootKey,
    title: config.title,
    capability,
    daysCovered,
    eventsReplayed: baseline.eventsReplayed,
    sessionsReplayed: baseline.sessionsReplayed,
    actualDailySpendMicroUsd:
      actualDailyMicro !== null ? known(actualDailyMicro) : unavailable("no_reported_cost_usd"),
    baselineFitErrorPct,
    maxFitErrorPct,
    baseline,
    candidates,
    verdicts,
  };
}

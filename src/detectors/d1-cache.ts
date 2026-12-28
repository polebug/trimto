import type { PricedLlmEvent } from "../core/ledger.js";
import { type ModelPriceRule, resolveModelPrice, tokensToMicroUsd } from "../core/pricing.js";
import { type CostClaim, type Finding, known, unavailable } from "../core/types.js";
import { type DetectorContext, cashCostOf, isCashEvent, medianNumber } from "./correlate.js";

const TTL_5M_MS = 300_000;
const TTL_1H_MS = 3_600_000;

/**
 * Chronological cache-prefix timeline cost simulator for a single cache scope
 * (`sessionId ?? traceId`, `modelId`, `cacheScopeKey`).
 * Accurately models 5m TTL (1.25x write / 0.1x read), 1h TTL (2.0x write / 0.1x read),
 * and cache-off (1.0x uncached input) across real inter-request timestamps.
 */
export function simulateScopedCacheTtl(
  scopedEvents: readonly PricedLlmEvent[],
  mode: "5m" | "1h" | "off",
  rule: ModelPriceRule,
): { costMicroUsd: number; warmHits: number; writes: number } {
  const ordered = [...scopedEvents].sort((a, b) => a.event.timestampMs - b.event.timestampMs);
  const ttlMs = mode === "1h" ? TTL_1H_MS : mode === "5m" ? TTL_5M_MS : 0;
  const rIn = rule.inputPerMTok;
  const rCr = rule.cacheReadPerMTok;
  const rCw =
    mode === "1h"
      ? (rule.cacheWriteLongPerMTok ?? rIn * 2.0)
      : mode === "5m"
        ? (rule.cacheWriteShortPerMTok ?? rIn * 1.25)
        : rIn;

  let lastTs = -Infinity;
  let cachedPrefixTok = 0;
  let lastPrefixHash: string | undefined;
  let totalMicro = 0;
  let warmHits = 0;
  let writes = 0;

  for (const pe of ordered) {
    const ev = pe.event;
    // Estimate prefix eligible for caching from observed cached+written prefix or totalInput
    const observedPrefix =
      ev.cacheReadTokens + ev.cacheWriteShortTokens + ev.cacheWriteLongTokens > 0
        ? ev.cacheReadTokens + ev.cacheWriteShortTokens + ev.cacheWriteLongTokens
        : ev.totalInputTokens;
    const uncachedTail = Math.max(0, ev.totalInputTokens - observedPrefix);

    if (mode === "off") {
      totalMicro += tokensToMicroUsd(ev.totalInputTokens, rIn);
      continue;
    }

    const gapMs = ev.timestampMs - lastTs;
    const hashUnchanged =
      !ev.prefixHash || !lastPrefixHash || ev.prefixHash === lastPrefixHash;
    const isWarm = cachedPrefixTok > 0 && gapMs >= 0 && gapMs < ttlMs && hashUnchanged;

    if (isWarm) {
      const reused = Math.min(cachedPrefixTok, observedPrefix);
      const newlyWritten = Math.max(0, observedPrefix - reused);
      totalMicro += tokensToMicroUsd(reused, rCr);
      if (newlyWritten > 0) {
        totalMicro += tokensToMicroUsd(newlyWritten, rCw);
        writes += 1;
      }
      totalMicro += tokensToMicroUsd(uncachedTail, rIn);
      cachedPrefixTok = observedPrefix;
      warmHits += 1;
    } else {
      totalMicro += tokensToMicroUsd(observedPrefix, rCw);
      totalMicro += tokensToMicroUsd(uncachedTail, rIn);
      cachedPrefixTok = observedPrefix;
      writes += 1;
    }
    lastTs = ev.timestampMs;
    if (ev.prefixHash) lastPrefixHash = ev.prefixHash;
  }

  return { costMicroUsd: totalMicro, warmHits, writes };
}

function cacheScopeIdOf(pe: PricedLlmEvent): string {
  const ev = pe.event;
  const session = ev.sessionId ?? ev.traceId ?? ev.eventId;
  const scope = ev.cacheScopeKey ?? "";
  return `${session}::${ev.modelId}::${scope}`;
}

export function detectCacheIssues(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const cashEvents = g.pricedEvents.filter(isCashEvent);
    const hasTraces = cashEvents.length > 0;
    const cacheReadMeasurable = !hasTraces || cashEvents.some((pe) => pe.event.cacheReadAvailable !== false);

    const totalInput = cashEvents.reduce((s, pe) => s + pe.event.totalInputTokens, 0);
    const cacheRead = cashEvents.reduce((s, pe) => s + pe.event.cacheReadTokens, 0);
    const cacheHitRate = totalInput > 0 ? cacheRead / totalInput : 0;
    const medianInput = medianNumber(cashEvents.map((pe) => pe.event.totalInputTokens));
    const uncachedInputMicro = cashEvents.reduce((s, pe) => s + pe.priced.buckets.uncachedInput, 0);
    const promptTokens = cs?.prompt?.estimatedTokens ?? 0;

    // ── L0-08: Missing Explicit Cache Breakpoints (Anthropic) ──
    // Guard: NEVER report "0% cache reads" when runtime traces actually show cacheRead > 0!
    const modelStr = (cs?.modelId ?? cashEvents[0]?.event.modelId ?? "").toLowerCase();
    const isAnthropic = modelStr.includes("claude") || cs?.sdk === "anthropic";
    const runtimeShowsZeroCache =
      hasTraces && cacheReadMeasurable && cashEvents.length >= 10 && cacheRead === 0 && medianInput >= 1_500;
    const staticMissingCache =
      !hasTraces && (promptTokens >= 1_500 || (cs?.boundToolCount ?? 0) >= 5);

    if (isAnthropic && cs && !cs.hasCacheControl && (runtimeShowsZeroCache || staticMissingCache)) {
      let simulatedSavingsMicro = 0;
      const claims: CostClaim[] = [];

      if (runtimeShowsZeroCache) {
        // Group strictly by (sessionId ?? traceId, modelId, cacheScopeKey) so unrelated scopes never share a prefix!
        const byScope = new Map<string, PricedLlmEvent[]>();
        for (const pe of cashEvents) {
          const k = cacheScopeIdOf(pe);
          const arr = byScope.get(k) ?? [];
          arr.push(pe);
          byScope.set(k, arr);
        }
        for (const scoped of byScope.values()) {
          if (scoped.length < 2) continue;
          const rule = scoped[0].priced.rule ?? resolveModelPrice(ctx.catalog, scoped[0].event.modelId);
          if (!rule) continue;
          const baseOff = simulateScopedCacheTtl(scoped, "off", rule).costMicroUsd;
          const sim5m = simulateScopedCacheTtl(scoped, "5m", rule).costMicroUsd;
          const delta = baseOff - sim5m;
          if (delta > 0) {
            simulatedSavingsMicro += delta;
            const share = delta / scoped.length;
            for (const pe of scoped) {
              claims.push({
                eventId: pe.event.eventId,
                bucket: "uncachedInput",
                amountMicroUsd: Math.round(share),
              });
            }
          }
        }
      }

      if (!hasTraces || simulatedSavingsMicro > 0 || uncachedInputMicro >= 1_000_000) {
        findings.push({
          id: `l0-08-missing-cache-control-${g.featureKey}`,
          ruleId: "L0-08",
          rootKey: "missing_anthropic_cache_control",
          uxLevel: "L0",
          economicEvidence: runtimeShowsZeroCache && simulatedSavingsMicro > 0 ? "S" : "A",
          category: "D1_CACHE",
          severity: simulatedSavingsMicro >= 10_000_000 || (runtimeShowsZeroCache && cashEvents.length >= 20) ? "high" : "medium",
          featureKey: g.featureKey,
          title: runtimeShowsZeroCache
            ? `Anthropic callsite has 0% cache reads across ${cashEvents.length} calls (missing \`cacheControl\`)`
            : `Anthropic callsite (~${promptTokens.toLocaleString("en-US")} prompt tok, ${cs.boundToolCount} tool(s)) omits explicit \`cacheControl\``,
          currentSpendMicroUsd:
            runtimeShowsZeroCache && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
          addressableSpendMicroUsd:
            runtimeShowsZeroCache && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
          estimatedSavings: {
            microUsdRange:
              runtimeShowsZeroCache && simulatedSavingsMicro > 0
                ? known([simulatedSavingsMicro, simulatedSavingsMicro])
                : unavailable(runtimeShowsZeroCache ? "addressable_spend_only" : "static_only"),
            tokensRange: unavailable("cache_discount_price_reduction"),
            confidence: runtimeShowsZeroCache && simulatedSavingsMicro > 0 ? "high" : "medium",
            requiresBenchVerification: false,
            formula:
              simulatedSavingsMicro > 0
                ? "timelineSim(off) − timelineSim(5m) across identical (session, model, scope)"
                : "addressable_uncached_input_spend (static / no multi-step reuse proved)",
          },
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [
            `${cs.file}:${cs.line} (${cs.operation}, model=${cs.modelId ?? "claude"}, cacheControl=missing)`,
            ...(runtimeShowsZeroCache
              ? [`${g.featureKey} (${cashEvents.length} calls, cache_read=0, median ${Math.round(medianInput).toLocaleString("en-US")} in-tok)`]
              : []),
          ],
          costClaims: claims.length > 0 ? claims : undefined,
          falsePositiveGuards: [
            "Suppressed whenever runtime traces show cacheReadTokens > 0",
            "Timeline simulator deducts 1.25x cold-write overhead and isolates unrelated scopes",
          ],
          remediation: {
            summary: "Add explicit `cacheControl: { type: 'ephemeral' }` breakpoints on the static system prompt and final tool definition.",
            steps: [
              "Mark the static system block and tool list with Anthropic `cacheControl: { type: 'ephemeral' }`",
              "Ensure static prefix exceeds Anthropic minimum threshold (1,024–4,096 tokens depending on model)",
              "Confirm `cache_read_input_tokens` rises after deploy with zero prompt text change",
            ],
            codeHint: `providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } }`,
          },
        });
      }
    }

    // ── L0-14: Mid-Run Cache Zeroing (Intra-Run Warm Prefix Eviction) ──
    if (hasTraces && cacheReadMeasurable) {
      const byTrace = new Map<string, PricedLlmEvent[]>();
      for (const pe of cashEvents) {
        if (!pe.event.traceId) continue;
        const arr = byTrace.get(pe.event.traceId) ?? [];
        arr.push(pe);
        byTrace.set(pe.event.traceId, arr);
      }

      let zeroingEvents = 0;
      let zeroingStepSpendMicro = 0;
      let zeroingWasteMicro = 0;
      let missedPrefixTokSum = 0;
      const zeroingRefs: string[] = [];
      const claims: CostClaim[] = [];

      for (const [tid, runEvs] of byTrace) {
        if (runEvs.length < 2) continue;
        const ordered = [...runEvs].sort((a, b) => a.event.timestampMs - b.event.timestampMs);
        for (let i = 1; i < ordered.length; i++) {
          const prev = ordered[i - 1];
          const cur = ordered[i];
          // Must be same model, same cacheScopeKey, and well within 5m TTL
          if (cur.event.modelId !== prev.event.modelId) continue;
          if ((cur.event.cacheScopeKey ?? "") !== (prev.event.cacheScopeKey ?? "")) continue;
          const gapMs = cur.event.timestampMs - prev.event.timestampMs;
          if (gapMs < 0 || gapMs >= 290_000) continue;

          const prevWarmPrefix =
            prev.event.cacheReadTokens + prev.event.cacheWriteShortTokens + prev.event.cacheWriteLongTokens;
          if (prevWarmPrefix < 5_000 || prev.event.cacheReadTokens < 3_000) continue;

          // Step i dropped cache reads to <20% of prior warm prefix while rewriting/paying uncached
          const rewriteOrUncached =
            cur.event.cacheWriteShortTokens + cur.event.cacheWriteLongTokens + cur.event.inputTokens;
          if (cur.event.cacheReadTokens < prevWarmPrefix * 0.2 && rewriteOrUncached >= 5_000) {
            const lostTok = Math.min(prevWarmPrefix - cur.event.cacheReadTokens, rewriteOrUncached);
            const rule = cur.priced.rule;
            const stepCash = cashCostOf(cur);
            const crRate = rule ? rule.cacheReadPerMTok : 0.3;
            const cwTok = cur.event.cacheWriteShortTokens + cur.event.cacheWriteLongTokens;
            const actualPerMTok =
              cwTok > 0 && cur.priced.buckets.cacheWriteShort + cur.priced.buckets.cacheWriteLong > 0
                ? (cur.priced.buckets.cacheWriteShort + cur.priced.buckets.cacheWriteLong) / cwTok
                : cur.event.inputTokens > 0 && cur.priced.buckets.uncachedInput > 0
                  ? cur.priced.buckets.uncachedInput / cur.event.inputTokens
                  : (rule?.cacheWriteShortPerMTok ?? rule?.inputPerMTok ?? 3.0);
            const expectedReadMicro = Math.round(lostTok * crRate);
            const rawExcess = Math.round(lostTok * Math.max(0, actualPerMTok - crRate));
            const maxSavable = stepCash > expectedReadMicro ? stepCash - expectedReadMicro : Math.round(stepCash * 0.85);
            const excessMicro = Math.max(0, Math.min(maxSavable, rawExcess));
            if (excessMicro > 0) {
              zeroingEvents += 1;
              zeroingStepSpendMicro += stepCash > 0 ? stepCash : excessMicro + expectedReadMicro;
              zeroingWasteMicro += excessMicro;
              missedPrefixTokSum += lostTok;
              claims.push({
                eventId: cur.event.eventId,
                bucket: cwTok > 0 ? "cacheWriteShort" : "uncachedInput",
                amountMicroUsd: excessMicro,
              });
              if (zeroingRefs.length < 4) {
                const reasonTag = cur.event.cacheMissReason ? `, diag=${cur.event.cacheMissReason}` : "";
                zeroingRefs.push(
                  `${tid} (step ${i}: cache_read ${Math.round(prev.event.cacheReadTokens / 1000)}k→${Math.round(cur.event.cacheReadTokens / 1000)}k in ${Math.round(gapMs / 1000)}s${reasonTag})`,
                );
              }
            }
          }
        }
      }

      if (zeroingEvents >= 3 && zeroingWasteMicro >= 500_000) {
        findings.push({
          id: `l0-14-mid-run-cache-zeroing-${g.featureKey}`,
          ruleId: "L0-14",
          rootKey: "mid_run_cache_zeroing",
          uxLevel: "L0",
          economicEvidence: "S",
          category: "D1_CACHE",
          severity: zeroingWasteMicro >= 10_000_000 ? "high" : "medium",
          featureKey: g.featureKey,
          title: `Mid-run cache zeroing on ${zeroingEvents.toLocaleString("en-US")} step(s) dropped warm cache reads <20% within <5m`,
          currentSpendMicroUsd: known(zeroingStepSpendMicro),
          addressableSpendMicroUsd: known(zeroingStepSpendMicro),
          estimatedSavings: {
            microUsdRange: known([zeroingWasteMicro, zeroingWasteMicro]),
            tokensRange: known([missedPrefixTokSum, missedPrefixTokSum]),
            confidence: "high",
            requiresBenchVerification: false,
            formula: "sum(lostReusablePrefixTok × (actualRewriteRate − cacheReadRate)) on same-run <5m drops",
          },
          codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
          traceEvidenceRefs: zeroingRefs,
          totalMatches: zeroingEvents,
          costClaims: claims,
          falsePositiveGuards: [
            "Requires identical modelId and cacheScopeKey within <290s of prior warm step",
            "Counts only the rewrite/uncached premium above 0.1x cache-read rate",
          ],
          remediation: {
            summary:
              "Stop rebuilding system prompts, tool arrays, or earlier messages mid-run so the active prefix stays byte-identical across steps.",
            steps: [
              "Enable provider cache diagnostics (`diagnostics.previous_message_id` on Anthropic or `prompt_cache_options.comparison_response_id` on OpenAI Responses) to pinpoint the exact first diverging block",
              "Keep tool definitions deterministically sorted and avoid mutating `system` or prior `messages` inside agent step hooks",
              "Verify mid-run cache_read continuity stays monotonic across steps in `trimto replay`",
            ],
          },
        });
      }
    }

    // ── L0-15: Warm <5m Cross-Run Cache Miss (Same Session / Scope) ──
    if (hasTraces && cacheReadMeasurable) {
      const byScope = new Map<string, PricedLlmEvent[]>();
      for (const pe of cashEvents) {
        if (!pe.event.sessionId) continue; // Needs true cross-run session key
        const k = cacheScopeIdOf(pe);
        const arr = byScope.get(k) ?? [];
        arr.push(pe);
        byScope.set(k, arr);
      }

      let warmMissCount = 0;
      let warmEligibleCount = 0;
      let warmMissStepSpendMicro = 0;
      let warmMissWasteMicro = 0;
      let warmMissedTok = 0;
      const warmMissRefs: string[] = [];
      const claims: CostClaim[] = [];

      for (const scoped of byScope.values()) {
        if (scoped.length < 2) continue;
        const ordered = [...scoped].sort((a, b) => a.event.timestampMs - b.event.timestampMs);
        for (let i = 1; i < ordered.length; i++) {
          const prev = ordered[i - 1];
          const cur = ordered[i];
          // Focus on cross-run step-0 handoffs (distinct traceId) so L0-14 and L0-15 don't overlap!
          if (cur.event.traceId && prev.event.traceId && cur.event.traceId === prev.event.traceId) continue;
          const gapMs = cur.event.timestampMs - prev.event.timestampMs;
          if (gapMs < 0 || gapMs >= 290_000) continue;

          const prevPrefix =
            prev.event.eligiblePrefixTokens ??
            Math.max(
              prev.event.cacheReadTokens + prev.event.cacheWriteShortTokens + prev.event.cacheWriteLongTokens,
              Math.min(prev.event.totalInputTokens, cur.event.totalInputTokens),
            );
          if (prevPrefix < 5_000) continue;
          warmEligibleCount += 1;

          const curEligible = cur.event.eligiblePrefixTokens ?? Math.min(prevPrefix, cur.event.totalInputTokens);
          if (cur.event.cacheReadTokens < curEligible * 0.25) {
            const missedTok = Math.max(0, curEligible - cur.event.cacheReadTokens);
            const rule = cur.priced.rule;
            const stepCash = cashCostOf(cur);
            const crRate = rule ? rule.cacheReadPerMTok : 0.3;
            const cwTok = cur.event.cacheWriteShortTokens + cur.event.cacheWriteLongTokens;
            const actualRate =
              cwTok > 0 && cur.priced.buckets.cacheWriteShort + cur.priced.buckets.cacheWriteLong > 0
                ? (cur.priced.buckets.cacheWriteShort + cur.priced.buckets.cacheWriteLong) / cwTok
                : cur.event.inputTokens > 0 && cur.priced.buckets.uncachedInput > 0
                  ? cur.priced.buckets.uncachedInput / cur.event.inputTokens
                  : (rule?.inputPerMTok ?? 2.5);
            const expectedReadMicro = Math.round(missedTok * crRate);
            const rawWaste = Math.round(missedTok * Math.max(0, actualRate - crRate));
            const maxSavable = stepCash > expectedReadMicro ? stepCash - expectedReadMicro : Math.round(stepCash * 0.85);
            const wasteMicro = Math.max(0, Math.min(maxSavable, rawWaste));
            if (wasteMicro > 0) {
              warmMissCount += 1;
              warmMissStepSpendMicro += stepCash > 0 ? stepCash : wasteMicro + expectedReadMicro;
              warmMissWasteMicro += wasteMicro;
              warmMissedTok += missedTok;
              claims.push({
                eventId: cur.event.eventId,
                bucket: cwTok > 0 ? "cacheWriteShort" : "uncachedInput",
                amountMicroUsd: wasteMicro,
              });
              if (warmMissRefs.length < 4) {
                const diag = cur.event.cacheMissReason ? `, diag=${cur.event.cacheMissReason}` : "";
                warmMissRefs.push(
                  `${cur.event.traceId ?? cur.event.eventId} (gap=${Math.round(gapMs / 1000)}s, cr=${Math.round(cur.event.cacheReadTokens / 1000)}k/${Math.round(curEligible / 1000)}k eligible${diag})`,
                );
              }
            }
          }
        }
      }

      if (warmMissCount >= 5 && warmEligibleCount >= 10 && warmMissCount / warmEligibleCount >= 0.3 && warmMissWasteMicro >= 1_000_000) {
        const missPct = ((warmMissCount / warmEligibleCount) * 100).toFixed(1);
        findings.push({
          id: `l0-15-warm-5m-miss-${g.featureKey}`,
          ruleId: "L0-15",
          rootKey: "warm_5m_cache_miss",
          uxLevel: "L0",
          economicEvidence: "S",
          category: "D1_CACHE",
          severity: warmMissWasteMicro >= 10_000_000 ? "high" : "medium",
          featureKey: g.featureKey,
          title: `${missPct}% (${warmMissCount}/${warmEligibleCount}) of warm <5m cross-run calls missed eligible prefix cache`,
          currentSpendMicroUsd: known(warmMissStepSpendMicro),
          addressableSpendMicroUsd: known(warmMissStepSpendMicro),
          estimatedSavings: {
            microUsdRange: known([warmMissWasteMicro, warmMissWasteMicro]),
            tokensRange: known([warmMissedTok, warmMissedTok]),
            confidence: "high",
            requiresBenchVerification: false,
            formula: "sum(missedEligiblePrefixTok × (actualRate − cacheReadRate)) on same-session <5m handoffs",
          },
          codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
          traceEvidenceRefs: warmMissRefs,
          totalMatches: warmMissCount,
          costClaims: claims,
          falsePositiveGuards: [
            "Requires identical sessionId, modelId, and cacheScopeKey with inter-run gap <290s",
            "Excludes intra-run steps already accounted for by L0-14",
          ],
          remediation: {
            summary:
              "Stabilize cross-run prompt/tool serialization and cache routing keys so consecutive turns within 5 minutes reuse the warm prefix.",
            steps: [
              "Run Anthropic `diagnostics.previous_message_id` or OpenAI `prompt_cache_options.comparison_response_id` on two <5m consecutive runs to pinpoint the exact diverging token",
              "Sort tool schemas deterministically and keep per-turn dynamic state (timestamps, view filters) strictly after the cached static prefix",
              "On OpenAI legacy models, ensure `prompt_cache_key` is stable per prefix family rather than randomized per request",
            ],
          },
        });
      }
    }

    // ── L0-16: Bidirectional Cache TTL Optimization (5m vs 1h vs Off — Chronological Timeline!) ──
    // Fixes broken D1.3: evaluates true inter-request gaps per (sessionId, modelId, cacheScopeKey).
    // Never recommends switching 1h -> 5m when requests are e.g. 10 minutes apart (where 5m costs MORE)!
    if (hasTraces) {
      const cwEvents = cashEvents.filter(
        (pe) => pe.event.cacheWriteLongTokens > 0 || pe.event.cacheWriteShortTokens > 0,
      );
      if (cwEvents.length >= 2) {
        const byScope = new Map<string, PricedLlmEvent[]>();
        for (const pe of cashEvents) {
          const k = cacheScopeIdOf(pe);
          const arr = byScope.get(k) ?? [];
          arr.push(pe);
          byScope.set(k, arr);
        }

        let currentSimTotal = 0;
        let sim5mTotal = 0;
        let sim1hTotal = 0;
        let simOffTotal = 0;
        let used1hCount = 0;
        let used5mCount = 0;
        let eligibleScopes = 0;
        const claims: CostClaim[] = [];
        const scopeSamples: string[] = [];

        for (const [scopeKey, scoped] of byScope) {
          const rule = scoped[0].priced.rule ?? resolveModelPrice(ctx.catalog, scoped[0].event.modelId);
          if (!rule || rule.provider !== "anthropic") continue;
          const has1h = scoped.some((e) => e.event.cacheWriteLongTokens > 0);
          const has5m = scoped.some((e) => e.event.cacheWriteShortTokens > 0);
          if (!has1h && !has5m) continue;
          eligibleScopes += 1;
          if (has1h) used1hCount += 1;
          else used5mCount += 1;

          const curMode: "1h" | "5m" = has1h ? "1h" : "5m";
          const cCur = simulateScopedCacheTtl(scoped, curMode, rule).costMicroUsd;
          const c5m = simulateScopedCacheTtl(scoped, "5m", rule).costMicroUsd;
          const c1h = simulateScopedCacheTtl(scoped, "1h", rule).costMicroUsd;
          const cOff = simulateScopedCacheTtl(scoped, "off", rule).costMicroUsd;
          currentSimTotal += cCur;
          sim5mTotal += c5m;
          sim1hTotal += c1h;
          simOffTotal += cOff;

          if (scopeSamples.length < 4 && scoped.length >= 2) {
            const ordered = [...scoped].sort((a, b) => a.event.timestampMs - b.event.timestampMs);
            const maxGapMin = Math.round(
              ordered
                .slice(1)
                .reduce((m, e, idx) => Math.max(m, e.event.timestampMs - ordered[idx].event.timestampMs), 0) / 60_000,
            );
            scopeSamples.push(`${scopeKey.split("::")[0]} (${scoped.length} calls, max gap ${maxGapMin}m, mode=${curMode})`);
          }
        }

        if (eligibleScopes > 0 && currentSimTotal > 0) {
          const candidates: Array<{ mode: "5m" | "1h" | "off"; cost: number }> = [
            { mode: "5m", cost: sim5mTotal },
            { mode: "1h", cost: sim1hTotal },
            { mode: "off", cost: simOffTotal },
          ];
          candidates.sort((a, b) => a.cost - b.cost);
          const best = candidates[0];
          const netSavings = currentSimTotal - best.cost;
          const dominantCurMode: "1h" | "5m" = used1hCount >= used5mCount ? "1h" : "5m";

          if (best.mode !== dominantCurMode && netSavings >= 500_000) {
            const cwSpend = cashEvents.reduce(
              (s, e) => s + e.priced.buckets.cacheWriteShort + e.priced.buckets.cacheWriteLong,
              0,
            );
            const perEv = Math.round(netSavings / Math.max(1, cwEvents.length));
            for (const pe of cwEvents) {
              claims.push({
                eventId: pe.event.eventId,
                bucket: dominantCurMode === "1h" ? "cacheWriteLong" : "cacheWriteShort",
                amountMicroUsd: perEv,
              });
            }

            const isNeverReused = best.mode === "off";
            const ruleId = isNeverReused ? "L0-17" : "L0-16";
            const rootKey = isNeverReused ? "cache_write_never_reused" : "cache_ttl_1h_overpay";
            const title = isNeverReused
              ? `Cache writes across ${eligibleScopes} scope(s) are rarely reused within TTL; disabling writes on one-shot prefixes saves net cost`
              : best.mode === "5m"
                ? `Timeline simulation across ${eligibleScopes} scope(s) shows 5m TTL beats current 1h TTL (inter-request gaps don't recoup 2.0× write premium)`
                : `Timeline simulation across ${eligibleScopes} scope(s) shows 1h TTL beats current 5m TTL (5–60m inter-request reuse recoups 2.0× write)`;

            findings.push({
              id: `${ruleId.toLowerCase()}-ttl-${g.featureKey}`,
              ruleId,
              rootKey,
              uxLevel: "L0",
              economicEvidence: "S",
              category: "D1_CACHE",
              severity: netSavings >= 10_000_000 ? "high" : "medium",
              featureKey: g.featureKey,
              title,
              currentSpendMicroUsd: known(cwSpend > 0 ? cwSpend : currentSimTotal),
              addressableSpendMicroUsd: known(cwSpend > 0 ? cwSpend : currentSimTotal),
              estimatedSavings: {
                microUsdRange: known([netSavings, netSavings]),
                tokensRange: known([0, 0]),
                confidence: "high",
                requiresBenchVerification: false,
                formula: `chronologicalTimeline(${dominantCurMode}) − chronologicalTimeline(${best.mode}) across ${eligibleScopes} isolated scope(s)`,
              },
              codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
              traceEvidenceRefs:
                scopeSamples.length > 0
                  ? scopeSamples
                  : [`${g.featureKey} (${eligibleScopes} scopes, sim ${dominantCurMode}→${best.mode})`],
              totalMatches: eligibleScopes,
              costClaims: claims,
              falsePositiveGuards: [
                "Simulates true inter-request timestamps per (sessionId, modelId, cacheScopeKey)",
                "Evaluates 5m, 1h, and off bidirectionally; never recommends a switch that increases simulated cost",
              ],
              remediation: {
                summary:
                  best.mode === "off"
                    ? "Remove ephemeral cache breakpoints on one-shot prefixes that are never read again before expiry."
                    : `Switch ephemeral cache TTL from \`${dominantCurMode}\` to \`${best.mode}\` on this workflow.`,
                steps: [
                  `Configure cache breakpoint TTL to \`${best.mode}\` based on observed inter-request reuse gaps`,
                  "Verify net cache_write + cache_read spend drops on `trimto replay` and `trimto compare`",
                ],
              },
            });
          }
        }
      }
    }

    // ── L0-19: OpenAI prompt_cache_key Misconfiguration (Static) ──
    if (
      cs?.promptCacheKeyExpr &&
      /(?:uuid|randomUUID|Date\.now|new\s+Date|Math\.random|requestId|traceId|spanId)/i.test(cs.promptCacheKeyExpr)
    ) {
      findings.push({
        id: `l0-19-openai-cache-key-${g.featureKey}`,
        ruleId: "L0-19",
        rootKey: "openai_cache_key_misconfig",
        uxLevel: "L0",
        economicEvidence: "A",
        category: "D1_CACHE",
        severity: "high",
        featureKey: g.featureKey,
        title: `OpenAI \`prompt_cache_key\` uses a per-request dynamic value (\`${cs.promptCacheKeyExpr}\`), preventing cache routing reuse`,
        currentSpendMicroUsd: hasTraces && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: hasTraces && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable("addressable_spend_only"),
          tokensRange: unavailable("cache_discount_price_reduction"),
          confidence: "high",
          requiresBenchVerification: false,
          formula: "addressable_uncached_input_spend (use stable prefix-family key and measure cache hit delta)",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [`${cs.file}:${cs.line} (prompt_cache_key=${cs.promptCacheKeyExpr})`],
        remediation: {
          summary: "Replace per-request UUID/timestamp `prompt_cache_key` with a stable key shared by requests using the same static prefix.",
          steps: [
            "Key `prompt_cache_key` by workflow/prompt-version hash rather than request ID or timestamp",
            "Verify `input_tokens_details.cached_tokens` increases after deploy",
          ],
        },
      });
    }

    // ── L1-01: Volatile Prefix Injection (Fixed: NEVER triggers at >=70% hit rate; NO magic multiplier!) ──
    const volatileHits = cs?.prompt?.volatilePrefixHits ?? [];
    const staticVolatileTrigger = volatileHits.length > 0 && (promptTokens >= 500 || (hasTraces && medianInput >= 1200));
    const runtimeLowCache =
      hasTraces && cacheReadMeasurable && cashEvents.length >= 15 && medianInput >= 1500 && cacheHitRate < 0.5;
    // Guard: if runtime traces prove cacheHitRate >= 0.70, do NOT fire a false volatile-prefix savings claim!
    const runtimeHealthyCache = hasTraces && cacheReadMeasurable && cashEvents.length >= 5 && cacheHitRate >= 0.7;

    if (!runtimeHealthyCache && (staticVolatileTrigger || (runtimeLowCache && cs?.prompt?.isDynamic))) {
      findings.push({
        id: `l1-01-volatile-prefix-${g.featureKey}`,
        ruleId: "L1-01",
        rootKey: "volatile_prefix_cache_killer",
        uxLevel: "L1",
        economicEvidence: "A",
        category: "D1_CACHE",
        severity: uncachedInputMicro >= 15_000_000 || (hasTraces && cacheHitRate < 0.15 && cashEvents.length >= 20) ? "high" : "medium",
        featureKey: g.featureKey,
        title: hasTraces
          ? `Cache hit rate is only ${(cacheHitRate * 100).toFixed(1)}% across ${cashEvents.length} calls (median ${Math.round(medianInput / 100) / 10}k input) with volatile prefix tokens`
          : `Dynamic/volatile variable (${volatileHits[0]?.pattern ?? "runtime param"}) interpolated in system prompt prefix (~${promptTokens.toLocaleString("en-US")} est. tokens)`,
        currentSpendMicroUsd: hasTraces && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: hasTraces && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(hasTraces ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("cache_discount_price_reduction"),
          confidence: hasTraces && staticVolatileTrigger ? "high" : "medium",
          requiresBenchVerification: true,
          formula: "addressable_uncached_input_spend (verify exact prefix cache lift via replay / bench)",
        },
        codeRefs: cs
          ? [
              {
                file: cs.prompt?.sourceFile ?? cs.file,
                line: (cs.prompt?.sourceLine ?? cs.line) + (volatileHits[0]?.lineOffset ?? 0),
                symbol: cs.enclosingFunction,
              },
            ]
          : [],
        traceEvidenceRefs: [
          ...volatileHits.slice(0, 2).map(
            (h) =>
              `${cs?.prompt?.sourceFile ?? cs?.file ?? g.featureKey}:${(cs?.prompt?.sourceLine ?? cs?.line ?? 1) + h.lineOffset} (${h.pattern} at ${Math.round(h.positionRatio * 100)}% of prefix)`,
          ),
          ...(hasTraces
            ? [`${g.featureKey} (${cashEvents.length} calls, cache hit ${(cacheHitRate * 100).toFixed(1)}%, median ${Math.round(medianInput).toLocaleString("en-US")} in-tok)`]
            : []),
        ].slice(0, 3),
        falsePositiveGuards: [
          "Suppressed when runtime cacheHitRate >= 70%",
          "Reports addressable uncached input spend pool instead of heuristic percentage savings",
        ],
        remediation: {
          summary: "Move volatile timestamps, IDs, and per-tenant values to the end of the prompt or user message so the static prefix caches byte-for-byte.",
          steps: [
            "Keep all static instructions, formatting rules, and schemas verbatim at the top of `system` / `instructions`",
            "Append per-request metadata (date, tenant/user/store IDs, dynamic state) at the bottom or inside the `user` turn",
            "Verify cache hit rate lift via `trimto replay` (prefixHash) and instruction adherence via `trimto bench`",
          ],
        },
        metrics: {
          cacheHitRatePct: Number((cacheHitRate * 100).toFixed(1)),
          calls: cashEvents.length,
        },
      });
    }

    // ── L2-09: Sliding-Window History Front-Slicing (Static — L2 because history drop impacts memory recall) ──
    if (cs?.hasSlidingHistorySlice) {
      findings.push({
        id: `l2-09-sliding-window-${g.featureKey}`,
        ruleId: "L2-09",
        rootKey: "sliding_window_prefix_bust",
        uxLevel: "L2",
        economicEvidence: "A",
        category: "D1_CACHE",
        severity: "medium",
        featureKey: g.featureKey,
        title: `Front-slicing conversation history (\`messages.slice(-N)\`) mutates the prompt prefix every turn`,
        currentSpendMicroUsd: hasTraces && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: hasTraces && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(hasTraces ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("cache_prefix_stability"),
          confidence: "medium",
          requiresBenchVerification: true,
          formula: "addressable_uncached_input_spend (must verify cold vs warm window cut via replay + bench)",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [`${cs.file}:${cs.line} (history front-slice passed into ${cs.operation})`],
        qualityRisks: [
          "Dropping earlier turns can erase user constraints, preferences, or multi-turn task state",
          "Truncating inside a warm TTL window busts prefix cache and can INCREASE spend",
        ],
        remediation: {
          summary: "Avoid dropping oldest messages inside warm cache windows; apply coarse cold-boundary cuts and verify recall on `trimto bench`.",
          steps: [
            "Pin static system instructions + tools ahead of a cache breakpoint",
            "Trigger window cuts only on cold steps (after TTL expiry) so warm multi-step runs stay cached",
            "Run Dual-Gate `trimto replay` + `trimto bench` before changing truncation thresholds",
          ],
        },
      });
    }

    // ── L2-10: Cold History Cache-Write Dominance (Addressable Spend Pool ONLY — NO [0.25, 0.50] magic multiplier!) ──
    if (hasTraces && cashEvents.length >= 20) {
      const cwTotalMicro = cashEvents.reduce(
        (s, pe) => s + pe.priced.buckets.cacheWriteShort + pe.priced.buckets.cacheWriteLong,
        0,
      );
      const featureCostMicro = cashEvents.reduce((s, pe) => s + cashCostOf(pe), 0);
      const cwShareOfSpend = featureCostMicro > 0 ? cwTotalMicro / featureCostMicro : 0;

      if (cwTotalMicro >= 20_000_000 && cwShareOfSpend >= 0.35) {
        const byTrace = new Map<string, PricedLlmEvent[]>();
        for (const pe of cashEvents) {
          const tid = pe.event.traceId ?? pe.event.sessionId ?? pe.event.eventId;
          const arr = byTrace.get(tid) ?? [];
          arr.push(pe);
          byTrace.set(tid, arr);
        }
        let firstStepCwTok = 0;
        let firstStepCount = 0;
        let intraRunCwTok = 0;
        const topColdRuns: Array<{ tid: string; cwTok: number; steps: number; costMicro: number }> = [];

        for (const [tid, runEvs] of byTrace) {
          const ordered = [...runEvs].sort((a, b) => a.event.timestampMs - b.event.timestampMs);
          const f0 = ordered[0];
          if (!f0) continue;
          const cw0 = f0.event.cacheWriteShortTokens + f0.event.cacheWriteLongTokens;
          firstStepCwTok += cw0;
          firstStepCount += 1;
          for (let i = 1; i < ordered.length; i++) {
            intraRunCwTok += ordered[i].event.cacheWriteShortTokens + ordered[i].event.cacheWriteLongTokens;
          }
          if (cw0 >= 10_000) {
            const runCwCost = ordered.reduce(
              (s, e) => s + e.priced.buckets.cacheWriteShort + e.priced.buckets.cacheWriteLong,
              0,
            );
            topColdRuns.push({ tid, cwTok: cw0, steps: ordered.length, costMicro: runCwCost });
          }
        }
        topColdRuns.sort((a, b) => b.costMicro - a.costMicro);
        const avgFirstCw = firstStepCount > 0 ? Math.round(firstStepCwTok / firstStepCount) : 0;
        const avgSteps = firstStepCount > 0 ? cashEvents.length / firstStepCount : 1;
        const totalCwTok = firstStepCwTok + intraRunCwTok;
        const firstStepPct = totalCwTok > 0 ? Math.round((firstStepCwTok / totalCwTok) * 100) : 0;
        const totalCacheRead = cashEvents.reduce((s, e) => s + e.event.cacheReadTokens, 0);
        const uniqueSessions = new Set(
          cashEvents.map((e) => e.event.sessionId ?? e.event.traceId ?? e.event.eventId),
        ).size;
        const runsPerSession = firstStepCount / Math.max(1, uniqueSessions);
        // L2-10 applies strictly to multi-step or multi-turn workflows (not one-shot 0%-read jobs already owned by L0-17)
        const isMultiTurnOrMultiStep = avgSteps > 1.15 || runsPerSession > 1.15 || totalCacheRead > 0;

        if (isMultiTurnOrMultiStep && (avgFirstCw >= 4_000 || cwShareOfSpend >= 0.45)) {
          findings.push({
            id: `l2-10-cold-history-cache-write-${g.featureKey}`,
            ruleId: "L2-10",
            rootKey: "cache_write_cost_dominance",
            uxLevel: "L2",
            economicEvidence: "A",
            category: "D1_CACHE",
            severity: cwTotalMicro >= 50_000_000 ? "high" : "medium",
            featureKey: g.featureKey,
            title: `Cache writes consume ${(cwShareOfSpend * 100).toFixed(1)}% of spend (${firstStepPct}% on step-0 cold history, avg ${(avgFirstCw / 1000).toFixed(1)}k tok/run across ${firstStepCount.toLocaleString("en-US")} runs)`,
            currentSpendMicroUsd: known(cwTotalMicro),
            addressableSpendMicroUsd: known(cwTotalMicro),
            estimatedSavings: {
              microUsdRange: unavailable("addressable_spend_only"),
              tokensRange: unavailable("addressable_spend_only"),
              confidence: "medium",
              requiresBenchVerification: true,
              formula: "addressable_cache_write_spend (must test cold window-cut vs compaction in trimto replay + bench)",
            },
            codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
            traceEvidenceRefs: [
              `${g.featureKey} (${firstStepCount.toLocaleString("en-US")} runs, ${(firstStepCwTok / 1_000_000).toFixed(1)}M step-0 cw-tok + ${(intraRunCwTok / 1_000_000).toFixed(1)}M intra-run cw-tok)`,
              ...topColdRuns
                .slice(0, 2)
                .map((r) => `${r.tid} (step-0 cw=${Math.round(r.cwTok / 1000)}k tok, ${r.steps} steps)`),
            ],
            totalMatches: firstStepCount,
            qualityRisks: [
              "Lossy history compaction/truncation can drop earlier constraints or user preferences",
              "Rolling summaries applied on warm turns bust prefix cache and often INCREASE total spend — always test via `trimto replay` first",
            ],
            remediation: {
              summary:
                "Test cold-boundary window cuts (zero-summary, preserving warm cache) or structured compaction via Dual-Gate `trimto replay` + `trimto bench`.",
              steps: [
                "First resolve any L0 cache bugs (L0-14 mid-run zeroing, L0-15 warm <5m miss, L0-16 TTL) before truncating history",
                "Run `trimto replay` ($0) comparing cold-only `window_cut` vs `cold_compaction` — reject any strategy that busts warm cache or adds net overhead",
                "Verify zero multi-turn recall regression on critical cases with `trimto bench` before rollout",
              ],
            },
            metrics: {
              cacheWriteSharePct: Number((cwShareOfSpend * 100).toFixed(1)),
              avgFirstStepCwTok: avgFirstCw,
              avgStepsPerRun: Number(avgSteps.toFixed(2)),
            },
          });
        }
      }
    }
  }

  return findings;
}

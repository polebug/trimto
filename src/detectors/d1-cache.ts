import { resolveModelPrice } from "../core/pricing.js";
import { type Finding, known, unavailable } from "../core/types.js";
import { type DetectorContext, medianNumber } from "./correlate.js";

export function detectCacheIssues(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const events = g.pricedEvents;
    const hasTraces = events.length > 0;
    const totalInput = events.reduce((s, pe) => s + pe.event.totalInputTokens, 0);
    const cacheRead = events.reduce((s, pe) => s + pe.event.cacheReadTokens, 0);
    const cacheHitRate = totalInput > 0 ? cacheRead / totalInput : 0;
    const medianInput = medianNumber(events.map((pe) => pe.event.totalInputTokens));
    const uncachedInputMicro = events.reduce((s, pe) => s + pe.priced.buckets.uncachedInput, 0);

    // ── D1.1 Volatile Prefix Injection ──
    const volatileHits = cs?.prompt?.volatilePrefixHits ?? [];
    const promptTokens = cs?.prompt?.estimatedTokens ?? 0;
    const staticTrigger = volatileHits.length > 0 && (promptTokens >= 500 || (hasTraces && medianInput >= 1200));
    const runtimeLowCache = hasTraces && events.length >= 15 && medianInput >= 1500 && cacheHitRate < 0.35;

    if (staticTrigger || (runtimeLowCache && cs?.prompt?.isDynamic)) {
      const rule = events[0]?.priced.rule ?? (cs?.modelId ? resolveModelPrice(ctx.catalog, cs.modelId) : null);
      const discountFactor =
        rule && rule.inputPerMTok > 0 ? Math.max(0.5, 1 - rule.cacheReadPerMTok / rule.inputPerMTok) : 0.85;
      const targetGain = Math.max(0.15, 0.75 - cacheHitRate);
      const rawSavBase = hasTraces ? Math.round(uncachedInputMicro * targetGain * discountFactor) : 0;
      const savLo = Math.round(rawSavBase * 0.5);
      const savHi = Math.round(rawSavBase * 0.85);
      const uncachedTok = events.reduce((s, pe) => s + pe.event.inputTokens, 0);

      findings.push({
        id: `d1-volatile-prefix-${g.featureKey}`,
        rootKey: "volatile_prefix_cache_killer",
        category: "D1_CACHE",
        severity: rawSavBase >= 15_000_000 || (hasTraces && cacheHitRate < 0.15 && events.length >= 20) ? "high" : "medium",
        featureKey: g.featureKey,
        title: hasTraces
          ? `Cache hit rate is only ${(cacheHitRate * 100).toFixed(1)}% across ${events.length} calls (median ${Math.round(medianInput / 100) / 10}k input) with volatile prefix tokens`
          : `Dynamic/volatile variable (${volatileHits[0]?.pattern ?? "runtime param"}) interpolated in system prompt prefix (~${promptTokens.toLocaleString("en-US")} est. tokens)`,
        currentSpendMicroUsd: hasTraces && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: hasTraces && savHi > 0 ? known([savLo, savHi]) : unavailable("static_only"),
          tokensRange: hasTraces ? known([Math.round(uncachedTok * 0.35), Math.round(uncachedTok * 0.65)]) : unavailable("static_only"),
          confidence: hasTraces && staticTrigger ? "high" : "medium",
          requiresBenchVerification: false,
          formula: "uncachedInputCost × (0.75 − cacheHitRate) × (1 − r_cr/r_in) × [0.5, 0.85]",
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
          ...volatileHits.slice(0, 2).map((h) => `${cs?.prompt?.sourceFile ?? cs?.file ?? g.featureKey}:${(cs?.prompt?.sourceLine ?? cs?.line ?? 1) + h.lineOffset} (${h.pattern} at ${Math.round(h.positionRatio * 100)}% of prefix)`),
          ...(hasTraces
            ? [`${g.featureKey} (${events.length} calls, cache hit ${(cacheHitRate * 100).toFixed(1)}%, median ${Math.round(medianInput).toLocaleString("en-US")} in-tok)`]
            : []),
        ].slice(0, 3),
        remediation: {
          summary: "Move volatile timestamps, IDs, and per-tenant values to the end of the prompt or the user message so the static prefix caches byte-for-byte.",
          steps: [
            "Keep all static instructions, formatting rules, and schemas verbatim at the top of `system` / `instructions`",
            "Append per-request metadata (date, tenant/user/store IDs, dynamic state) at the bottom or inside the `user` turn",
            "Re-check `cache_read_input_tokens` ratio after deploy (target ≥75% on repeated calls)",
          ],
        },
        metrics: {
          cacheHitRatePct: Number((cacheHitRate * 100).toFixed(1)),
          calls: events.length,
        },
      });
    }

    // ── D1.2 Missing Explicit Cache Breakpoints (Anthropic) ──
    const modelStr = (cs?.modelId ?? events[0]?.event.modelId ?? "").toLowerCase();
    const isAnthropic = modelStr.includes("claude") || cs?.sdk === "anthropic";
    const missingAnthropicCache =
      isAnthropic &&
      cs &&
      !cs.hasCacheControl &&
      (promptTokens >= 1500 || cs.boundToolCount >= 5 || (hasTraces && events.length >= 15 && cacheRead === 0 && medianInput >= 1500));

    if (missingAnthropicCache) {
      const rawSavBase = hasTraces ? Math.round(uncachedInputMicro * 0.72 * 0.9) : 0;
      const savLo = Math.round(rawSavBase * 0.5);
      const savHi = Math.round(rawSavBase * 0.85);
      findings.push({
        id: `d1-missing-cache-control-${g.featureKey}`,
        rootKey: "missing_anthropic_cache_control",
        category: "D1_CACHE",
        severity: rawSavBase >= 15_000_000 || (hasTraces && cacheRead === 0 && events.length >= 20) ? "high" : "medium",
        featureKey: g.featureKey,
        title: hasTraces
          ? `Anthropic callsite has 0% cache reads across ${events.length} calls (missing \`cacheControl\`)`
          : `Anthropic callsite (~${promptTokens.toLocaleString("en-US")} prompt tok, ${cs.boundToolCount} tool(s)) omits explicit \`cacheControl\``,
        currentSpendMicroUsd: hasTraces && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: hasTraces && savHi > 0 ? known([savLo, savHi]) : unavailable("static_only"),
          tokensRange: unavailable("cache_discount_price_reduction"),
          confidence: hasTraces ? "high" : "medium",
          requiresBenchVerification: false,
          formula: "uncachedInputCost × 0.72 × 0.90 × [0.5, 0.85]",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [
          `${cs.file}:${cs.line} (${cs.operation}, model=${cs.modelId ?? "claude"}, cacheControl=missing)`,
          ...(hasTraces ? [`${g.featureKey} (${events.length} calls, cache_read=0, median ${Math.round(medianInput).toLocaleString("en-US")} in-tok)`] : []),
        ],
        remediation: {
          summary: "Add explicit `cacheControl: { type: 'ephemeral' }` breakpoints on the static system prompt and final tool definition.",
          steps: [
            "Mark the static system block and tool list with Anthropic `cacheControl: { type: 'ephemeral' }`",
            "Ensure static prefix exceeds Anthropic minimum threshold (1,024–4,096 tokens depending on model)",
          ],
          codeHint: `providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } }`,
        },
      });
    }

    // ── D1.3 1h Cache Write TTL Overpay on Single-Turn / Low-Reuse Calls (Runtime) ──
    if (hasTraces) {
      const cw1hEvents = events.filter((pe) => pe.event.cacheWriteLongTokens > 0);
      if (cw1hEvents.length >= 5) {
        const byTrace = new Map<string, typeof cw1hEvents>();
        for (const pe of events) {
          const tid = pe.event.traceId ?? pe.event.sessionId ?? pe.event.eventId;
          const arr = byTrace.get(tid) ?? [];
          arr.push(pe);
          byTrace.set(tid, arr);
        }
        let wastedCw1hMicro = 0;
        let wastedCount = 0;
        const sampleRefs: string[] = [];
        for (const [tid, runEvs] of byTrace) {
          const runCw1hTok = runEvs.reduce((s, e) => s + e.event.cacheWriteLongTokens, 0);
          if (runCw1hTok <= 0) continue;
          const runCrTok = runEvs.reduce((s, e) => s + e.event.cacheReadTokens, 0);
          const spanMs =
            runEvs.reduce((m, e) => Math.max(m, e.event.timestampMs), 0) -
            runEvs.reduce((m, e) => Math.min(m, e.event.timestampMs), Number.POSITIVE_INFINITY);
          // 1h TTL costs 2.0x vs 5m TTL 1.25x -> 37.5% extra write premium wasted when single-turn or <4m with low reuse
          if (runEvs.length <= 2 || (spanMs < 240_000 && runCrTok < runCw1hTok * 1.5)) {
            const cw1hCost = runEvs.reduce((s, e) => s + e.priced.buckets.cacheWriteLong, 0);
            wastedCw1hMicro += cw1hCost;
            wastedCount += 1;
            if (sampleRefs.length < 5) {
              sampleRefs.push(`${tid} (${runEvs.length} step(s), cw1h=${Math.round(runCw1hTok / 1000)}k, reuse=${(runCrTok / Math.max(runCw1hTok, 1)).toFixed(1)}×)`);
            }
          }
        }
        if (wastedCw1hMicro >= 500_000) {
          // Switching 1h (2.0x) -> 5m (1.25x) saves 37.5% of the write cost
          const premium = Math.round(wastedCw1hMicro * 0.375);
          findings.push({
            id: `d1-ttl-1h-mismatch-${g.featureKey}`,
            rootKey: "cache_ttl_1h_overpay",
            category: "D1_CACHE",
            severity: premium >= 10_000_000 ? "high" : "medium",
            featureKey: g.featureKey,
            title: `${wastedCount} short-lived run(s) paid 1h cache-write TTL (2.0×) instead of 5m TTL (1.25×)`,
            currentSpendMicroUsd: known(wastedCw1hMicro),
            estimatedSavings: {
              microUsdRange: known([Math.round(premium * 0.65), Math.round(premium * 0.95)]),
              tokensRange: known([0, 0]),
              confidence: "high",
              requiresBenchVerification: false,
              formula: "shortRunCw1hCost × (2.0 − 1.25)/2.0 × [0.65, 0.95]",
            },
            codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
            traceEvidenceRefs: sampleRefs,
            totalMatches: wastedCount,
            remediation: {
              summary: "Switch short-lived or single-turn workflows from `1h` ephemeral cache TTL to standard `5m` TTL.",
              steps: [
                "Use default 5m `ephemeral` TTL for runs completing within 5 minutes",
                "Reserve 1h TTL strictly for multi-turn interactive sessions with long human think pauses",
              ],
            },
          });
        }
      }
    }

    // ── D1.5 Cache-Write Cost Dominance / Cold History Churn (Runtime) ──
    // On Anthropic Claude, 5m cache-write bills at 1.25x (12.5x cache-read!). Even with ~85-90%
    // token cache-hit rate, cold per-run history rewrites (TTL expiry or window shifts) can eat >50% of the bill.
    if (hasTraces && events.length >= 20) {
      const cwShortMicro = events.reduce((s, pe) => s + pe.priced.buckets.cacheWriteShort, 0);
      const cwLongMicro = events.reduce((s, pe) => s + pe.priced.buckets.cacheWriteLong, 0);
      const cwTotalMicro = cwShortMicro + cwLongMicro;
      const featureCostMicro = events.reduce(
        (s, pe) => s + (pe.priced.costMicroUsd.kind === "known" ? pe.priced.costMicroUsd.value : 0),
        0,
      );
      const cwShareOfSpend = featureCostMicro > 0 ? cwTotalMicro / featureCostMicro : 0;

      if (cwTotalMicro >= 20_000_000 && cwShareOfSpend >= 0.35) {
        const byTrace = new Map<string, typeof events>();
        for (const pe of events) {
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
        const avgSteps = firstStepCount > 0 ? events.length / firstStepCount : 1;
        const totalCwTok = firstStepCwTok + intraRunCwTok;
        const firstStepPct = totalCwTok > 0 ? Math.round((firstStepCwTok / totalCwTok) * 100) : 0;

        if (avgFirstCw >= 4_000 || cwShareOfSpend >= 0.45) {
          const savLo = Math.round(cwTotalMicro * 0.25);
          const savHi = Math.round(cwTotalMicro * 0.5);
          findings.push({
            id: `d1-cache-write-dominance-${g.featureKey}`,
            rootKey: "cache_write_cost_dominance",
            category: "D1_CACHE",
            severity: cwTotalMicro >= 50_000_000 ? "high" : "medium",
            featureKey: g.featureKey,
            title: `Cache writes consume ${(cwShareOfSpend * 100).toFixed(1)}% of spend (${firstStepPct}% on step-0 cold history, avg ${(avgFirstCw / 1000).toFixed(1)}k tok/run across ${firstStepCount.toLocaleString("en-US")} runs, avg ${avgSteps.toFixed(1)} steps/run)`,
            currentSpendMicroUsd: known(cwTotalMicro),
            estimatedSavings: {
              microUsdRange: known([savLo, savHi]),
              tokensRange: known([Math.round(totalCwTok * 0.25), Math.round(totalCwTok * 0.5)]),
              confidence: "medium",
              requiresBenchVerification: false,
              formula: "cacheWriteCost × [0.25, 0.50] (history compaction, stable window boundaries, avoiding cold rewrites on short runs)",
            },
            codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
            traceEvidenceRefs: [
              `${g.featureKey} (${firstStepCount.toLocaleString("en-US")} runs, ${(firstStepCwTok / 1_000_000).toFixed(1)}M step-0 cw-tok + ${(intraRunCwTok / 1_000_000).toFixed(1)}M intra-run cw-tok)`,
              ...topColdRuns
                .slice(0, 2)
                .map((r) => `${r.tid} (step-0 cw=${Math.round(r.cwTok / 1000)}k tok, ${r.steps} steps)`),
            ],
            totalMatches: firstStepCount,
            remediation: {
              summary:
                "Shrink per-run cold history writes by compacting older turns into a stable summary, avoiding per-turn front-slicing of message windows, and checking whether short 1–2 step runs even benefit from caching dynamic history.",
              steps: [
                "Compact old conversation history into a concise rolling summary instead of replaying 15k–40k cold history tokens after 5m TTL expiry",
                "Avoid sliding-window front-slicing (`rowsInView` / `slice(-N)`) on every turn—truncate only at coarse boundaries so in-window turns stay cached",
                "Check inter-run session gaps: if users reply within 5–60 min, selectively benchmark 1h TTL on the conversation breakpoint; if gaps exceed 1h, skip caching volatile history on 1-step runs",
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

    // ── D1.4 Sliding-Window History Truncation (Static) ──
    if (cs?.hasSlidingHistorySlice) {
      findings.push({
        id: `d1-sliding-window-${g.featureKey}`,
        rootKey: "sliding_window_prefix_bust",
        category: "D1_CACHE",
        severity: "medium",
        featureKey: g.featureKey,
        title: `Front-slicing conversation history (\`messages.slice(-N)\`) mutates the prompt prefix every turn`,
        currentSpendMicroUsd: hasTraces && uncachedInputMicro > 0 ? known(uncachedInputMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange:
            hasTraces && uncachedInputMicro > 0
              ? known([Math.round(uncachedInputMicro * 0.25), Math.round(uncachedInputMicro * 0.55)])
              : unavailable("static_only"),
          tokensRange: unavailable("cache_prefix_stability"),
          confidence: "medium",
          requiresBenchVerification: false,
          formula: "uncachedInputCost × [0.25, 0.55]",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [`${cs.file}:${cs.line} (history front-slice inside ${cs.enclosingFunction ?? "handler"})`],
        remediation: {
          summary: "Avoid dropping oldest messages every turn; keep a stable cached prefix and compact only at coarse milestone boundaries.",
          steps: [
            "Pin static system instructions + tools ahead of a cache breakpoint",
            "Replace per-turn sliding `slice(-N)` with periodic summary compaction every 10–20 turns",
          ],
        },
      });
    }
  }

  return findings;
}

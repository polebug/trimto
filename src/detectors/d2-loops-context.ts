import { type Finding, known, unavailable } from "../core/types.js";
import type { DetectorContext } from "./correlate.js";

export function detectLoopAndContextWaste(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const events = g.pricedEvents;
    const hasTraces = events.length > 0;

    // ── D2.1 Unbounded / High-Cap Multi-Step Agent Loops & Runaway Traces ──
    const highCapStatic =
      cs &&
      cs.boundToolCount > 0 &&
      (!cs.hasStepCap || (cs.maxSteps !== undefined && cs.maxSteps >= 25));

    let runawayRunCount = 0;
    let runawayCostMicro = 0;
    let runawayTokens = 0;
    const runawayRefs: string[] = [];

    if (hasTraces) {
      const byTrace = new Map<string, typeof events>();
      for (const pe of events) {
        const tid = pe.event.traceId ?? pe.event.sessionId ?? pe.event.eventId;
        const arr = byTrace.get(tid) ?? [];
        arr.push(pe);
        byTrace.set(tid, arr);
      }

      const runsSorted = Array.from(byTrace.entries())
        .map(([tid, runEvs]) => {
          const ordered = [...runEvs].sort((a, b) => a.event.timestampMs - b.event.timestampMs);
          const firstIn = ordered[0]?.event.totalInputTokens ?? 0;
          const peakIn = ordered.reduce((m, e) => Math.max(m, e.event.totalInputTokens), 0);
          const cost = ordered.reduce(
            (s, e) => s + (e.priced.costMicroUsd.kind === "known" ? e.priced.costMicroUsd.value : 0),
            0,
          );
          const toks = ordered.reduce((s, e) => s + e.event.totalInputTokens + e.event.outputTokens, 0);
          const growth = firstIn > 0 ? peakIn / firstIn : 1;
          return { tid, steps: ordered.length, firstIn, peakIn, cost, toks, growth };
        })
        .sort((a, b) => b.cost - a.cost);

      for (const r of runsSorted) {
        if (r.steps >= 12 || (r.steps >= 6 && r.growth >= 4.0 && r.peakIn >= 60_000)) {
          runawayRunCount += 1;
          runawayCostMicro += r.cost;
          runawayTokens += r.toks;
          if (runawayRefs.length < 5) {
            runawayRefs.push(
              `${r.tid} (${r.steps} steps, input ${Math.round(r.firstIn / 1000)}k→${Math.round(r.peakIn / 1000)}k, ${r.growth.toFixed(1)}× growth)`,
            );
          }
        }
      }
    }

    if (runawayRunCount > 0 || highCapStatic) {
      const savLo = Math.round(runawayCostMicro * 0.4);
      const savHi = Math.round(runawayCostMicro * 0.7);
      findings.push({
        id: `d2-runaway-agent-loop-${g.featureKey}`,
        rootKey: "unbounded_agent_loop",
        category: "D2_LOOPS_CONTEXT",
        severity:
          runawayCostMicro >= 15_000_000 || (!cs?.hasStepCap && (cs?.boundToolCount ?? 0) > 0)
            ? "high"
            : "medium",
        featureKey: g.featureKey,
        title:
          runawayRunCount > 0
            ? `${runawayRunCount} multi-step run(s) grew ≥4× or exceeded 12 steps (compounding context replay)`
            : cs?.hasStepCap
              ? `High agent step cap (${cs.maxSteps} steps) without per-run token/USD budget stop`
              : `Multi-step tool callsite omits an explicit step limit (\`maxSteps\` / \`stopWhen\`)`,
        currentSpendMicroUsd: runawayCostMicro > 0 ? known(runawayCostMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: runawayCostMicro > 0 ? known([savLo, savHi]) : unavailable("static_only"),
          tokensRange: runawayTokens > 0 ? known([Math.round(runawayTokens * 0.4), Math.round(runawayTokens * 0.7)]) : unavailable("static_only"),
          confidence: runawayRunCount > 0 ? "high" : "medium",
          requiresBenchVerification: false,
          formula: "runawayMultiStepRunCost × [0.40, 0.70]",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs:
          runawayRefs.length > 0
            ? runawayRefs
            : cs
              ? [`${cs.file}:${cs.line} (${cs.operation}, maxSteps=${cs.maxSteps ?? "uncapped"}, tools=${cs.boundToolCount})`]
              : [],
        totalMatches: runawayRunCount > 0 ? runawayRunCount : undefined,
        remediation: {
          summary: "Enforce tight step and token-budget ceilings on agent loops, and summarize/isolate long exploratory sub-workflows.",
          steps: [
            "Lower `maxSteps` / `stopWhen` to realistic p95 task bounds (e.g. 10–20) plus a cumulative token/USD circuit breaker",
            "Abort or escalate early when the agent calls the same tool repeatedly without state progress",
            "Offload broad search loops into isolated read-only subagents that return compact summaries",
          ],
        },
      });
    }

    // ── D2.2 Oversized Tool Output Amplified Across Downstream Steps ──
    let bigToolCostMicro = 0;
    let bigToolTok = 0;
    let bigToolEventsCount = 0;
    let bigToolRunsCount = 0;
    let spikeMode: "tool_bytes" | "token_delta" | null = null;
    const toolEvRefs: string[] = [];

    if (hasTraces && g.toolEvents.length > 0) {
      const stepsByTrace = new Map<string, typeof events>();
      for (const pe of events) {
        const tid = pe.event.traceId ?? pe.event.sessionId ?? pe.event.eventId;
        const arr = stepsByTrace.get(tid) ?? [];
        arr.push(pe);
        stepsByTrace.set(tid, arr);
      }

      for (const te of g.toolEvents) {
        if (!te.outputBytes || te.outputBytes < 12_288 || !te.traceId) continue;
        const runEvs = stepsByTrace.get(te.traceId);
        if (!runEvs) continue;
        const downstream = runEvs.filter((e) => e.event.timestampMs > te.timestampMs);
        if (downstream.length < 2) continue;
        const excessBytes = Math.max(0, te.outputBytes - 4096);
        const excessTokPerTurn = Math.round(excessBytes / 4);
        const totalExcessTok = excessTokPerTurn * downstream.length;
        const rule = downstream[0]?.priced.rule;
        const rate = rule ? rule.cacheReadPerMTok : 0.5;
        const estMicro = Math.round((totalExcessTok * rate) / 1); // tokens * usdPerMTok = microUsd
        bigToolCostMicro += estMicro;
        bigToolTok += totalExcessTok;
        bigToolEventsCount += 1;
        spikeMode = "tool_bytes";
        if (toolEvRefs.length < 5) {
          toolEvRefs.push(
            `${te.traceId} ${te.toolName} (${Math.round(te.outputBytes / 1024)}KB × ${downstream.length} downstream steps)`,
          );
        }
      }
    }

    // Fallback/universal trace signal: consecutive step input-token delta inside a multi-step run
    // deltaTokens = step[i].totalInput - step[i-1].totalInput - step[i-1].outputTokens
    // Deterministically captures oversized tool outputs even when tool_call logs omit output_bytes!
    if (hasTraces && bigToolEventsCount === 0) {
      const byTrace = new Map<string, typeof events>();
      for (const pe of events) {
        const tid = pe.event.traceId;
        if (!tid) continue;
        const arr = byTrace.get(tid) ?? [];
        arr.push(pe);
        byTrace.set(tid, arr);
      }
      const affectedRuns = new Set<string>();
      const topSpikes: Array<{ tid: string; deltaTok: number; remSteps: number; costMicro: number }> = [];

      for (const [tid, runEvs] of byTrace) {
        if (runEvs.length < 2) continue;
        const ordered = [...runEvs].sort((a, b) => a.event.timestampMs - b.event.timestampMs);
        const runActualCostMicro = ordered.reduce(
          (s, e) => s + (e.priced.costMicroUsd.kind === "known" ? e.priced.costMicroUsd.value : 0),
          0,
        );
        let runSpikeMicro = 0;

        for (let i = 1; i < ordered.length; i++) {
          const prev = ordered[i - 1];
          const cur = ordered[i];
          const deltaTok = cur.event.totalInputTokens - prev.event.totalInputTokens - prev.event.outputTokens;
          if (deltaTok < 4_000) continue; // ~16 KB tool result threshold
          const excessTok = deltaTok - 1_000; // Excess above ~4 KB (1,000 tok) target cap
          const remReads = ordered.length - i - 1;

          // Derive empirical per-token microUSD rates directly from reconciled priced buckets
          // (automatically reflects authoritative reportedCostUsd / gateway discounts).
          const curWriteDenom = cur.event.cacheWriteShortTokens + cur.event.cacheWriteLongTokens;
          const curWriteCost = cur.priced.buckets.cacheWriteShort + cur.priced.buckets.cacheWriteLong;
          const curUncachedCost = cur.priced.buckets.uncachedInput;
          const writeMicroPerTok =
            curWriteDenom > 0 && curWriteCost > 0
              ? curWriteCost / curWriteDenom
              : cur.event.inputTokens > 0 && curUncachedCost > 0
                ? curUncachedCost / cur.event.inputTokens
                : cur.priced.rule
                  ? (cur.priced.rule.cacheWriteShortPerMTok ?? cur.priced.rule.inputPerMTok)
                  : 0;

          let readMicroPerTok = 0;
          if (remReads > 0) {
            const nextStep = ordered[i + 1];
            if (nextStep && nextStep.event.cacheReadTokens > 0 && nextStep.priced.buckets.cacheRead > 0) {
              readMicroPerTok = nextStep.priced.buckets.cacheRead / nextStep.event.cacheReadTokens;
            } else if (cur.event.cacheReadTokens > 0 && cur.priced.buckets.cacheRead > 0) {
              readMicroPerTok = cur.priced.buckets.cacheRead / cur.event.cacheReadTokens;
            } else if (writeMicroPerTok > 0) {
              readMicroPerTok = writeMicroPerTok * 0.1;
            }
          }

          const rawStepSpikeMicro = Math.round(excessTok * writeMicroPerTok + excessTok * remReads * readMicroPerTok);
          const remainingRunCap =
            runActualCostMicro > 0 ? Math.max(0, Math.round(runActualCostMicro * 0.9) - runSpikeMicro) : rawStepSpikeMicro;
          const spikeMicro = Math.min(rawStepSpikeMicro, remainingRunCap);

          runSpikeMicro += spikeMicro;
          bigToolCostMicro += spikeMicro;
          bigToolTok += excessTok * (1 + remReads);
          bigToolEventsCount += 1;
          affectedRuns.add(tid);
          if (topSpikes.length < 5 || spikeMicro > topSpikes[topSpikes.length - 1].costMicro) {
            topSpikes.push({ tid, deltaTok, remSteps: remReads + 1, costMicro: spikeMicro });
            topSpikes.sort((a, b) => b.costMicro - a.costMicro);
            if (topSpikes.length > 5) topSpikes.length = 5;
          }
        }
      }

      if (bigToolEventsCount >= 3 && bigToolCostMicro >= 1_000_000) {
        spikeMode = "token_delta";
        bigToolRunsCount = affectedRuns.size;
        for (const s of topSpikes.slice(0, 3)) {
          toolEvRefs.push(
            `${s.tid} (+${Math.round(s.deltaTok / 1000)}k tok tool jump × ${s.remSteps} step(s))`,
          );
        }
      } else {
        // Below noise threshold
        bigToolCostMicro = 0;
        bigToolTok = 0;
        bigToolEventsCount = 0;
      }
    }

    if (bigToolEventsCount > 0 || cs?.hasUnboundedToolPayload) {
      const title =
        spikeMode === "token_delta"
          ? `${bigToolEventsCount.toLocaleString("en-US")} mid-run tool output spike(s) (≥4k tok/step across ${bigToolRunsCount.toLocaleString("en-US")} runs) written & re-read downstream`
          : bigToolEventsCount > 0
            ? `${bigToolEventsCount} oversized tool payload(s) (≥12 KB) re-read across downstream agent steps`
            : `Raw \`JSON.stringify(...)\` payload passed into prompt without size cap or field projection`;

      findings.push({
        id: `d2-oversized-tool-output-${g.featureKey}`,
        rootKey: "oversized_tool_output",
        category: "D2_LOOPS_CONTEXT",
        severity: bigToolCostMicro >= 10_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title,
        currentSpendMicroUsd: bigToolCostMicro > 0 ? known(bigToolCostMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange:
            bigToolCostMicro > 0
              ? known([Math.round(bigToolCostMicro * 0.55), Math.round(bigToolCostMicro * 0.85)])
              : unavailable("static_only"),
          tokensRange:
            bigToolTok > 0
              ? known([Math.round(bigToolTok * 0.55), Math.round(bigToolTok * 0.85)])
              : unavailable("static_only"),
          confidence: bigToolEventsCount > 0 ? "high" : "medium",
          requiresBenchVerification: false,
          formula:
            spikeMode === "token_delta"
              ? "excessToolTokens(>1k) × (r_write + downstreamSteps × r_cacheRead) × [0.55, 0.85]"
              : "excessOutputTokens(>4KB) × downstreamSteps × r_cacheRead × [0.55, 0.85]",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs:
          toolEvRefs.length > 0
            ? toolEvRefs
            : cs
              ? [`${cs.file}:${cs.line} (unbounded JSON.stringify in ${cs.operation})`]
              : [],
        totalMatches: bigToolEventsCount > 0 ? bigToolEventsCount : undefined,
        remediation: {
          summary: "Project only required fields, cap tool return payloads (~4 KB), or write large blobs to a sandbox file and pass a concise summary.",
          steps: [
            "Filter/project tool results (`toModelOutput`) to essential columns before appending to message history",
            "Truncate raw logs/HTML/JSON above ~4 KB with explicit total-count & pagination metadata",
            "For multi-tool data pipelines, execute data joins inside Code Mode / sandbox scripts so raw rows never enter LLM context",
          ],
        },
      });
    }
  }

  // Also emit repo-level unbounded tool handlers discovered by AST
  if (ctx.scan.toolHandlersWithUnboundedOutput.length > 0) {
    const handlers = ctx.scan.toolHandlersWithUnboundedOutput;
    findings.push({
      id: "d2-unbounded-tool-handlers-repo",
      rootKey: "oversized_tool_output",
      category: "D2_LOOPS_CONTEXT",
      severity: "medium",
      featureKey: "tool-handlers",
      title: `${handlers.length} tool handler(s) return raw unbounded HTTP/file/SQL payloads without truncation`,
      currentSpendMicroUsd: unavailable("static_only"),
      estimatedSavings: {
        microUsdRange: unavailable("static_only"),
        tokensRange: unavailable("static_only"),
        confidence: "medium",
        requiresBenchVerification: false,
        formula: "static_tool_handler_audit",
      },
      codeRefs: handlers.slice(0, 5).map((h) => ({ file: h.file, line: h.line, symbol: h.toolName })),
      traceEvidenceRefs: handlers.slice(0, 5).map((h) => `${h.file}:${h.line} (${h.toolName}: ${h.reason})`),
      totalMatches: handlers.length,
      remediation: {
        summary: "Add explicit byte/row caps and field projection to tool `execute` handlers.",
        steps: [
          "Replace `SELECT *` with explicit columns and `.limit(N)`",
          "Truncate raw `.text()` / file reads with head/tail bounds before returning to the model",
        ],
      },
    });
  }

  return findings;
}

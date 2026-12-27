import type { PricedLlmEvent } from "../core/ledger.js";
import { type CostClaim, type Finding, known, unavailable } from "../core/types.js";
import { type DetectorContext, cashCostOf, isCashEvent } from "./correlate.js";

export function detectLoopAndContextWaste(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const cashEvents = g.pricedEvents.filter(isCashEvent);
    const hasTraces = cashEvents.length > 0;

    // ── L0-24: Pretty JSON (`JSON.stringify(x, null, 2)`) Directly in Prompt (Static L0) ──
    if (cs?.usesPrettyJsonInPrompt) {
      findings.push({
        id: `l0-24-pretty-json-${g.featureKey}`,
        ruleId: "L0-24",
        rootKey: "pretty_json_prompt_bloat",
        uxLevel: "L0",
        economicEvidence: "A",
        category: "D2_LOOPS_CONTEXT",
        severity: "low",
        featureKey: g.featureKey,
        title: `Pretty-printed \`JSON.stringify(..., null, 2)\` passed into model input adds lossless whitespace tokens`,
        currentSpendMicroUsd: unavailable("static_only"),
        addressableSpendMicroUsd: unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable("static_only"),
          tokensRange: unavailable("static_only"),
          confidence: "high",
          requiresBenchVerification: false,
          formula: "exact_retokenize_diff(pretty_json − compact_json)",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [`${cs.file}:${cs.line} (pretty-printed JSON.stringify in ${cs.operation})`],
        remediation: {
          summary: "Switch `JSON.stringify(val, null, 2)` to compact `JSON.stringify(val)` (or verified TOON/TSV for uniform tables) in `toModelOutput`.",
          steps: [
            "Remove indentation argument from `JSON.stringify(...)` sent to LLM context (preserves 100% identical parsed JSON)",
            "For homogeneous arrays of objects, consider lossless TOON or typed TSV in `toModelOutput` after verifying `Decode(Encode(X)) === X`",
          ],
        },
      });
    }

    // ── L0-33: Inner Tool Error Storm (Tool returns `tool-error` / `isError` while LLM loop retries!) ──
    if (hasTraces) {
      const toolErrs = g.toolEvents.filter((te) => te.status === "error");
      const llmToolErrEvents = cashEvents.filter((pe) => (pe.event.toolErrorCount ?? 0) > 0);
      const totalToolCalls = g.toolEvents.length;

      // Group tool errors by (traceId, toolName, argsHash) to identify repeated futile retries
      let repeatedToolErrCount = 0;
      let wastedStepSpendMicro = 0;
      let wastedStepTokens = 0;
      const errClaims: CostClaim[] = [];
      const errEvidence: string[] = [];

      if (toolErrs.length >= 3) {
        const eventsByTrace = new Map<string, PricedLlmEvent[]>();
        for (const pe of cashEvents) {
          if (!pe.event.traceId) continue;
          const arr = eventsByTrace.get(pe.event.traceId) ?? [];
          arr.push(pe);
          eventsByTrace.set(pe.event.traceId, arr);
        }

        const errCountByTool = new Map<string, { errs: number; total: number }>();
        for (const te of g.toolEvents) {
          const cur = errCountByTool.get(te.toolName) ?? { errs: 0, total: 0 };
          cur.total += 1;
          if (te.status === "error") cur.errs += 1;
          errCountByTool.set(te.toolName, cur);
        }

        // Track repeated errors per (traceId, toolName, argsHash?) after the 1st error (preserve 1st error for learning!)
        const seenErrKey = new Map<string, number>();
        const claimedLlmEventIds = new Set<string>();

        const orderedToolErrs = [...toolErrs].sort((a, b) => a.timestampMs - b.timestampMs);
        for (const te of orderedToolErrs) {
          if (!te.traceId) continue;
          const key = `${te.traceId}::${te.toolName}::${te.argsHash ?? "*"}`;
          const prevCount = seenErrKey.get(key) ?? 0;
          seenErrKey.set(key, prevCount + 1);
          if (prevCount >= 1) {
            repeatedToolErrCount += 1;
            // Attribute the immediately following LLM step that only ran because of the repeated tool error
            const runEvs = eventsByTrace.get(te.traceId);
            const nextLlm = runEvs?.find(
              (pe) => pe.event.timestampMs > te.timestampMs && !claimedLlmEventIds.has(pe.event.eventId),
            );
            if (nextLlm) {
              const stepCost = cashCostOf(nextLlm);
              claimedLlmEventIds.add(nextLlm.event.eventId);
              wastedStepSpendMicro += stepCost;
              wastedStepTokens += nextLlm.event.totalInputTokens + nextLlm.event.outputTokens;
              if (stepCost > 0) {
                errClaims.push({
                  eventId: nextLlm.event.eventId,
                  bucket: "total",
                  amountMicroUsd: stepCost,
                });
              }
            }
          }
        }

        const highErrTools = Array.from(errCountByTool.entries())
          .filter(([, s]) => s.errs >= 5 && s.errs / Math.max(1, s.total) >= 0.15)
          .sort((a, b) => b[1].errs - a[1].errs);

        for (const [tName, st] of highErrTools.slice(0, 3)) {
          errEvidence.push(
            `${tName} (${st.errs}/${st.total} errors, ${((st.errs / st.total) * 100).toFixed(1)}% failure rate)`,
          );
        }

        if (repeatedToolErrCount >= 3 || highErrTools.length > 0) {
          const isExactRepeated = repeatedToolErrCount >= 3 && wastedStepSpendMicro > 0;
          const affectedTraceIds = new Set(toolErrs.map((t) => t.traceId).filter(Boolean));
          const errorBearingSpend = cashEvents
            .filter((pe) => pe.event.traceId && affectedTraceIds.has(pe.event.traceId))
            .reduce((s, pe) => s + cashCostOf(pe), 0);
          const reportedSpend = isExactRepeated ? wastedStepSpendMicro : errorBearingSpend;

          findings.push({
            id: `l0-33-inner-tool-error-storm-${g.featureKey}`,
            ruleId: "L0-33",
            rootKey: "inner_tool_error_storm",
            uxLevel: "L0",
            economicEvidence: isExactRepeated ? "E" : "A",
            category: "D2_LOOPS_CONTEXT",
            severity: reportedSpend >= 5_000_000 || toolErrs.length >= 25 ? "high" : "medium",
            featureKey: g.featureKey,
            title:
              highErrTools.length > 0
                ? `Inner tool error storm: ${toolErrs.length.toLocaleString("en-US")}/${totalToolCalls.toLocaleString("en-US")} tool calls failed (${highErrTools[0][0]} at ${((highErrTools[0][1].errs / highErrTools[0][1].total) * 100).toFixed(1)}% error rate)`
                : `${repeatedToolErrCount} repeated inner tool error(s) kept re-entering the LLM loop`,
            currentSpendMicroUsd: reportedSpend > 0 ? known(reportedSpend) : unavailable("unpriced"),
            addressableSpendMicroUsd: reportedSpend > 0 ? known(reportedSpend) : unavailable("unpriced"),
            estimatedSavings: {
              microUsdRange:
                isExactRepeated
                  ? known([wastedStepSpendMicro, wastedStepSpendMicro])
                  : unavailable("addressable_spend_only"),
              tokensRange:
                isExactRepeated && wastedStepTokens > 0
                  ? known([wastedStepTokens, wastedStepTokens])
                  : unavailable("addressable_spend_only"),
              confidence: isExactRepeated ? "high" : "medium",
              requiresBenchVerification: false,
              formula: isExactRepeated
                ? "sum(post-repeat-tool-error LLM step spend) preserving first error for model recovery"
                : "addressable_spend_of_tool_error_runs",
            },
            codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
            traceEvidenceRefs:
              errEvidence.length > 0
                ? errEvidence
                : toolErrs.slice(0, 3).map((te) => `${te.traceId ?? "run"} ${te.toolName} (status=error${te.errorCode ? `, ${te.errorCode}` : ""})`),
            totalMatches: toolErrs.length,
            costClaims: errClaims.length > 0 ? errClaims : undefined,
            falsePositiveGuards: [
              "Always preserves the first tool error so the model retains diagnostic feedback",
              "Counts only deterministic post-repeat LLM steps after repeated errors on the same tool",
            ],
            remediation: {
              summary:
                "Fix failing tool implementations / parameter schemas and short-circuit repeated identical tool errors instead of letting the LLM loop burn steps retrying.",
              steps: [
                "Inspect the top failing tool's input validation, auth/rate-limit errors, and upstream error codes",
                "Return actionable, structured error messages on the 1st failure (so the model fixes arguments or switches strategy)",
                "Circuit-break identical `(toolName, argsHash)` failures after 2 attempts within the same run",
              ],
            },
          });
        }
      } else if (llmToolErrEvents.length >= 5) {
        const errRunSpend = llmToolErrEvents.reduce((s, pe) => s + cashCostOf(pe), 0);
        findings.push({
          id: `l0-33-inner-tool-error-storm-${g.featureKey}`,
          ruleId: "L0-33",
          rootKey: "inner_tool_error_storm",
          uxLevel: "L0",
          economicEvidence: "A",
          category: "D2_LOOPS_CONTEXT",
          severity: errRunSpend >= 5_000_000 ? "high" : "medium",
          featureKey: g.featureKey,
          title: `${llmToolErrEvents.length} LLM step(s) carried inner \`tool-error\` blocks back into the loop`,
          currentSpendMicroUsd: errRunSpend > 0 ? known(errRunSpend) : unavailable("unpriced"),
          addressableSpendMicroUsd: errRunSpend > 0 ? known(errRunSpend) : unavailable("unpriced"),
          estimatedSavings: {
            microUsdRange: unavailable("addressable_spend_only"),
            tokensRange: unavailable("addressable_spend_only"),
            confidence: "medium",
            requiresBenchVerification: false,
            formula: "addressable_spend_of_tool_error_steps",
          },
          codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
          traceEvidenceRefs: llmToolErrEvents
            .slice(0, 3)
            .map((e) => `${e.event.traceId ?? e.event.eventId} (toolErrors=${e.event.toolErrorCount}, tools=${(e.event.toolErrorNames ?? []).join(",") || "unknown"})`),
          totalMatches: llmToolErrEvents.length,
          remediation: {
            summary: "Fix root-cause tool errors and add per-run repeated tool-error circuit breakers.",
            steps: [
              "Inspect failing tool handlers and tighten tool parameter descriptions/schemas",
              "Abort repeated identical tool failures after 2 attempts inside the same run",
            ],
          },
        });
      }
    }

    // ── L0-34: No-Progress Identical Tool Loop (Same tool + argsHash + resultHash >=3x in 1 run) ──
    if (hasTraces && g.toolEvents.length >= 3) {
      const seenTriplet = new Map<string, number>();
      let noProgressRepeats = 0;
      const npRefs: string[] = [];
      for (const te of g.toolEvents) {
        if (!te.traceId || !te.argsHash || !te.resultHash) continue;
        const k = `${te.traceId}::${te.toolName}::${te.argsHash}::${te.resultHash}`;
        const c = (seenTriplet.get(k) ?? 0) + 1;
        seenTriplet.set(k, c);
        if (c >= 3) {
          noProgressRepeats += 1;
          if (npRefs.length < 3) {
            npRefs.push(`${te.traceId} ${te.toolName} (identical args+result repeated ${c}×)`);
          }
        }
      }
      if (noProgressRepeats >= 1) {
        findings.push({
          id: `l0-34-no-progress-loop-${g.featureKey}`,
          ruleId: "L0-34",
          rootKey: "no_progress_tool_loop",
          uxLevel: "L0",
          economicEvidence: "A",
          category: "D2_LOOPS_CONTEXT",
          severity: noProgressRepeats >= 5 ? "high" : "medium",
          featureKey: g.featureKey,
          title: `${noProgressRepeats} no-progress tool loop(s) repeated identical tool, arguments, and result ≥3×`,
          currentSpendMicroUsd: unavailable("addressable_spend_only"),
          addressableSpendMicroUsd: unavailable("addressable_spend_only"),
          estimatedSavings: {
            microUsdRange: unavailable("addressable_spend_only"),
            tokensRange: unavailable("addressable_spend_only"),
            confidence: "high",
            requiresBenchVerification: false,
            formula: "identical_(tool,argsHash,resultHash)_repeat_count>=3",
          },
          codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
          traceEvidenceRefs: npRefs,
          totalMatches: noProgressRepeats,
          remediation: {
            summary: "Deduplicate identical read-only tool calls within a run or stop the loop when tool arguments and outputs stop changing.",
            steps: [
              "Memoize idempotent read-only tool calls per `(runId, toolName, argsHash)`",
              "Detect repeated identical tool results in `stopWhen` / loop guard and instruct the model to finalize",
            ],
          },
        });
      }
    }

    // ── L0-29: Oversized Tool Output Entering Model Input (Lossless `toModelOutput` Projection!) ──
    // CRITICAL FIX: Never assume raw `outputBytes` entered the model unless verified against
    // `enteredModelTokens` or observed step `deltaTok` (eliminates 9x over-total-input bug!).
    // Reports Addressable Spend Pool (`A`) — NO arbitrary [0.55, 0.85] magic multipliers!
    let bigToolSpendMicro = 0;
    let bigToolTok = 0;
    let bigToolEventsCount = 0;
    let bigToolRunsCount = 0;
    let spikeMode: "tool_bytes_verified" | "token_delta" | null = null;
    const toolEvRefs: string[] = [];

    if (hasTraces && g.toolEvents.length > 0) {
      const stepsByTrace = new Map<string, PricedLlmEvent[]>();
      for (const pe of cashEvents) {
        const tid = pe.event.traceId ?? pe.event.sessionId ?? pe.event.eventId;
        const arr = stepsByTrace.get(tid) ?? [];
        arr.push(pe);
        stepsByTrace.set(tid, arr);
      }

      for (const te of g.toolEvents) {
        if (!te.outputBytes || te.outputBytes < 12_288 || !te.traceId) continue;
        const runEvs = stepsByTrace.get(te.traceId);
        if (!runEvs || runEvs.length < 2) continue;
        const ordered = [...runEvs].sort((a, b) => a.event.timestampMs - b.event.timestampMs);
        const nextIdx = ordered.findIndex((e) => e.event.timestampMs > te.timestampMs);
        if (nextIdx <= 0) continue;
        const prevStep = ordered[nextIdx - 1];
        const nextStep = ordered[nextIdx];
        const downstream = ordered.slice(nextIdx);
        if (downstream.length < 2) continue;

        // Verify how many tokens actually entered the model!
        const observedDeltaTok = Math.max(
          0,
          nextStep.event.totalInputTokens - prevStep.event.totalInputTokens - prevStep.event.outputTokens,
        );
        const enteredTok =
          te.enteredModelTokens !== undefined
            ? Math.min(te.enteredModelTokens, nextStep.event.totalInputTokens)
            : Math.min(Math.round(te.outputBytes / 4), observedDeltaTok);

        // If the large tool output was projected/filtered before entering the model -> ZERO model waste!
        if (enteredTok < 2_000) continue;

        const excessTokPerTurn = Math.max(0, enteredTok - 1_000);
        const totalExcessTok = excessTokPerTurn * downstream.length;
        const rule = nextStep.priced.rule;
        const readRate = rule ? rule.cacheReadPerMTok : 0.3;
        const writeRate = rule ? (rule.cacheWriteShortPerMTok ?? rule.inputPerMTok) : 3.0;
        const runCost = ordered.reduce((s, e) => s + cashCostOf(e), 0);
        const rawEstMicro = Math.round(excessTokPerTurn * writeRate + excessTokPerTurn * (downstream.length - 1) * readRate);
        const estMicro = runCost > 0 ? Math.min(rawEstMicro, runCost) : rawEstMicro;

        bigToolSpendMicro += estMicro;
        bigToolTok += totalExcessTok;
        bigToolEventsCount += 1;
        spikeMode = "tool_bytes_verified";
        if (toolEvRefs.length < 5) {
          toolEvRefs.push(
            `${te.traceId} ${te.toolName} (${Math.round(te.outputBytes / 1024)}KB, ~${Math.round(enteredTok / 1000)}k tok entered model × ${downstream.length} steps)`,
          );
        }
      }
    }

    if (hasTraces && bigToolEventsCount === 0 && g.toolEvents.length === 0) {
      // Only use step-delta proxy when tool-level logs aren't available AND tool calls were recorded
      const byTrace = new Map<string, PricedLlmEvent[]>();
      for (const pe of cashEvents) {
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
        const runActualCostMicro = ordered.reduce((s, e) => s + cashCostOf(e), 0);
        let runSpikeMicro = 0;

        for (let i = 1; i < ordered.length; i++) {
          const prev = ordered[i - 1];
          const cur = ordered[i];
          const deltaTok = cur.event.totalInputTokens - prev.event.totalInputTokens - prev.event.outputTokens;
          if (deltaTok < 4_000) continue;
          const remReads = ordered.length - i - 1;

          const curWriteDenom = cur.event.cacheWriteShortTokens + cur.event.cacheWriteLongTokens;
          const curWriteCost = cur.priced.buckets.cacheWriteShort + cur.priced.buckets.cacheWriteLong;
          const curUncachedCost = cur.priced.buckets.uncachedInput;
          const curCash = cashCostOf(cur);
          const writeMicroPerTok =
            curWriteDenom > 0 && curWriteCost > 0
              ? curWriteCost / curWriteDenom
              : cur.event.inputTokens > 0 && curUncachedCost > 0
                ? curUncachedCost / cur.event.inputTokens
                : cur.priced.rule
                  ? (cur.priced.rule.cacheWriteShortPerMTok ?? cur.priced.rule.inputPerMTok)
                  : curCash > 0 && cur.event.totalInputTokens > 0
                    ? curCash / cur.event.totalInputTokens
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

          const rawStepSpikeMicro = Math.round(deltaTok * writeMicroPerTok + deltaTok * remReads * readMicroPerTok);
          const remainingRunCap =
            runActualCostMicro > 0 ? Math.max(0, runActualCostMicro - runSpikeMicro) : rawStepSpikeMicro;
          const spikeMicro = Math.min(rawStepSpikeMicro, remainingRunCap);

          runSpikeMicro += spikeMicro;
          bigToolSpendMicro += spikeMicro;
          bigToolTok += deltaTok * (1 + remReads);
          bigToolEventsCount += 1;
          affectedRuns.add(tid);
          if (topSpikes.length < 5 || spikeMicro > topSpikes[topSpikes.length - 1].costMicro) {
            topSpikes.push({ tid, deltaTok, remSteps: remReads + 1, costMicro: spikeMicro });
            topSpikes.sort((a, b) => b.costMicro - a.costMicro);
            if (topSpikes.length > 5) topSpikes.length = 5;
          }
        }
      }

      if (bigToolEventsCount >= 3 && bigToolSpendMicro >= 1_000_000) {
        spikeMode = "token_delta";
        bigToolRunsCount = affectedRuns.size;
        for (const s of topSpikes.slice(0, 3)) {
          toolEvRefs.push(`${s.tid} (+${Math.round(s.deltaTok / 1000)}k tok input jump × ${s.remSteps} step(s))`);
        }
      } else {
        bigToolSpendMicro = 0;
        bigToolTok = 0;
        bigToolEventsCount = 0;
      }
    }

    if (bigToolEventsCount > 0 || cs?.hasUnboundedToolPayload) {
      const title =
        spikeMode === "token_delta"
          ? `${bigToolEventsCount.toLocaleString("en-US")} large mid-run input jump(s) (≥4k tok/step across ${bigToolRunsCount.toLocaleString("en-US")} runs) re-read downstream`
          : bigToolEventsCount > 0
            ? `${bigToolEventsCount} verified oversized tool payload(s) entered model context and re-read downstream`
            : `Raw \`JSON.stringify(...)\` payload passed into prompt without lossless projection or size guard`;

      findings.push({
        id: `l0-29-oversized-tool-output-${g.featureKey}`,
        ruleId: "L0-29",
        rootKey: "oversized_tool_output",
        uxLevel: "L0",
        economicEvidence: "A",
        category: "D2_LOOPS_CONTEXT",
        severity: bigToolSpendMicro >= 10_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title,
        currentSpendMicroUsd: bigToolSpendMicro > 0 ? known(bigToolSpendMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: bigToolSpendMicro > 0 ? known(bigToolSpendMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(bigToolSpendMicro > 0 ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("addressable_spend_only"),
          confidence: bigToolEventsCount > 0 ? "high" : "medium",
          requiresBenchVerification: true,
          formula:
            spikeMode === "token_delta"
              ? "addressable_step_jump_spend (re-tokenize exact lossless projection at toModelOutput & verify via replay)"
              : "addressable_verified_tool_context_spend (bounded by observed model input delta)",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs:
          toolEvRefs.length > 0
            ? toolEvRefs
            : cs
              ? [`${cs.file}:${cs.line} (unbounded JSON.stringify in ${cs.operation})`]
              : [],
        totalMatches: bigToolEventsCount > 0 ? bigToolEventsCount : undefined,
        falsePositiveGuards: [
          "Cross-checks tool outputBytes against observed model input token delta so already-projected tools report 0 waste",
          "Recommends lossless `toModelOutput` transforms (compact JSON, TOON/TSV, UI-only dead-field stripping) instead of lossy hard truncation",
        ],
        remediation: {
          summary:
            "Apply lossless projection at the `toModelOutput` boundary (strip UI-only dead fields, deduplicate MCP `content`/`structuredContent`, encode uniform tables as compact JSON or verified TOON/TSV) without mutating `execute`.",
          steps: [
            "Implement lossless transforms inside `toModelOutput` (NOT inside `execute`) so stored history & window-cut boundaries stay predictable",
            "Strip explicitly UI-only / dead fields (e.g., unused avatar URLs, duplicate UUID wrappers) and deduplicate MCP `content` vs `structuredContent`",
            "For homogeneous tabular arrays, benchmark lossless TOON or typed TSV (`Decode(Encode(X)) === X`) and verify both `trimto replay` (cache stability) and `trimto bench` (comprehension)",
          ],
        },
      });
    }

    // ── L2-15: High-Step Multi-Step Runs / Uncapped Agent Loops (STRICTLY L2, Addressable Spend Pool ONLY!) ──
    // CRITICAL FIX: Cleanly completed 12+ step tasks are legitimate work until proven otherwise!
    // Never assign arbitrary [0.40, 0.70] "waste" savings to normal multi-step completions.
    const highCapStatic =
      cs &&
      cs.boundToolCount > 0 &&
      (!cs.hasStepCap || (cs.maxSteps !== undefined && cs.maxSteps >= 25));

    let longRunCount = 0;
    let longRunCostMicro = 0;
    let cleanCompletedLongRuns = 0;
    const longRunRefs: string[] = [];

    if (hasTraces) {
      const byTrace = new Map<string, PricedLlmEvent[]>();
      for (const pe of cashEvents) {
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
          const cost = ordered.reduce((s, e) => s + cashCostOf(e), 0);
          const growth = firstIn > 0 ? peakIn / firstIn : 1;
          const lastStatus = ordered[ordered.length - 1]?.event.status ?? "ok";
          const hadErrors = ordered.some((e) => e.event.status !== "ok" || (e.event.toolErrorCount ?? 0) > 0);
          return { tid, steps: ordered.length, firstIn, peakIn, cost, growth, lastStatus, hadErrors };
        })
        .sort((a, b) => b.cost - a.cost);

      for (const r of runsSorted) {
        if (r.steps >= 12 || (r.steps >= 6 && r.growth >= 4.0 && r.peakIn >= 60_000)) {
          longRunCount += 1;
          longRunCostMicro += r.cost;
          if (r.lastStatus === "ok" && !r.hadErrors) cleanCompletedLongRuns += 1;
          if (longRunRefs.length < 5) {
            const finishNote = r.lastStatus === "ok" && !r.hadErrors ? "clean ok" : `ended ${r.lastStatus}`;
            longRunRefs.push(
              `${r.tid} (${r.steps} steps, ${finishNote}, input ${Math.round(r.firstIn / 1000)}k→${Math.round(r.peakIn / 1000)}k)`,
            );
          }
        }
      }
    }

    // Only emit static high-cap warning OR runtime long-run pool (never claiming clean runs are guaranteed waste!)
    if (longRunCount > 0 || highCapStatic) {
      const cleanPct = longRunCount > 0 ? Math.round((cleanCompletedLongRuns / longRunCount) * 100) : 0;
      const allClean = longRunCount > 0 && cleanCompletedLongRuns === longRunCount;
      findings.push({
        id: `l2-15-agent-step-budget-${g.featureKey}`,
        ruleId: "L2-15",
        rootKey: "unbounded_agent_loop",
        uxLevel: "L2",
        economicEvidence: "A",
        category: "D2_LOOPS_CONTEXT",
        severity:
          !cs?.hasStepCap && (cs?.boundToolCount ?? 0) > 0
            ? "high"
            : longRunCostMicro >= 25_000_000 && !allClean
              ? "high"
              : "medium",
        featureKey: g.featureKey,
        title:
          longRunCount > 0
            ? `${longRunCount} multi-step run(s) exceeded 12 steps or 4× growth (${cleanPct}% finished cleanly — review step/subagent budget)`
            : cs?.hasStepCap
              ? `High agent step cap (${cs.maxSteps} steps) without per-run token/USD budget stop`
              : `Multi-step tool callsite omits an explicit step limit (\`maxSteps\` / \`stopWhen\`)`,
        currentSpendMicroUsd: longRunCostMicro > 0 ? known(longRunCostMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: longRunCostMicro > 0 ? known(longRunCostMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(longRunCostMicro > 0 ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("addressable_spend_only"),
          confidence: "low",
          requiresBenchVerification: true,
          formula: "addressable_long_run_spend (clean multi-step runs are not waste; verify caps/subagents via bench)",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs:
          longRunRefs.length > 0
            ? longRunRefs
            : cs
              ? [`${cs.file}:${cs.line} (${cs.operation}, maxSteps=${cs.maxSteps ?? "uncapped"}, tools=${cs.boundToolCount})`]
              : [],
        totalMatches: longRunCount > 0 ? longRunCount : undefined,
        qualityRisks: [
          "Lowering `maxSteps` on cleanly completing tasks terminates complex legitimate requests early and triggers user retries",
          "Prefer fixing L0 tool error storms (L0-33) or offloading broad research to isolated subagents (L1-08) before cutting step caps",
        ],
        falsePositiveGuards: [
          "Separates cleanly completed runs from error-looping runs; emits Addressable Spend Pool (A) with zero fabricated savings",
        ],
        remediation: {
          summary:
            "Add a safety circuit-breaker ceiling for runaway failures and consider subagent context isolation for deep research — do NOT cut step caps below legitimate p95 task length without `trimto bench` verification.",
          steps: [
            "First eliminate any L0 inner tool error storms (L0-33) or no-progress loops (L0-34)",
            "Add a generous hard USD/token safety circuit breaker without truncating healthy complex tasks",
            "Benchmark subagent isolation or tighter step bounds on real complex traces with `trimto bench`",
          ],
        },
      });
    }
  }

  // Repo-level unbounded tool handlers lacking `toModelOutput`
  if (ctx.scan.toolHandlersWithUnboundedOutput.length > 0) {
    const handlers = ctx.scan.toolHandlersWithUnboundedOutput;
    findings.push({
      id: "l0-29-unbounded-tool-handlers-repo",
      ruleId: "L0-29",
      rootKey: "oversized_tool_output",
      uxLevel: "L0",
      economicEvidence: "A",
      category: "D2_LOOPS_CONTEXT",
      severity: "medium",
      featureKey: "tool-handlers",
      title: `${handlers.length} tool handler(s) return raw unbounded HTTP/file/SQL payloads without \`toModelOutput\` projection`,
      currentSpendMicroUsd: unavailable("static_only"),
      addressableSpendMicroUsd: unavailable("static_only"),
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
        summary: "Add `toModelOutput` lossless field projection or explicit SQL/line-range bounds on tool handlers.",
        steps: [
          "Replace `SELECT *` with explicit required columns and bounded pagination",
          "Use `toModelOutput` to project model-relevant fields and encode tabular arrays compactly",
        ],
      },
    });
  }

  return findings;
}

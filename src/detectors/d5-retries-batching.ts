import { type Finding, known, unavailable } from "../core/types.js";
import type { DetectorContext } from "./correlate.js";

export function detectRetryAndBatchingWaste(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const events = g.pricedEvents;
    const hasTraces = events.length > 0;

    // ── D5.1 Nested Retry Amplification / Runtime Retry Storms ──
    const nestedRetryStatic =
      cs && cs.loopKind === "retry_loop" && (cs.maxRetries === undefined || cs.maxRetries >= 2);

    const errEvents = events.filter((e) => e.event.status !== "ok");
    const errRate = hasTraces ? errEvents.length / events.length : 0;
    const errSpendMicro = errEvents.reduce(
      (s, e) => s + (e.priced.costMicroUsd.kind === "known" ? e.priced.costMicroUsd.value : 0),
      0,
    );
    const runtimeRetryStorm = hasTraces && errEvents.length >= 5 && errRate >= 0.05;

    if (nestedRetryStatic || runtimeRetryStorm) {
      findings.push({
        id: `d5-retry-storm-${g.featureKey}`,
        rootKey: "retry_amplification",
        category: "D5_RETRIES_BATCHING",
        severity: errSpendMicro >= 5_000_000 || errRate >= 0.12 ? "high" : "medium",
        featureKey: g.featureKey,
        title: runtimeRetryStorm
          ? `${errEvents.length} failed/retried calls (${(errRate * 100).toFixed(1)}% error rate) burning wasted tokens`
          : `Manual retry loop stacked on SDK \`maxRetries: ${cs?.maxRetries ?? "default"}\` multiplies worst-case calls`,
        currentSpendMicroUsd: errSpendMicro > 0 ? known(errSpendMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange:
            errSpendMicro > 0
              ? known([Math.round(errSpendMicro * 0.5), Math.round(errSpendMicro * 0.85)])
              : unavailable("static_only"),
          tokensRange:
            errEvents.length > 0
              ? known([
                  Math.round(errEvents.reduce((s, e) => s + e.event.totalInputTokens + e.event.outputTokens, 0) * 0.5),
                  Math.round(errEvents.reduce((s, e) => s + e.event.totalInputTokens + e.event.outputTokens, 0) * 0.85),
                ])
              : unavailable("static_only"),
          confidence: runtimeRetryStorm ? "high" : "medium",
          requiresBenchVerification: false,
          formula: "failedOrRetriedCallSpend × [0.50, 0.85]",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: [
          ...(cs && nestedRetryStatic
            ? [`${cs.file}:${cs.line} (manual retry loop × maxRetries=${cs.maxRetries ?? "default"})`]
            : []),
          ...errEvents
            .slice(0, 2)
            .map((e) => `${e.event.traceId ?? e.event.eventId} (status=${e.event.status}${e.event.errorCode ? `, ${e.event.errorCode}` : ""})`),
        ],
        totalMatches: errEvents.length > 0 ? errEvents.length : undefined,
        remediation: {
          summary: "Consolidate retries into one layer and fail fast on non-transient errors (schema mismatch, content filter, bad input).",
          steps: [
            "Remove outer manual retry loops when SDK `maxRetries` already handles 429/5xx transient errors (or set `maxRetries: 0` inside custom loops)",
            "Stop immediately on terminal schema/content errors instead of re-sending identical failing prompts",
          ],
        },
      });
    }

    // ── D5.2 Unbatched Per-Item LLM Calls Inside Loops (Exempts chunked/batched loops!) ──
    if (cs && cs.loopKind === "item_loop" && cs.operation !== "embedMany") {
      const featureSpend =
        g.breakdown?.costMicroUsd.kind === "known" ? g.breakdown.costMicroUsd.value : 0;
      const inSpend = events.reduce((s, e) => s + e.priced.buckets.uncachedInput + e.priced.buckets.cacheRead, 0);
      findings.push({
        id: `d5-unbatched-loop-${g.featureKey}`,
        rootKey: "unbatched_loop_llm_calls",
        category: "D5_RETRIES_BATCHING",
        severity: inSpend >= 10_000_000 ? "medium" : "low",
        featureKey: g.featureKey,
        title: `LLM call (\`${cs.operation}\`) invoked per-item inside a loop without chunk/batch grouping`,
        currentSpendMicroUsd: featureSpend > 0 ? known(featureSpend) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange:
            inSpend > 0
              ? known([Math.round(inSpend * 0.3), Math.round(inSpend * 0.65)])
              : unavailable("static_only"),
          tokensRange: unavailable("depends_on_batch_size"),
          confidence: "low",
          requiresBenchVerification: true,
          formula: "repeatedSystemPromptInputSpend × [0.30, 0.65]",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [`${cs.file}:${cs.line} (${cs.operation} inside per-item loop)`],
        remediation: {
          summary: "Batch N items per request (with a character/token cap per batch) and verify accuracy on `trimto bench`.",
          steps: [
            "Group items into bounded chunks (e.g. 5–20 items or ≤8k chars per call) returning an array keyed by item ID",
            "Pre-filter items that can be resolved deterministically (regex/lookup) before calling the LLM",
            "Verify batch size does not degrade per-item accuracy with `trimto bench`",
          ],
          benchHint: "Compare 1-item/call vs 10-items/batch on `trimto bench`",
        },
      });
    }

    // ── D5.3 Length-Limit Truncations & Uncapped maxTokens on Structured Tasks ──
    const truncEvents = events.filter((e) => e.event.status === "length_limit");
    if (truncEvents.length >= 3) {
      const truncSpend = truncEvents.reduce(
        (s, e) => s + (e.priced.costMicroUsd.kind === "known" ? e.priced.costMicroUsd.value : 0),
        0,
      );
      findings.push({
        id: `d5-length-truncation-${g.featureKey}`,
        rootKey: "output_length_truncation",
        category: "D5_RETRIES_BATCHING",
        severity: truncSpend >= 5_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: `${truncEvents.length} call(s) hit \`length_limit\` truncation (wasting full output tokens)`,
        currentSpendMicroUsd: truncSpend > 0 ? known(truncSpend) : unavailable("unpriced"),
        estimatedSavings: {
          microUsdRange:
            truncSpend > 0
              ? known([Math.round(truncSpend * 0.6), Math.round(truncSpend * 0.9)])
              : unavailable("unpriced"),
          tokensRange: unavailable("depends_on_output_schema"),
          confidence: "high",
          requiresBenchVerification: false,
          formula: "truncatedCallSpend × [0.60, 0.90]",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: truncEvents
          .slice(0, 3)
          .map((e) => `${e.event.traceId ?? e.event.eventId} (status=length_limit, out=${e.event.outputTokens} tok)`),
        totalMatches: truncEvents.length,
        remediation: {
          summary: "Tighten output verbosity / schema fields or split oversized generation payloads so calls never burn tokens into truncated unusable outputs.",
          steps: [
            "Instruct concise JSON without prose explanations and set a calibrated `maxOutputTokens` cap",
            "Chunk oversized batch inputs so expected output fits comfortably inside output limits",
          ],
        },
      });
    }
  }

  return findings;
}

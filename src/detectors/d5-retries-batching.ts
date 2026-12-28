import type { PricedLlmEvent } from "../core/ledger.js";
import { type CostClaim, type Finding, known, unavailable } from "../core/types.js";
import { type DetectorContext, cashCostOf, isCashEvent } from "./correlate.js";

const BATCH_CAPABLE_PROVIDERS = new Set(["openai", "anthropic", "google"]);

export function detectRetryAndBatchingWaste(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];

  for (const g of ctx.groups) {
    const cs = g.callsite;
    const cashEvents = g.pricedEvents.filter(isCashEvent);
    const hasTraces = cashEvents.length > 0;

    // ── L0-05: Exact Duplicate Billed Requests (Same requestFingerprint + model within 60s) ──
    if (hasTraces) {
      const byFp = new Map<string, PricedLlmEvent[]>();
      for (const pe of cashEvents) {
        if (!pe.event.requestFingerprint) continue;
        const k = `${pe.event.requestFingerprint}::${pe.event.modelId}`;
        const arr = byFp.get(k) ?? [];
        arr.push(pe);
        byFp.set(k, arr);
      }

      let dupCount = 0;
      let dupSpendMicro = 0;
      let dupTokens = 0;
      const dupClaims: CostClaim[] = [];
      const dupRefs: string[] = [];

      for (const [fpKey, list] of byFp) {
        if (list.length < 2) continue;
        const ordered = [...list].sort((a, b) => a.event.timestampMs - b.event.timestampMs);
        let prevTs = ordered[0].event.timestampMs;
        for (let i = 1; i < ordered.length; i++) {
          const cur = ordered[i];
          if (cur.event.timestampMs - prevTs <= 60_000) {
            const cost = cashCostOf(cur);
            dupCount += 1;
            dupSpendMicro += cost;
            dupTokens += cur.event.totalInputTokens + cur.event.outputTokens;
            if (cost > 0) {
              dupClaims.push({ eventId: cur.event.eventId, bucket: "total", amountMicroUsd: cost });
            }
            if (dupRefs.length < 4) {
              dupRefs.push(`${cur.event.traceId ?? cur.event.eventId} (duplicate fingerprint ${fpKey.slice(0, 14)} within ${Math.round((cur.event.timestampMs - prevTs) / 1000)}s)`);
            }
          }
          prevTs = cur.event.timestampMs;
        }
      }

      if (dupCount >= 1 && dupSpendMicro > 0) {
        findings.push({
          id: `l0-05-duplicate-requests-${g.featureKey}`,
          ruleId: "L0-05",
          rootKey: "exact_duplicate_request",
          uxLevel: "L0",
          economicEvidence: "E",
          category: "D5_RETRIES_BATCHING",
          severity: dupSpendMicro >= 5_000_000 ? "high" : "medium",
          featureKey: g.featureKey,
          title: `${dupCount} exact duplicate billed request(s) sent with identical fingerprint within 60s`,
          currentSpendMicroUsd: known(dupSpendMicro),
          addressableSpendMicroUsd: known(dupSpendMicro),
          estimatedSavings: {
            microUsdRange: known([dupSpendMicro, dupSpendMicro]),
            tokensRange: known([dupTokens, dupTokens]),
            confidence: "high",
            requiresBenchVerification: false,
            formula: "exact_counterfactual: sum(billed duplicate requests 2..N sharing identical fingerprint within 60s)",
          },
          codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
          traceEvidenceRefs: dupRefs,
          totalMatches: dupCount,
          costClaims: dupClaims,
          falsePositiveGuards: [
            "Requires identical requestFingerprint and modelId within 60s; excludes explicit user regeneration",
          ],
          remediation: {
            summary: "Add idempotency keys / in-flight singleflight deduplication so duplicate triggers or webhook retries never double-bill the LLM.",
            steps: [
              "Key in-flight promises or Redis/KV locks by logical task ID / request fingerprint",
              "Make event/webhook consumers idempotent before invoking LLM SDKs",
            ],
          },
        });
      }
    }

    // ── L0-07: Cancelled / Disconnected Stream Continuing to Generate ──
    const disconnectedEvents = cashEvents.filter((e) => e.event.clientDisconnected);
    if (disconnectedEvents.length >= 2) {
      const discSpend = disconnectedEvents.reduce((s, e) => s + cashCostOf(e), 0);
      findings.push({
        id: `l0-07-cancelled-stream-${g.featureKey}`,
        ruleId: "L0-07",
        rootKey: "cancelled_stream_billing",
        uxLevel: "L0",
        economicEvidence: "A",
        category: "D5_RETRIES_BATCHING",
        severity: discSpend >= 5_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: `${disconnectedEvents.length} streaming call(s) continued billing after client disconnect`,
        currentSpendMicroUsd: discSpend > 0 ? known(discSpend) : unavailable("unpriced"),
        addressableSpendMicroUsd: discSpend > 0 ? known(discSpend) : unavailable("unpriced"),
        estimatedSavings: {
          microUsdRange: unavailable("addressable_spend_only"),
          tokensRange: unavailable("addressable_spend_only"),
          confidence: "high",
          requiresBenchVerification: false,
          formula: "addressable_disconnected_stream_spend (propagate AbortSignal from HTTP request to LLM SDK)",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: disconnectedEvents
          .slice(0, 3)
          .map((e) => `${e.event.traceId ?? e.event.eventId} (clientDisconnected=true, out=${e.event.outputTokens} tok)`),
        totalMatches: disconnectedEvents.length,
        remediation: {
          summary: "Propagate `req.signal` / `AbortSignal` into streaming LLM SDK calls so provider generation stops immediately on disconnect.",
          steps: [
            "Pass `abortSignal: req.signal` (Vercel AI SDK) or `{ signal }` (OpenAI/Anthropic SDK) into streaming calls",
            "Skip abort propagation only on background jobs whose result must be persisted regardless of client connection",
          ],
        },
      });
    }

    // ── L0-32 / L0-36: Terminal Error Retries & Nested Retry Amplification ──
    // CRITICAL BUG FIX: Strictly EXCLUDE `length_limit` from `errEvents` so truncation is NEVER
    // double-counted across BOTH `retry_amplification` and `output_length_truncation`!
    const nestedRetryStatic =
      cs && cs.loopKind === "retry_loop" && (cs.maxRetries === undefined || cs.maxRetries >= 2);

    const errEvents = cashEvents.filter(
      (e) => e.event.status === "error" || e.event.status === "timeout" || e.event.status === "content_filter",
    );
    const errRate = hasTraces ? errEvents.length / cashEvents.length : 0;
    const errSpendMicro = errEvents.reduce((s, e) => s + cashCostOf(e), 0);

    // Detect confirmed repeated terminal errors within the same traceId (attempt 2..N -> Exact counterfactual `E`!)
    let repeatedTerminalSpendMicro = 0;
    let repeatedTerminalCount = 0;
    let repeatedTerminalTokens = 0;
    const terminalClaims: CostClaim[] = [];
    const repeatedTerminalEventIds = new Set<string>();
    const repeatedTerminalEvidence: string[] = [];
    const seenEvidenceTraces = new Set<string>();
    const seenTraceErr = new Map<string, number>();

    for (const pe of [...errEvents].sort((a, b) => a.event.timestampMs - b.event.timestampMs)) {
      if (!pe.event.traceId) continue;
      const isDeterministic =
        pe.event.status === "content_filter" ||
        Boolean(pe.event.errorCode && /(?:400|401|403|404|422|invalid|schema|content_filter|bad_request)/i.test(pe.event.errorCode));
      const key = `${pe.event.traceId}::${pe.event.status}::${pe.event.errorCode ?? ""}`;
      const seen = seenTraceErr.get(key) ?? 0;
      seenTraceErr.set(key, seen + 1);
      if (seen >= 1 && (isDeterministic || seen >= 2)) {
        const cost = cashCostOf(pe);
        repeatedTerminalCount += 1;
        repeatedTerminalSpendMicro += cost;
        repeatedTerminalTokens += pe.event.totalInputTokens + pe.event.outputTokens;
        repeatedTerminalEventIds.add(pe.event.eventId);
        if (cost > 0) {
          terminalClaims.push({ eventId: pe.event.eventId, bucket: "total", amountMicroUsd: cost });
        }
        if (repeatedTerminalEvidence.length < 3 && !seenEvidenceTraces.has(pe.event.traceId)) {
          seenEvidenceTraces.add(pe.event.traceId);
          repeatedTerminalEvidence.push(
            `${pe.event.traceId} (status=${pe.event.status}${pe.event.errorCode ? `, ${pe.event.errorCode}` : ""})`,
          );
        }
      }
    }

    const runtimeRetryStorm = hasTraces && errEvents.length >= 5 && errRate >= 0.05;

    if (repeatedTerminalCount >= 2 && repeatedTerminalSpendMicro > 0) {
      findings.push({
        id: `l0-32-terminal-error-retries-${g.featureKey}`,
        ruleId: "L0-32",
        rootKey: "retry_amplification",
        uxLevel: "L0",
        economicEvidence: "E",
        category: "D5_RETRIES_BATCHING",
        severity: repeatedTerminalSpendMicro >= 5_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: `${repeatedTerminalCount} repeated terminal/identical error retry call(s) billed after initial failure`,
        currentSpendMicroUsd: known(repeatedTerminalSpendMicro),
        addressableSpendMicroUsd: known(repeatedTerminalSpendMicro),
        estimatedSavings: {
          microUsdRange: known([repeatedTerminalSpendMicro, repeatedTerminalSpendMicro]),
          tokensRange: known([repeatedTerminalTokens, repeatedTerminalTokens]),
          confidence: "high",
          requiresBenchVerification: false,
          formula: "exact_counterfactual: sum(attempts 2..N of identical terminal error within same trace)",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: repeatedTerminalEvidence,
        totalMatches: repeatedTerminalCount,
        costClaims: terminalClaims,
        falsePositiveGuards: [
          "Strictly excludes length_limit truncations (handled solely by L1-23)",
          "Preserves the first attempt; counts only avoidable duplicate retries 2..N",
        ],
        remediation: {
          summary: "Fail fast on deterministic errors (4xx, invalid schema, content filter) instead of retrying identical requests.",
          steps: [
            "Restrict retries strictly to transient 429/5xx network errors with bounded backoff",
            "Consolidate retries into a single layer (set `maxRetries: 0` when wrapping with custom retry logic)",
          ],
        },
      });
    } else if (nestedRetryStatic || runtimeRetryStorm) {
      findings.push({
        id: `l0-36-retry-amplification-${g.featureKey}`,
        ruleId: "L0-36",
        rootKey: "retry_amplification",
        uxLevel: "L0",
        economicEvidence: "A",
        category: "D5_RETRIES_BATCHING",
        severity: errSpendMicro >= 5_000_000 || errRate >= 0.12 ? "high" : "medium",
        featureKey: g.featureKey,
        title: runtimeRetryStorm
          ? `${errEvents.length} failed/timeout calls (${(errRate * 100).toFixed(1)}% error rate, excluding length truncations)`
          : `Manual retry loop stacked on SDK \`maxRetries: ${cs?.maxRetries ?? "default"}\` multiplies worst-case calls`,
        currentSpendMicroUsd: errSpendMicro > 0 ? known(errSpendMicro) : unavailable("static_only"),
        addressableSpendMicroUsd: errSpendMicro > 0 ? known(errSpendMicro) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(errSpendMicro > 0 ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("addressable_spend_only"),
          confidence: runtimeRetryStorm ? "high" : "medium",
          requiresBenchVerification: false,
          formula: "addressable_failed_call_spend (excludes length_limit to prevent double counting)",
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
        falsePositiveGuards: [
          "Excludes length_limit truncations so L0-36 and L1-23 never double-count the same calls",
        ],
        remediation: {
          summary: "Consolidate retries into one layer and fail fast on non-transient errors (schema mismatch, content filter, bad input).",
          steps: [
            "Remove outer manual retry loops when SDK `maxRetries` already handles 429/5xx transient errors (or set `maxRetries: 0` inside custom loops)",
            "Stop immediately on terminal schema/content errors instead of re-sending identical failing prompts",
          ],
        },
      });
    }

    // ── L0-38: Provider Batch API (50% Off) for Offline / Cron / Backfill Workers ──
    if (cs?.isOfflineWorker && hasTraces) {
      const syncEligible = cashEvents.filter((pe) => {
        if (repeatedTerminalEventIds.has(pe.event.eventId)) return false;
        const prov = (pe.event.provider ?? pe.priced.rule?.provider ?? "").toLowerCase();
        return (
          BATCH_CAPABLE_PROVIDERS.has(prov) &&
          pe.event.serviceTier !== "batch" &&
          pe.event.serviceTier !== "flex"
        );
      });
      if (syncEligible.length >= 10) {
        // 50% discount applies ONLY to token charges (not server tool fees!)
        let eligibleTokenSpend = 0;
        const claims: CostClaim[] = [];
        for (const pe of syncEligible) {
          const b = pe.priced.buckets;
          const tokSpend =
            b.uncachedInput +
            b.cacheRead +
            b.cacheWriteShort +
            b.cacheWriteLong +
            b.output +
            b.longContextSurcharge;
          if (tokSpend > 0) {
            eligibleTokenSpend += tokSpend;
            claims.push({
              eventId: pe.event.eventId,
              bucket: "total",
              amountMicroUsd: Math.round(tokSpend * 0.5),
            });
          }
        }
        const exactBatchSavings = Math.round(eligibleTokenSpend * 0.5);
        if (exactBatchSavings >= 500_000) {
          findings.push({
            id: `l0-38-provider-batch-${g.featureKey}`,
            ruleId: "L0-38",
            rootKey: "provider_batch_eligible",
            uxLevel: "L0",
            economicEvidence: "E",
            category: "D5_RETRIES_BATCHING",
            severity: exactBatchSavings >= 10_000_000 ? "high" : "medium",
            featureKey: g.featureKey,
            title: `Offline worker \`${g.featureKey}\` ran ${syncEligible.length} synchronous call(s) eligible for Provider Batch API (50% token discount)`,
            currentSpendMicroUsd: known(eligibleTokenSpend),
            addressableSpendMicroUsd: known(eligibleTokenSpend),
            estimatedSavings: {
              microUsdRange: known([exactBatchSavings, exactBatchSavings]),
              tokensRange: known([0, 0]),
              confidence: "high",
              requiresBenchVerification: false,
              formula: "exact_counterfactual: eligibleSyncTokenSpend × 0.50 (OpenAI/Anthropic/Gemini Batch API 24h window)",
            },
            codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
            traceEvidenceRefs: [
              `${cs.file}:${cs.line} (offline worker, ${syncEligible.length} synchronous standard-tier calls)`,
            ],
            totalMatches: syncEligible.length,
            costClaims: claims,
            falsePositiveGuards: [
              "Applies 50% discount strictly to eligible token buckets (excludes server tool fees)",
              "Excludes repeated terminal error retries already eliminated 100% by L0-32",
              "Only triggers on offline/cron/worker/backfill paths with no interactive user latency dependency",
            ],
            remediation: {
              summary: "Submit identical individual requests through the provider's Batch API (24h window, 50% token discount) without merging unrelated prompts.",
              steps: [
                "Use OpenAI, Anthropic, or Gemini Batch API endpoints for async/nightly workloads",
                "Keep each item as an independent batch request so per-item accuracy stays 100% identical",
              ],
            },
          });
        }
      }
    }

    // ── L1-14: Unbatched Per-Item LLM Calls Inside Loops (Addressable Spend Pool ONLY!) ──
    if (cs && cs.loopKind === "item_loop" && cs.operation !== "embedMany") {
      const featureSpend =
        g.breakdown?.costMicroUsd.kind === "known" ? g.breakdown.costMicroUsd.value : 0;
      const inSpend = cashEvents.reduce(
        (s, e) => s + e.priced.buckets.uncachedInput + e.priced.buckets.cacheRead,
        0,
      );
      findings.push({
        id: `l1-14-unbatched-loop-${g.featureKey}`,
        ruleId: "L1-14",
        rootKey: "unbatched_loop_llm_calls",
        uxLevel: "L1",
        economicEvidence: "A",
        category: "D5_RETRIES_BATCHING",
        severity: inSpend >= 10_000_000 ? "medium" : "low",
        featureKey: g.featureKey,
        title: `LLM call (\`${cs.operation}\`) invoked per-item inside a loop without chunk/batch grouping`,
        currentSpendMicroUsd: featureSpend > 0 ? known(featureSpend) : unavailable("static_only"),
        addressableSpendMicroUsd: inSpend > 0 ? known(inSpend) : featureSpend > 0 ? known(featureSpend) : unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable(featureSpend > 0 ? "addressable_spend_only" : "static_only"),
          tokensRange: unavailable("depends_on_batch_size"),
          confidence: "low",
          requiresBenchVerification: true,
          formula: "addressable_repeated_prompt_input_spend (verify per-item recall & batch size via trimto bench)",
        },
        codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [`${cs.file}:${cs.line} (${cs.operation} inside per-item loop)`],
        remediation: {
          summary: "Consider provider Batch API (L0-38) first for zero accuracy risk, or group homogeneous items into bounded chunks verified on `trimto bench`.",
          steps: [
            "For offline jobs, prefer Provider Batch API (50% off, zero prompt-merging accuracy risk)",
            "For interactive loops, test bounded chunks (5–20 items, ≤8 KB) returning ID-keyed arrays on `trimto bench`",
          ],
          benchHint: "Compare 1-item/call vs bounded batch on `trimto bench`",
        },
      });
    }

    // ── L1-23: Output Length Truncation (`status === "length_limit"` ONLY — zero overlap with L0-32/36!) ──
    const truncEvents = cashEvents.filter((e) => e.event.status === "length_limit");
    if (truncEvents.length >= 3) {
      const truncSpend = truncEvents.reduce((s, e) => s + cashCostOf(e), 0);
      findings.push({
        id: `l1-23-length-truncation-${g.featureKey}`,
        ruleId: "L1-23",
        rootKey: "output_length_truncation",
        uxLevel: "L1",
        economicEvidence: "A",
        category: "D5_RETRIES_BATCHING",
        severity: truncSpend >= 5_000_000 ? "high" : "medium",
        featureKey: g.featureKey,
        title: `${truncEvents.length} call(s) hit \`length_limit\` truncation (incomplete output / regeneration risk)`,
        currentSpendMicroUsd: truncSpend > 0 ? known(truncSpend) : unavailable("unpriced"),
        addressableSpendMicroUsd: truncSpend > 0 ? known(truncSpend) : unavailable("unpriced"),
        estimatedSavings: {
          microUsdRange: unavailable("addressable_spend_only"),
          tokensRange: unavailable("depends_on_output_schema"),
          confidence: "high",
          requiresBenchVerification: true,
          formula: "addressable_truncated_call_spend (refactor chunking/continuation pipeline; do not blindly lower max_output_tokens)",
        },
        codeRefs: cs ? [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }] : [],
        traceEvidenceRefs: truncEvents
          .slice(0, 3)
          .map((e) => `${e.event.traceId ?? e.event.eventId} (status=length_limit, out=${e.event.outputTokens} tok)`),
        totalMatches: truncEvents.length,
        falsePositiveGuards: [
          "Isolated exclusively to status=length_limit; never double-counted in retry_amplification",
        ],
        remediation: {
          summary: "Split oversized generation payloads or raise/calibrate output limits and native Structured Outputs so generations complete cleanly without discarded partial outputs.",
          steps: [
            "Check whether hidden reasoning tokens are exhausting `max_output_tokens` before visible output finishes",
            "Chunk oversized batch inputs or use native Structured Outputs (`text.format` / `output_config.format`) instead of lowering `max_output_tokens`",
          ],
        },
      });
    }
  }

  return findings;
}

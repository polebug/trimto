import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAudit } from "../src/app/audit.js";
import { loadPriceCatalog, priceEvent, resolveModelPrice } from "../src/core/pricing.js";
import { type BenchVariantSummary, known } from "../src/core/types.js";
import { evaluateVariantVerdict } from "../src/core/verdict.js";
import { simulateScopedCacheTtl } from "../src/detectors/d1-cache.js";
import { compareFindingsLexicographically, uxLevelOf } from "../src/detectors/index.js";
import { scanRepository } from "../src/scanner/index.js";
import { loadTracesFromText } from "../src/traces/index.js";
import { normalizeLlmRecord } from "../src/traces/normalize.js";

describe("TrimTo v2 Rules, Pricing, Normalization, AST & Ranking Regression Suite", () => {
  const catalog = loadPriceCatalog();

  it("1-3. prices claude-opus-4-6 300k flat-rate ($5/$25, no cliff), gpt-5.4-mini accurately, and never fabricates surcharges for unknown models", () => {
    const opus46 = resolveModelPrice(catalog, "anthropic/claude-opus-4-6")!;
    assert.equal(opus46.inputPerMTok, 5.0);
    assert.equal(opus46.outputPerMTok, 25.0);
    assert.equal(opus46.longContextThreshold, undefined);

    const opus300k = normalizeLlmRecord(
      { modelId: "claude-opus-4-6", rawInputTokens: 300_000, outputTokens: 2_000 },
      "o1",
      catalog,
    )!;
    const opusPriced = priceEvent(opus300k, catalog);
    assert.equal(opusPriced.appliedLongContextCliff, false);
    assert.equal(opusPriced.buckets.longContextSurcharge, 0);
    assert.equal(opusPriced.costMicroUsd.kind, "known");
    // 300k * $5/M ($1.50) + 2k * $25/M ($0.05) = $1.55 = 1_550_000 microUSD
    assert.equal(opusPriced.costMicroUsd.value, 1_550_000);

    const sonnet46 = resolveModelPrice(catalog, "anthropic/claude-sonnet-4-6")!;
    assert.equal(sonnet46.longContextThreshold, undefined);

    const haiku45 = resolveModelPrice(catalog, "anthropic/claude-haiku-4-5")!;
    assert.equal(haiku45.inputPerMTok, 1.0);
    assert.equal(haiku45.outputPerMTok, 5.0);

    // Specificity check: gpt-5.4-mini must NOT match flagship gpt-5*!
    const mini54 = resolveModelPrice(catalog, "openai/gpt-5.4-mini")!;
    assert.equal(mini54.tier, "light");
    assert.equal(mini54.inputPerMTok, 0.75);
    assert.equal(mini54.outputPerMTok, 4.5);

    const gpt54 = resolveModelPrice(catalog, "openai/gpt-5.4")!;
    assert.equal(gpt54.tier, "flagship");
    assert.equal(gpt54.inputPerMTok, 2.5);
    assert.equal(gpt54.outputPerMTok, 15.0);

    // Unknown model with reportedCostUsd=$10 must NOT fabricate a $5 long-context surcharge
    const unk = normalizeLlmRecord(
      { modelId: "custom-model-x", rawInputTokens: 400_000, outputTokens: 4_000, reportedCostUsd: 10.0 },
      "u1",
      catalog,
    )!;
    const unkPriced = priceEvent(unk, catalog);
    assert.equal(unkPriced.appliedLongContextCliff, false);
    assert.equal(unkPriced.buckets.longContextSurcharge, 0);
    assert.equal(unkPriced.pricingUnknown, true);
    assert.equal(unkPriced.costMicroUsd.kind, "known");
    assert.equal(unkPriced.costMicroUsd.value, 10_000_000);
  });

  it("4. parses OpenAI Responses API & Gemini native usageMetadata accurately and distinguishes missing fields from 0", () => {
    const raw = [
      JSON.stringify({
        id: "resp-1",
        timestamp: "2026-12-24T10:00:00Z",
        model: "gpt-5.4",
        usage: {
          input_tokens: 10_000,
          input_tokens_details: { cached_tokens: 7_500, cache_write_tokens: 500 },
          output_tokens: 1_200,
          output_tokens_details: { reasoning_tokens: 800 },
        },
        incomplete_details: { reason: "max_output_tokens" },
      }),
      JSON.stringify({
        id: "gem-1",
        timestamp: "2026-12-24T10:01:00Z",
        modelVersion: "gemini-2.5-pro",
        usageMetadata: {
          promptTokenCount: 20_000,
          cachedContentTokenCount: 15_000,
          candidatesTokenCount: 600,
          thoughtsTokenCount: 1_400,
          toolUsePromptTokenCount: 500,
        },
      }),
      JSON.stringify({
        id: "missing-usage-1",
        timestamp: "2026-12-24T10:02:00Z",
        model: "gpt-5.4",
      }),
    ].join("\n");

    const loaded = loadTracesFromText(raw, catalog);
    assert.equal(loaded.llmEvents.length, 3);

    const r1 = loaded.llmEvents[0];
    assert.equal(r1.cacheReadTokens, 7_500);
    assert.equal(r1.cacheWriteShortTokens, 500);
    assert.equal(r1.inputTokens, 2_000);
    assert.equal(r1.reasoningTokens, 800);
    assert.equal(r1.status, "length_limit");

    const g1 = loaded.llmEvents[1];
    assert.equal(g1.cacheReadTokens, 15_000);
    assert.equal(g1.inputTokens, 5_500); // 20k - 15k + 500 toolUsePrompt
    assert.equal(g1.reasoningTokens, 1_400);
    assert.equal(g1.outputTokens, 2_000); // 600 candidates + 1400 separate thoughts billed at output rate

    const m1 = loaded.llmEvents[2];
    assert.equal(m1.usageCompleteness, "missing");
    assert.equal(m1.cacheReadAvailable, false);
  });

  it("5-6. never forces >=15% savings at 90% cache hit, and honors 1h TTL counterexample (2 steps 10m apart) + scope isolation", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-v2-cache-"));
    try {
      writeFileSync(
        join(dir, "agent.ts"),
        `import { generateText } from 'ai';
export function runChat(userId: string) {
  return generateText({
    model: 'anthropic/claude-sonnet-4-6',
    system: \`User: \${userId}\\n${"Static instruction block.\n".repeat(40)}\`,
    prompt: 'hello',
    telemetry: { functionId: 'chat.cached' },
  });
}
`,
        "utf8",
      );

      // 20 calls achieving 90% cache hit rate -> volatile_prefix_cache_killer must NOT fire!
      const lines90 = Array.from({ length: 20 }, (_, i) =>
        JSON.stringify({
          timestamp: new Date(Date.parse("2026-12-24T10:00:00Z") + i * 20_000).toISOString(),
          session_id: "s-1",
          run_id: `r-${i}`,
          function_id: "chat.cached",
          model_id: "anthropic/claude-sonnet-4-6",
          input_tokens: 2_000,
          cached_input_tokens: 18_000,
          output_tokens: 200,
        }),
      ).join("\n");

      const report90 = runAudit({ projectPath: dir, tracesText: lines90 });
      assert.equal(
        report90.findings.some((f) => f.rootKey === "volatile_prefix_cache_killer"),
        false,
      );
      // Runtime shows cacheRead > 0 -> L0-08 missing_anthropic_cache_control must also be suppressed!
      assert.equal(
        report90.findings.some((f) => f.rootKey === "missing_anthropic_cache_control"),
        false,
      );

      // Codex D1.3 counterexample: 2 requests 10 minutes apart with 50k prefix on Opus 4 ($15/M):
      // 1h TTL costs $1.50 (write) + $0.075 (read) = $1.575;
      // 5m TTL expires in 10m -> $0.9375 (write) + $0.9375 (write) = $1.875 (+$0.30 MORE expensive!).
      const opus4 = resolveModelPrice(catalog, "claude-opus-4-1")!;
      const evs10m = [
        normalizeLlmRecord(
          {
            timestampMs: Date.parse("2026-12-24T10:00:00Z"),
            sessionId: "sess-10m",
            traceId: "t1",
            functionId: "chat.ttl",
            modelId: "claude-opus-4-1",
            rawInputTokens: 0,
            cacheWriteLongTokens: 50_000,
            outputTokens: 100,
          },
          "ttl-1",
          catalog,
        )!,
        normalizeLlmRecord(
          {
            timestampMs: Date.parse("2026-12-24T10:10:00Z"), // 10 min later!
            sessionId: "sess-10m",
            traceId: "t2",
            functionId: "chat.ttl",
            modelId: "claude-opus-4-1",
            rawInputTokens: 0,
            cacheReadTokens: 50_000,
            outputTokens: 100,
          },
          "ttl-2",
          catalog,
        )!,
      ];
      const priced10m = evs10m.map((event) => ({ event, priced: priceEvent(event, catalog) }));
      const cost1h = simulateScopedCacheTtl(priced10m, "1h", opus4).costMicroUsd;
      const cost5m = simulateScopedCacheTtl(priced10m, "5m", opus4).costMicroUsd;
      assert.equal(cost1h, 1_575_000);
      assert.equal(cost5m, 1_875_000);
      assert.ok(cost1h < cost5m, "1h TTL must beat 5m TTL for 10m inter-request gap");

      const reportTtl = runAudit({
        projectPath: dir,
        tracesText: evs10m
          .map((e) =>
            JSON.stringify({
              timestamp: new Date(e.timestampMs).toISOString(),
              session_id: e.sessionId,
              run_id: e.traceId,
              function_id: e.functionId,
              model_id: e.modelId,
              input_tokens: e.inputTokens,
              cached_input_tokens: e.cacheReadTokens,
              cache_write_1h_input_tokens: e.cacheWriteLongTokens,
              output_tokens: e.outputTokens,
            }),
          )
          .join("\n"),
      });
      assert.equal(
        reportTtl.findings.some((f) => f.rootKey === "cache_ttl_1h_overpay"),
        false,
        "Must NOT recommend switching 1h -> 5m when 1h is cheaper!",
      );

      // Different cacheScopeKeys on same session+model must NOT share prefix (no false warm_5m_cache_miss)
      const crossScopeLines = Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          timestamp: new Date(Date.parse("2026-12-24T11:00:00Z") + i * 30_000).toISOString(),
          session_id: "same-user",
          run_id: `r-scope-${i}`,
          cache_scope_key: `workspace-${i}`, // distinct workspace/toolset each call!
          function_id: "chat.scoped",
          model_id: "anthropic/claude-sonnet-4-6",
          input_tokens: 20_000,
          cached_input_tokens: 0,
          output_tokens: 200,
        }),
      ).join("\n");
      const crossScopeReport = runAudit({ projectPath: dir, tracesText: crossScopeLines });
      assert.equal(
        crossScopeReport.findings.some((f) => f.rootKey === "warm_5m_cache_miss"),
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("7-10. fixes 12/12 used tools, clean 12-step runs (L2 pool only), non-entered tool bytes (0 waste), and length_limit vs retry isolation", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-v2-detectors-"));
    try {
      const twelveTools = Array.from({ length: 12 }, (_, i) => `tool_${i}: fn`).join(", ");
      writeFileSync(
        join(dir, "tools-agent.ts"),
        `import { generateText } from 'ai';
export function runAllTools(fn: unknown) {
  return generateText({
    model: 'anthropic/claude-sonnet-4-6',
    system: 'Use tools carefully.',
    prompt: 'go',
    maxSteps: 15,
    tools: { ${twelveTools} },
    providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
    telemetry: { functionId: 'agent.alltools' },
  });
}
`,
        "utf8",
      );

      const baseMs = Date.parse("2026-12-24T12:00:00Z");
      const lines: string[] = [];

      // 12-step cleanly completed run where ALL 12 bound tools are called AND a 50KB tool output was projected
      // down before entering model (model delta is only +300 tokens -> 0 oversized tool waste!).
      for (let step = 0; step < 12; step++) {
        lines.push(
          JSON.stringify({
            kind: "llm_call",
            timestamp: new Date(baseMs + step * 5_000).toISOString(),
            run_id: "clean-12-step",
            function_id: "agent.alltools",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: 500,
            cached_input_tokens: 10_000 + step * 300,
            output_tokens: 200,
            status: "ok",
            tool_calls: [`tool_${step}`],
          }),
        );
        if (step === 2) {
          lines.push(
            JSON.stringify({
              kind: "tool_call",
              timestamp: new Date(baseMs + step * 5_000 + 1_000).toISOString(),
              run_id: "clean-12-step",
              function_id: "agent.alltools",
              tool_name: "tool_2",
              output_bytes: 50_000, // 50KB raw output, but only +300 tok entered model!
              status: "ok",
            }),
          );
        }
      }

      // 5 length_limit truncations WITHOUT any retries/errors -> MUST NOT trigger retry_amplification!
      for (let i = 0; i < 5; i++) {
        lines.push(
          JSON.stringify({
            kind: "llm_call",
            timestamp: new Date(baseMs + 200_000 + i * 10_000).toISOString(),
            run_id: `trunc-${i}`,
            function_id: "writer.long",
            model_id: "openai/gpt-5.4",
            input_tokens: 2_000,
            output_tokens: 4_096,
            status: "length_limit",
          }),
        );
      }

      const report = runAudit({ projectPath: dir, tracesText: lines.join("\n") });

      // 7. All 12 tools called -> 0 unused -> NO eager_tool_schema_bloat!
      assert.equal(
        report.findings.some((f) => f.rootKey === "eager_tool_schema_bloat"),
        false,
      );

      // 8. Clean 12-step run -> L2 pool only (ZERO fabricated savings!)
      const loopFinding = report.findings.find((f) => f.rootKey === "unbounded_agent_loop");
      assert.ok(loopFinding);
      assert.equal(loopFinding.uxLevel, "L2");
      assert.equal(loopFinding.economicEvidence, "A");
      assert.equal(loopFinding.estimatedSavings.microUsdRange.kind, "unavailable");

      // 9. 50KB tool output that did NOT enter model input -> 0 oversized_tool_output finding!
      assert.equal(
        report.findings.some((f) => f.rootKey === "oversized_tool_output" && f.featureKey === "agent.alltools"),
        false,
      );

      // 10. Truncations only -> triggers output_length_truncation (L1/A), NEVER double-counted in retry_amplification!
      const truncF = report.findings.find((f) => f.rootKey === "output_length_truncation");
      assert.ok(truncF);
      assert.equal(truncF.uxLevel, "L1");
      assert.equal(truncF.economicEvidence, "A");
      assert.equal(
        report.findings.some((f) => f.rootKey === "retry_amplification" && f.featureKey === "writer.long"),
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("11-16. excludes subscription quota from cash savings, respects privacy-safe recordInputs:false, deduplicates CostClaims, preserves negative candidate deltas, and enforces L0 -> L1 -> L2 ordering", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-v2-econ-"));
    try {
      mkdirSync(join(dir, "workers"), { recursive: true });
      writeFileSync(
        join(dir, "privacy.ts"),
        `import { generateText } from 'ai';
export function privacySafe() {
  return generateText({
    model: 'anthropic/claude-sonnet-4-6',
    prompt: 'hi',
    providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
    telemetry: { functionId: 'privacy.safe', isEnabled: true, recordInputs: false, recordOutputs: false },
  });
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "workers/nightly-job.ts"),
        `import { generateText } from 'ai';
export function nightlyClassifier() {
  return generateText({
    model: 'openai/gpt-5.4',
    prompt: 'classify',
    telemetry: { functionId: 'nightly.classify' },
  });
}
`,
        "utf8",
      );

      const baseMs = Date.parse("2026-12-24T08:00:00Z");
      const lines: string[] = [];

      // 11. 25 subscription-quota flagship calls ($0 cash!) -> must NOT produce flagship cash savings pool
      for (let i = 0; i < 25; i++) {
        lines.push(
          JSON.stringify({
            timestamp: new Date(baseMs + i * 60_000).toISOString(),
            run_id: `sub-${i}`,
            function_id: "ide.sub",
            model_id: "claude-opus-4-6",
            billing_mode: "subscription",
            input_tokens: 50_000,
            output_tokens: 1_000,
          }),
        );
      }

      // 12. Privacy-safe callsite WITH complete numeric usage -> D7.2 must NOT fire!
      for (let i = 0; i < 5; i++) {
        lines.push(
          JSON.stringify({
            timestamp: new Date(baseMs + i * 60_000).toISOString(),
            run_id: `priv-${i}`,
            function_id: "privacy.safe",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: 1_000,
            cached_input_tokens: 9_000,
            output_tokens: 200,
          }),
        );
      }

      // 14 & 16. Small L0 exact duplicate ($1) + offline Batch worker ($50) vs huge L2 flagship pool ($2,500)
      // Also attach SAME event to both duplicate fingerprint AND offline batch to verify CostClaim dedup never exceeds total event spend!
      for (let i = 0; i < 12; i++) {
        lines.push(
          JSON.stringify({
            id: `batch-ev-${i}`,
            timestamp: new Date(baseMs + i * 10_000).toISOString(),
            run_id: `batch-run-${i}`,
            function_id: "nightly.classify",
            model_id: "openai/gpt-5.4",
            request_fingerprint: i < 2 ? "dup-fp-1" : `uniq-fp-${i}`,
            input_tokens: 400_000, // ~$1/call => $12 total, 1 duplicate ($1) + batch 50% ($5.50 marginal)
            output_tokens: 1_000,
          }),
        );
      }
      // Huge L2 flagship pool (~$2,500)
      for (let i = 0; i < 25; i++) {
        lines.push(
          JSON.stringify({
            timestamp: new Date(baseMs + i * 30_000).toISOString(),
            run_id: `big-l2-${i}`,
            function_id: "heavy.flagship",
            model_id: "openai/gpt-5.4",
            input_tokens: 100_000,
            output_tokens: 500,
            cost_usd: 100.0, // $2,500 total pool!
          }),
        );
      }

      const report = runAudit({ projectPath: dir, tracesText: lines.join("\n") });

      // 11. Subscription calls excluded from cash findings & reported in Ledger Health
      assert.equal(report.ledgerHealth?.nonCashSubscriptionCalls, 25);
      assert.equal(
        report.findings.some((f) => f.featureKey === "ide.sub"),
        false,
      );

      // 12. Privacy-safe callsite with complete usage does NOT trigger D7.2
      assert.equal(
        report.ledgerHealth?.issues.some((i) => i.rootKey === "telemetry_strips_cost_metadata"),
        false,
      );

      // 14. Combined exact savings on nightly.classify NEVER exceed nightly.classify total billed spend
      const nightlySpend =
        report.byFeature["nightly.classify"]?.costMicroUsd.kind === "known"
          ? report.byFeature["nightly.classify"].costMicroUsd.value
          : 0;
      const nightlySavSum = report.findings
        .filter((f) => f.featureKey === "nightly.classify" && f.estimatedSavings.microUsdRange.kind === "known")
        .reduce((s, f) => s + (f.estimatedSavings.microUsdRange.kind === "known" ? f.estimatedSavings.microUsdRange.value[1] : 0), 0);
      assert.ok(nightlySavSum > 0 && nightlySavSum <= nightlySpend);

      // 16. Strict lexicographical ordering: L0 ALWAYS ranks before L1, L1 ALWAYS ranks before L2
      // Even though L2 flagship pool is $2,500 and L0 duplicate fix is ~$1!
      const l0Idx = report.findings.findIndex((f) => uxLevelOf(f) === "L0");
      const l2Idx = report.findings.findIndex((f) => f.featureKey === "heavy.flagship" && uxLevelOf(f) === "L2");
      assert.ok(l0Idx >= 0 && l2Idx >= 0);
      assert.ok(l0Idx < l2Idx, "Small L0 lossless fix must rank strictly ahead of $2,500 L2 flagship downgrade!");
      for (let i = 1; i < report.findings.length; i++) {
        assert.ok(compareFindingsLexicographically(report.findings[i - 1], report.findings[i]) <= 0);
      }

      // 15. Candidate cost increase displays honest negative savings
      const mkVar = (name: string, costMicro: number): BenchVariantSummary => ({
        name,
        modelLabel: "claude-sonnet-4-6",
        passed: 2,
        total: 2,
        passRate: 1,
        criticalPassed: 1,
        criticalTotal: 1,
        totalTokens: 2000,
        totalCostMicroUsd: known(costMicro),
        costPerPassedMicroUsd: known(Math.round(costMicro / 2)),
        p50Ms: 500,
        p95Ms: 800,
        outcomes: [
          {
            caseId: "c1",
            critical: true,
            passed: true,
            failedAssertions: [],
            durationMs: 500,
            tokens: { uncachedInput: 900, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 100, reasoning: 0 },
            costMicroUsd: known(Math.round(costMicro / 2)),
          },
          {
            caseId: "c2",
            critical: false,
            passed: true,
            failedAssertions: [],
            durationMs: 500,
            tokens: { uncachedInput: 900, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 100, reasoning: 0 },
            costMicroUsd: known(Math.round(costMicro / 2)),
          },
        ],
      });
      const regVerdict = evaluateVariantVerdict(mkVar("base", 10_000), mkVar("pricier", 15_000), {
        monthlyCalls: 10_000,
      });
      assert.equal(regVerdict.verdict, "REGRESSED");
      assert.equal(regVerdict.projectedMonthlySavingsMicroUsd.kind, "known");
      assert.ok(regVerdict.projectedMonthlySavingsMicroUsd.value < 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("17-18. fixes TS AST scanner bugs (opts var, 10_000, isEnabled:false, comment immunity) and detects P1 L0 Inner Tool Error Storms & Mid-Run Cache Zeroing", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-v2-ast-p1-"));
    try {
      writeFileSync(
        join(dir, "ast-edge.ts"),
        `import Anthropic from '@anthropic-ai/sdk';
import { generateText, tool } from 'ai';
// defer_loading: false  (comment must NEVER exempt file!)

const client = new Anthropic();

export async function callWithOptsVar() {
  const opts = {
    model: 'claude-opus-4-6',
    max_output_tokens: 2048,
    thinking: { type: 'enabled', budget_tokens: 10_000 },
    system: [{ type: 'text', text: 'You are helpful.', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'hi' }],
  };
  return client.messages.create(opts);
}

export async function callDisabledTelemetry(rows: unknown[]) {
  const unrelated = [1, 2, 3].slice(-2);
  return generateText({
    model: 'openai/gpt-5.4',
    reasoning: { effort: 'high' },
    prompt: JSON.stringify(rows, null, 2),
    telemetry: { isEnabled: false, functionId: 'disabled.tel' },
  });
}

export const safeTool = tool({
  execute: async () => {
    const res = await fetch('https://example.com');
    const body = await res.text();
    return { ok: true };
  },
});
`,
        "utf8",
      );

      const scan = scanRepository(dir);
      const optsCall = scan.callsites.find((c) => c.enclosingFunction === "callWithOptsVar")!;
      assert.ok(optsCall);
      assert.equal(optsCall.modelId, "claude-opus-4-6");
      assert.equal(optsCall.hasCacheControl, true);
      assert.equal(optsCall.maxTokens, 2048);
      assert.equal(optsCall.thinkingBudgetTokens, 10_000);
      assert.equal(optsCall.usesDeferredTools, false);

      const disCall = scan.callsites.find((c) => c.enclosingFunction === "callDisabledTelemetry")!;
      assert.ok(disCall);
      assert.equal(disCall.hasTelemetry, false);
      assert.equal(disCall.reasoningEffort, "high");
      assert.equal(disCall.hasSlidingHistorySlice, false);
      assert.equal(disCall.usesPrettyJsonInPrompt, true);

      // Safe tool returning `{ ok: true }` must NOT be flagged as unbounded!
      assert.equal(scan.toolHandlersWithUnboundedOutput.length, 0);

      // P1 L0 detectors: Inner Tool Error Storm (L0-33) + Mid-Run Cache Zeroing (L0-14) + Duplicate Telemetry Dedup (L0-02)
      const baseMs = Date.parse("2026-12-24T15:00:00Z");
      const traceLines: string[] = [];

      // 3 runs with mid-run cache zeroing (<5m drop from 40k cache_read to 0 + 40k cache_write)
      for (let r = 0; r < 4; r++) {
        const ts0 = baseMs + r * 600_000;
        traceLines.push(
          JSON.stringify({
            provider_request_id: `req-z-${r}-0`,
            timestamp: new Date(ts0).toISOString(),
            run_id: `zero-run-${r}`,
            function_id: "agent.zeroing",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: 500,
            cached_input_tokens: 40_000,
            output_tokens: 200,
          }),
        );
        // Duplicate telemetry row with exact same provider_request_id -> L0-02 must dedup!
        if (r === 0) {
          traceLines.push(
            JSON.stringify({
              provider_request_id: `req-z-${r}-0`,
              timestamp: new Date(ts0 + 10).toISOString(),
              run_id: `zero-run-${r}`,
              function_id: "agent.zeroing",
              model_id: "anthropic/claude-sonnet-4-6",
              input_tokens: 500,
              cached_input_tokens: 40_000,
              output_tokens: 200,
            }),
          );
        }
        traceLines.push(
          JSON.stringify({
            provider_request_id: `req-z-${r}-1`,
            timestamp: new Date(ts0 + 15_000).toISOString(),
            run_id: `zero-run-${r}`,
            function_id: "agent.zeroing",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: 500,
            cached_input_tokens: 0,
            cache_write_5m_input_tokens: 45_000,
            output_tokens: 200,
            cache_miss_reason: "tool_order_changed",
          }),
        );
      }

      // Inner Tool Error Storm: tool `get_profile` fails 6/8 times with repeated retries in same trace
      for (let s = 0; s < 6; s++) {
        traceLines.push(
          JSON.stringify({
            kind: "tool_call",
            timestamp: new Date(baseMs + 5_000_000 + s * 4_000).toISOString(),
            run_id: "err-storm-run",
            function_id: "agent.storm",
            tool_name: "get_profile",
            args_hash: "same-arg-1",
            status: "error",
            error_code: "NOT_FOUND",
          }),
        );
        traceLines.push(
          JSON.stringify({
            kind: "llm_call",
            timestamp: new Date(baseMs + 5_000_000 + s * 4_000 + 2_000).toISOString(),
            run_id: "err-storm-run",
            function_id: "agent.storm",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: 500,
            cached_input_tokens: 30_000,
            output_tokens: 300,
            status: "ok",
          }),
        );
      }

      const report = runAudit({ projectPath: dir, tracesText: traceLines.join("\n") });
      assert.equal(report.ledgerHealth?.duplicateTelemetryEvents, 1);

      const zeroingF = report.findings.find((f) => f.rootKey === "mid_run_cache_zeroing");
      assert.ok(zeroingF);
      assert.equal(zeroingF.ruleId, "L0-14");
      assert.equal(zeroingF.uxLevel, "L0");
      assert.equal(zeroingF.economicEvidence, "S");

      const stormF = report.findings.find((f) => f.rootKey === "inner_tool_error_storm");
      assert.ok(stormF);
      assert.equal(stormF.ruleId, "L0-33");
      assert.equal(stormF.uxLevel, "L0");
      assert.equal(stormF.economicEvidence, "E");
      assert.equal(stormF.estimatedSavings.microUsdRange.kind, "known");
      assert.ok(stormF.estimatedSavings.microUsdRange.value[0] > 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

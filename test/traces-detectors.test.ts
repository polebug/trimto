import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAudit } from "../src/app/audit.js";
import { loadPriceCatalog } from "../src/core/pricing.js";
import { loadTraces, loadTracesFromText } from "../src/traces/index.js";

describe("Trace Importers & D1–D7 Correlated Detectors", () => {
  const catalog = loadPriceCatalog();

  it("imports OTel gen_ai.* JSON while deduplicating outer AI SDK wrapper spans", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-otel-"));
    try {
      const otelPath = join(dir, "otel.json");
      writeFileSync(
        otelPath,
        JSON.stringify({
          resourceSpans: [
            {
              resource: { attributes: [{ key: "service.name", value: { stringValue: "billing-api" } }] },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: "tr-1",
                      spanId: "outer",
                      name: "ai.streamText",
                      startTimeUnixNano: "1766500000000000000",
                      attributes: [
                        { key: "ai.telemetry.functionId", value: { stringValue: "billing.chat" } },
                        { key: "gen_ai.usage.input_tokens", value: { intValue: "10000" } },
                        { key: "gen_ai.usage.output_tokens", value: { intValue: "500" } },
                        { key: "gen_ai.response.model", value: { stringValue: "gpt-4o" } },
                      ],
                    },
                    {
                      traceId: "tr-1",
                      spanId: "inner",
                      parentSpanId: "outer",
                      name: "ai.streamText.doStream",
                      startTimeUnixNano: "1766500001000000000",
                      attributes: [
                        { key: "ai.telemetry.functionId", value: { stringValue: "billing.chat" } },
                        { key: "gen_ai.usage.input_tokens", value: { intValue: "10000" } },
                        { key: "gen_ai.usage.cache_read.input_tokens", value: { intValue: "6000" } },
                        { key: "gen_ai.usage.output_tokens", value: { intValue: "500" } },
                        { key: "gen_ai.response.model", value: { stringValue: "gpt-4o" } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
        "utf8",
      );
      const loaded = loadTraces(otelPath, catalog);
      assert.equal(loaded.format, "otel");
      assert.equal(loaded.llmEvents.length, 1);
      assert.equal(loaded.llmEvents[0].inputTokens, 4000);
      assert.equal(loaded.llmEvents[0].cacheReadTokens, 6000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("imports CSV, Langfuse, and PostHog $ai_generation exports accurately", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-formats-"));
    try {
      const csvPath = join(dir, "usage.csv");
      writeFileSync(
        csvPath,
        `occurred_at,function_id,model_id,input_tokens,cached_input_tokens,output_tokens,cost_usd,outcome
2026-12-20T10:00:00Z,support.chat,openai/gpt-5,10000,7000,500,0.025,ok
`,
        "utf8",
      );
      const csvRes = loadTraces(csvPath, catalog);
      assert.equal(csvRes.format, "csv");
      assert.equal(csvRes.llmEvents.length, 1);
      assert.equal(csvRes.llmEvents[0].reportedCostUsd, 0.025);

      const phPath = join(dir, "posthog.jsonl");
      writeFileSync(
        phPath,
        `${JSON.stringify({
          event: "$ai_generation",
          timestamp: "2026-12-21T10:00:00Z",
          properties: {
            $ai_model: "gpt-4o",
            $ai_input_tokens: 4000,
            $ai_output_tokens: 200,
            $ai_total_cost_usd: 0.012,
            $ai_trace_id: "ph-1",
            $ai_span_name: "triage.label",
          },
        })}\n`,
        "utf8",
      );
      const phRes = loadTraces(phPath, catalog);
      assert.equal(phRes.format, "posthog");
      assert.equal(phRes.llmEvents.length, 1);
      assert.equal(phRes.llmEvents[0].functionId, "triage.label");

      // Raw pasted log text (CSV & JSONL) works identically without a file path
      const pastedCsv = loadTracesFromText(
        `occurred_at,function_id,model_id,input_tokens,cached_input_tokens,output_tokens,cost_usd,outcome\n2026-12-20T10:00:00Z,support.chat,openai/gpt-5,10000,7000,500,0.025,ok\n`,
        catalog,
      );
      assert.equal(pastedCsv.format, "csv");
      assert.equal(pastedCsv.llmEvents.length, 1);
      assert.equal(pastedCsv.llmEvents[0].reportedCostUsd, 0.025);

      const pastedAudit = runAudit({
        projectPath: dir,
        tracesText: `${JSON.stringify({
          occurred_at: "2026-12-20T10:00:00Z",
          function_id: "support.chat",
          model_id: "gpt-4o",
          input_tokens: 4000,
          output_tokens: 200,
          cost_usd: 0.012,
        })}\n`,
      });
      assert.equal(pastedAudit.mode, "full");
      assert.equal(pastedAudit.overall.calls, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("respects false-positive guards (deferred tools, batched loops, tail-only dynamic prompt)", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-fp-guard-"));
    try {
      const toolsList = Array.from({ length: 22 }, (_, i) => `tool_${i}: fn`).join(", ");
      writeFileSync(
        join(dir, "clean-agent.ts"),
        `import { generateText, toolSearch } from 'ai';
export async function translateBatches(batches: string[][], fn: unknown, tenantId: string) {
  const find_tools = toolSearch();
  const sys = \`${"Always return concise valid JSON.\n".repeat(40)}
Tenant context: \${tenantId}\`;
  for (const batch of batches) {
    await generateText({
      model: 'anthropic/claude-haiku-4-5',
      system: sys,
      prompt: batch.join('\\n'),
      maxSteps: 6,
      tools: { find_tools, ${toolsList} },
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      telemetry: { functionId: 'translate.clean' },
    });
  }
}
`,
        "utf8",
      );
      const report = runAudit({ projectPath: dir });
      const keys = new Set(report.findings.map((f) => f.rootKey));
      assert.equal(keys.has("volatile_prefix_cache_killer"), false);
      assert.equal(keys.has("missing_anthropic_cache_control"), false);
      assert.equal(keys.has("eager_tool_schema_bloat"), false);
      assert.equal(keys.has("unbatched_loop_llm_calls"), false);
      assert.equal(keys.has("uninstrumented_callsites"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("suppresses stale flagship model alerts when latest 48h traffic already migrated to mid-tier", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-recency-"));
    try {
      const lines: string[] = [];
      // 40 historical calls on flagship opus 5-10 days ago ($1.50 each = $60)
      for (let i = 0; i < 40; i++) {
        lines.push(
          JSON.stringify({
            timestamp: new Date(Date.parse("2026-12-12T10:00:00Z") + i * 3_600_000).toISOString(),
            function_id: "chat.main",
            model_id: "claude-opus-4-5",
            input_tokens: 50_000,
            output_tokens: 400,
            cost_usd: 1.5,
          }),
        );
      }
      // 30 recent calls in latest 48h already migrated 100% to mid-tier sonnet
      for (let i = 0; i < 30; i++) {
        lines.push(
          JSON.stringify({
            timestamp: new Date(Date.parse("2026-12-24T10:00:00Z") + i * 1_800_000).toISOString(),
            function_id: "chat.main",
            model_id: "claude-sonnet-4-5",
            input_tokens: 50_000,
            output_tokens: 400,
            cost_usd: 0.4,
          }),
        );
      }
      const tracePath = join(dir, "traces.jsonl");
      writeFileSync(tracePath, `${lines.join("\n")}\n`, "utf8");
      const report = runAudit({ projectPath: dir, tracesPath: tracePath });
      const flagshipFindings = report.findings.filter(
        (f) => f.rootKey === "flagship_model_overprovisioning" && f.featureKey === "chat.main",
      );
      assert.equal(flagshipFindings.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

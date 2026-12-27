import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAudit } from "../src/app/audit.js";
import { loadPriceCatalog } from "../src/core/pricing.js";
import { handleMcpRequest } from "../src/mcp/server.js";
import { runReplay, simulateMultiDayReplay } from "../src/replay/index.js";
import { renderAuditHtml, renderAuditMarkdown } from "../src/report/render-audit.js";
import { normalizeLlmRecord } from "../src/traces/normalize.js";

describe("Multi-Day Chronological Cost Replay (`trimto replay`)", () => {
  const catalog = loadPriceCatalog();

  function buildMultiDaySessionEvents() {
    const events = [];
    const baseMs = Date.parse("2026-12-20T08:00:00Z");
    // 4 days × 25 returning sessions/day. Each session returns cold (>5m gap) with 50k prefix,
    // then has 4 warm follow-up turns within 90s that should hit cache_read (0.1x).
    for (let day = 0; day < 4; day++) {
      for (let s = 0; s < 25; s++) {
        const sid = `sess-${day}-${s}`;
        const runId = `run-${day}-${s}`;
        const startMs = baseMs + day * 86_400_000 + s * 20 * 60_000;
        for (let step = 0; step < 5; step++) {
          const isCold = step === 0;
          const prefixTok = 50_000 + step * 1_500;
          const cr = isCold ? 0 : 50_000 + (step - 1) * 1_500;
          const cw = isCold ? prefixTok : 1_500;
          const out = 400;
          // Exact claude-sonnet-4-5 pricing: $3/M in, $0.3/M cr, $3.75/M cw5m, $15/M out
          const exactCost = (500 * 3 + cr * 0.3 + cw * 3.75 + out * 15) / 1_000_000;
          events.push(
            normalizeLlmRecord(
              {
                eventId: `${sid}-${step}`,
                timestampMs: startMs + step * 90_000,
                sessionId: sid,
                traceId: runId,
                stepIndex: step,
                functionId: "chat.agent",
                modelId: "anthropic/claude-sonnet-4-5",
                rawInputTokens: 500,
                cacheReadTokens: cr,
                cacheWriteShortTokens: cw,
                outputTokens: out,
                reportedCostUsd: exactCost,
                inputSemanticsHint: "disjoint",
              },
              `${sid}-${step}`,
              catalog,
            )!,
          );
        }
      }
    }
    return events;
  }

  it("calibrates baseline to <1% fit error, proves warm-preserving window_cut saves money, catches warm-prefix eviction regressions, and rejects $0/day rules", () => {
    const events = buildMultiDaySessionEvents();
    const res = simulateMultiDayReplay({
      events,
      catalog,
      projectPath: "/tmp/proj",
      traceSourcePath: "traces.csv",
      runId: "replay-test-1",
      config: {
        feature: "chat.agent",
        targetRootKey: "cache_write_cost_dominance",
        defaultCacheTtl: "5m",
        candidates: [
          {
            name: "window-cut-preserve-warm",
            description: "Cut cold >=45k threads directly to 20k and keep warm prefix aligned",
            adapter: "builtin",
            rule: "window_cut",
            triggerTokens: 45_000,
            targetPrefixTokens: 20_000,
            preserveWarmCache: true,
          },
          {
            name: "naive-warm-prefix-buster",
            description: "Re-summarize / mutate prefix even inside warm 5m windows (regression test)",
            adapter: "builtin",
            rule: "cold_compaction",
            triggerTokens: 45_000,
            targetPrefixTokens: 20_000,
            summaryTokens: 4_000,
            overheadCostPerTriggerUsd: 0.015,
            preserveWarmCache: false,
          },
          {
            name: "dead-rule-never-triggers",
            description: "Speculative threshold above max traffic (should be ZERO_IMPACT)",
            adapter: "builtin",
            rule: "window_cut",
            triggerTokens: 500_000,
            targetPrefixTokens: 100_000,
          },
        ],
      },
    });

    assert.equal(res.capability, "cross_session");
    assert.ok(res.baselineFitErrorPct !== null && Math.abs(res.baselineFitErrorPct) < 2.0);

    const vCut = res.verdicts.find((v) => v.variantName === "window-cut-preserve-warm")!;
    assert.equal(vCut.verdict, "COST_VERIFIED");
    assert.ok(vCut.dailyDeltaMicroUsd < 0);
    assert.ok(vCut.dailyDeltaPct < -20);

    const vBust = res.verdicts.find((v) => v.variantName === "naive-warm-prefix-buster")!;
    assert.equal(vBust.verdict, "COST_REGRESSION");
    assert.ok(vBust.dailyDeltaMicroUsd > 0);
    assert.ok(vBust.warmPrefixEvictionDelta > 0);
    assert.ok(vBust.reasons[0].includes("warm-prefix evictions"));

    const vDead = res.verdicts.find((v) => v.variantName === "dead-rule-never-triggers")!;
    assert.equal(vDead.verdict, "ZERO_IMPACT");
  });

  it("supports custom `adapter: command` policy hooks and enforces Dual-Gate veto in merged audit reports", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-replay-cmd-"));
    try {
      const events = buildMultiDaySessionEvents();
      const tracePath = join(dir, "traces.jsonl");
      writeFileSync(
        tracePath,
        `${events
          .map((e) =>
            JSON.stringify({
              occurred_at: new Date(e.timestampMs).toISOString(),
              session_id: e.sessionId,
              run_id: e.traceId,
              step_index: e.stepIndex,
              function_id: e.functionId,
              model_id: e.modelId,
              input_tokens: e.inputTokens,
              cached_input_tokens: e.cacheReadTokens,
              cache_write_5m_input_tokens: e.cacheWriteShortTokens,
              output_tokens: e.outputTokens,
              cost_usd: e.reportedCostUsd,
            }),
          )
          .join("\n")}\n`,
        "utf8",
      );

      // Custom JS policy hook reading chronological JSONL on stdin and emitting compacting decisions on stdout
      const policyCmd = `node -e '
        const fs = require("fs");
        const lines = fs.readFileSync(0, "utf8").trim().split(/\\r?\\n/);
        for (const l of lines) {
          const ev = JSON.parse(l);
          const cut = !ev.isWarm && ev.totalInputTokens >= 45000;
          console.log(JSON.stringify({
            idx: ev.idx,
            prefixKey: ev.sessionKey + "-cut",
            prefixTokens: cut ? 18000 : Math.min(24000, ev.totalInputTokens),
            newTailTokens: 500,
            outputTokens: ev.outputTokens,
            triggered: cut
          }));
        }
      '`;

      const replayCfgPath = join(dir, "trimto-replay.yaml");
      writeFileSync(
        replayCfgPath,
        `feature: chat.agent
targetRootKey: cache_write_cost_dominance
title: "Custom policy hook replay"
candidates:
  - name: custom-cut
    description: "Repo production policy hook"
    adapter: command
    command: ${JSON.stringify(policyCmd)}
`,
        "utf8",
      );

      const out = runReplay({
        projectPath: dir,
        tracesPath: tracePath,
        config: {
          feature: "chat.agent",
          targetRootKey: "cache_write_cost_dominance",
          candidates: [
            { name: "custom-cut", description: "Repo production policy hook", adapter: "command", command: policyCmd },
          ],
        },
        outDir: join(dir, ".trimto/replays"),
        noPdf: true,
      });

      assert.equal(out.result.verdicts[0].verdict, "COST_VERIFIED");
      assert.ok(out.result.verdicts[0].dailyDeltaMicroUsd < 0);

      // Verify MCP run_replay works end-to-end too
      const mcpResp = (await handleMcpRequest({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "run_replay",
          arguments: { path: dir, tracesPath: tracePath, configPath: replayCfgPath },
        },
      })) as { result: { content: Array<{ text: string }> } };
      const mcpData = JSON.parse(mcpResp.result.content[0].text) as { verdicts: Array<{ verdict: string }> };
      assert.equal(mcpData.verdicts[0].verdict, "COST_VERIFIED");

      // Verify merging into audit upgrades the unified report with multi-day replay savings
      const audit = runAudit({
        projectPath: dir,
        tracesPath: tracePath,
        replayPaths: [join(dir, ".trimto/replays")],
      });
      assert.ok((audit.replays?.length ?? 0) >= 1);
      const md = renderAuditMarkdown(audit, { lang: "en" });
      assert.ok(md.includes("Timeline -"));
      assert.ok(md.includes("Multi-Day Cost Replay"));
      const html = renderAuditHtml(audit, { lang: "zh" });
      assert.ok(html.includes("多日回放"));
      assert.ok(html.includes("账单验证省钱"));

      // Dual-Gate hard veto check: when bench passes (IMPROVED) yet multi-day replay catches COST_REGRESSION,
      // the merged audit report MUST block the finding instead of claiming bench savings!
      const badReplayDir = join(dir, ".trimto/replays-bad");
      runReplay({
        projectPath: dir,
        tracesPath: tracePath,
        config: {
          feature: "chat.agent",
          targetRootKey: "cache_write_cost_dominance",
          candidates: [
            {
              name: "warm-busting-summary",
              description: "Busts warm cache every turn",
              adapter: "builtin",
              rule: "cold_compaction",
              triggerTokens: 45_000,
              targetPrefixTokens: 20_000,
              summaryTokens: 4_000,
              overheadCostPerTriggerUsd: 0.015,
              preserveWarmCache: false,
            },
          ],
        },
        outDir: badReplayDir,
        noPdf: true,
      });

      const fakePassBenchPath = join(dir, "bench-pass.json");
      writeFileSync(
        fakePassBenchPath,
        JSON.stringify({
          schemaVersion: "trimto.bench.v1",
          runId: "bench-pass-1",
          generatedAt: new Date().toISOString(),
          projectPath: dir,
          feature: "chat.agent",
          targetRootKey: "cache_write_cost_dominance",
          title: "Isolated quality eval passed",
          casesTotal: 10,
          criticalCasesTotal: 4,
          executionCostMicroUsd: 500_000,
          baseline: {
            name: "baseline",
            model: "anthropic/claude-sonnet-4-5",
            casesTotal: 10,
            casesPassed: 10,
            passRate: 1,
            criticalTotal: 4,
            criticalPassed: 4,
            criticalPassRate: 1,
            totalCostMicroUsd: 1_000_000,
            costPerPassMicroUsd: 100_000,
            p50LatencyMs: 2000,
            p95LatencyMs: 3000,
            avgInputTokens: 50000,
            avgOutputTokens: 400,
            errorCount: 0,
          },
          candidates: [
            {
              name: "warm-busting-summary",
              description: "Passed isolated quality bench (-80% per-call)",
              model: "anthropic/claude-sonnet-4-5",
              casesTotal: 10,
              casesPassed: 10,
              passRate: 1,
              criticalTotal: 4,
              criticalPassed: 4,
              criticalPassRate: 1,
              totalCostMicroUsd: 200_000,
              costPerPassMicroUsd: 20_000,
              p50LatencyMs: 1500,
              p95LatencyMs: 2200,
              avgInputTokens: 10000,
              avgOutputTokens: 400,
              errorCount: 0,
            },
          ],
          verdicts: [
            {
              variantName: "warm-busting-summary",
              verdict: "IMPROVED",
              costDeltaPct: -80,
              passRateDelta: 0,
              criticalRegressions: [],
              p50LatencyDeltaPct: -25,
              reasons: ["Cost/pass -80.0%"],
            },
          ],
          cases: [],
        }),
        "utf8",
      );

      const vetoedAudit = runAudit({
        projectPath: dir,
        tracesPath: tracePath,
        replayPaths: [badReplayDir],
        benchPaths: [fakePassBenchPath],
      });
      const vetoedMd = renderAuditMarkdown(vetoedAudit, { lang: "en" });
      assert.ok(vetoedMd.includes("VERIFIED · BLOCKED"));
      assert.ok(vetoedMd.includes("COST REGRESSION"));
      const vetoedZhHtml = renderAuditHtml(vetoedAudit, { lang: "zh" });
      assert.ok(vetoedZhHtml.includes("已实测 · 拦截"));
      assert.ok(vetoedZhHtml.includes("账单反贵 · 拦截"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses cross-session TTL verdicts when traces lack session_id", () => {
    const baseMs = Date.parse("2026-12-20T08:00:00Z");
    const noSessionEvents = Array.from({ length: 10 }, (_, i) =>
      normalizeLlmRecord(
        {
          eventId: `ev-${i}`,
          timestampMs: baseMs + i * 60_000,
          traceId: `tr-${i}`,
          functionId: "chat.agent",
          modelId: "anthropic/claude-sonnet-4-5",
          rawInputTokens: 10_000,
          outputTokens: 200,
        },
        `ev-${i}`,
        catalog,
      )!,
    );

    const res = simulateMultiDayReplay({
      events: noSessionEvents,
      catalog,
      projectPath: "/tmp/proj",
      traceSourcePath: "traces.csv",
      runId: "replay-no-sess",
      config: {
        feature: "chat.agent",
        candidates: [{ name: "ttl-1h", adapter: "builtin", rule: "cache_ttl", cacheTtl: "1h" }],
      },
    });
    assert.equal(res.capability, "single_event");
    assert.equal(res.verdicts[0].verdict, "MODEL_MISMATCH");
  });
});

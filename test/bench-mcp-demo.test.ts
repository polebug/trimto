import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { evaluateAssertions } from "../src/bench/assertions.js";
import { runBench } from "../src/bench/orchestrator.js";
import { setupHostIntegrations } from "../src/cli/setup-host.js";
import {
  type BenchCase,
  type BenchConfig,
  type BenchProductionCalibration,
  type BenchVariantSummary,
  known,
} from "../src/core/types.js";
import { evaluateVariantVerdict } from "../src/core/verdict.js";
import { runBuiltInDemo } from "../src/demo/index.js";
import { handleMcpRequest } from "../src/mcp/server.js";
import { renderAuditHtml, renderAuditMarkdown } from "../src/report/render-audit.js";

describe("Bench Verdict, Assertions, MCP Server, Host Setup & Demo", () => {
  it("enforces critical-case hard veto even when candidate is 90% cheaper", () => {
    const mkSummary = (
      name: string,
      costMicro: number,
      critPass: boolean,
    ): BenchVariantSummary => ({
      name,
      modelLabel: name,
      passed: critPass ? 2 : 1,
      total: 2,
      passRate: critPass ? 1 : 0.5,
      criticalPassed: critPass ? 1 : 0,
      criticalTotal: 1,
      totalTokens: 2000,
      totalCostMicroUsd: known(costMicro),
      costPerPassedMicroUsd: known(critPass ? Math.round(costMicro / 2) : costMicro),
      p50Ms: 500,
      p95Ms: 800,
      outcomes: [
        {
          caseId: "crit-1",
          critical: true,
          passed: critPass,
          failedAssertions: critPass ? [] : ["schema failed"],
          durationMs: 500,
          tokens: { uncachedInput: 900, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 100, reasoning: 0 },
          costMicroUsd: known(Math.round(costMicro / 2)),
        },
        {
          caseId: "std-2",
          critical: false,
          passed: true,
          failedAssertions: [],
          durationMs: 500,
          tokens: { uncachedInput: 900, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 100, reasoning: 0 },
          costMicroUsd: known(Math.round(costMicro / 2)),
        },
      ],
    });

    const base = mkSummary("baseline", 10_000, true);
    const cheapGood = mkSummary("mid-tier", 2_000, true);
    const cheapBadCrit = mkSummary("too-weak", 1_000, false);

    const vGood = evaluateVariantVerdict(base, cheapGood, { monthlyCalls: 100_000 });
    assert.equal(vGood.verdict, "IMPROVED");
    assert.equal(vGood.projectedMonthlySavingsMicroUsd.kind, "known");

    const vBad = evaluateVariantVerdict(base, cheapBadCrit, { monthlyCalls: 100_000 });
    assert.equal(vBad.verdict, "REGRESSED");
    assert.ok(vBad.reasons[0].includes("hard veto"));
    assert.ok(vGood.calibrationFlags?.includes("UNANCHORED"));
  });

  it("calibrates stress-skewed cold-cache compaction bench against real production spend without exaggerating savings", () => {
    // Simulate a stress-case bench (3.3x heavier than prod avg, 0% cache hit, -96% cold reduction)
    const mkSummary = (
      name: string,
      inTok: number,
      outTok: number,
      costMicroPerCase: number,
      overheadMicro = 0,
    ): BenchVariantSummary => ({
      name,
      description: name === "rolling-summary" ? "Rolling summary compaction" : "Baseline",
      modelLabel: "anthropic/claude-sonnet-4-5",
      passed: 10,
      total: 10,
      passRate: 1,
      criticalPassed: 5,
      criticalTotal: 5,
      totalTokens: (inTok + outTok) * 10,
      totalCostMicroUsd: known((costMicroPerCase + overheadMicro) * 10),
      costPerPassedMicroUsd: known(costMicroPerCase + overheadMicro),
      p50Ms: 900,
      p95Ms: 1200,
      outcomes: Array.from({ length: 10 }, (_, i) => ({
        caseId: `c-${i + 1}`,
        critical: i < 5,
        passed: true,
        failedAssertions: [],
        durationMs: 900,
        tokens: { uncachedInput: inTok, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: outTok, reasoning: 0 },
        costMicroUsd: known(costMicroPerCase + overheadMicro),
        ...(overheadMicro > 0 ? { overheadCostMicroUsd: overheadMicro } : {}),
      })),
    });

    const base = mkSummary("baseline", 30_000, 400, 100_000); // $0.10/case (stress fixture)
    const candNoOverhead = mkSummary("rolling-summary", 1_200, 400, 4_000); // -96% raw cold bench!
    const candWithOverhead = mkSummary("rolling-summary", 1_200, 400, 4_000, 6_000); // includes $0.006 summarizer cost

    // Production reality: $3,000/mo affected slice, $0.03/call prod avg, 65% warm cache hit, 25% output cost share
    const prodCal: BenchProductionCalibration = {
      source: "traces",
      volumeUnit: "calls",
      prodMonthlyFeatureSpendMicroUsd: 6_000_000_000,
      affectedMonthlySpendMicroUsd: 3_000_000_000,
      eligibleShare: 0.5,
      prodMonthlyVolume: 200_000,
      prodAvgCostPerUnitMicroUsd: 30_000,
      prodCacheHitRate: 0.65,
      prodCostWeights: { uncachedInput: 0.15, cacheRead: 0.25, cacheWrite: 0.35, output: 0.25, other: 0 },
      anchorBasis: "Cold-history cache-write slice",
    };

    const vd = evaluateVariantVerdict(base, candNoOverhead, {
      monthlyCalls: 200_000,
      targetRootKey: "cold_history_cache_write",
      calibration: prodCal,
    });
    assert.equal(vd.verdict, "IMPROVED");
    assert.ok(vd.calibratedMonthly);
    // Naive $0.096 * 200k would hallucinate $19,200/mo! Calibrated must stay strictly below affected $3,000/mo AND dampened well below 96%!
    assert.ok(vd.calibratedMonthly.savingsRangeMicroUsd[1] < 2_000_000_000);
    assert.ok(vd.calibratedMonthly.savingsRangeMicroUsd[0] < vd.calibratedMonthly.savingsRangeMicroUsd[1]);
    assert.ok(vd.calibratedMonthly.effectiveReductionPctRange[1] < 65);
    assert.ok(vd.calibratedMonthly.flags.includes("SAMPLE_SKEW"));
    assert.ok(vd.calibratedMonthly.flags.includes("COLD_CACHE_BIAS"));
    assert.ok(vd.calibratedMonthly.flags.includes("UNACCOUNTED_OVERHEAD"));

    // Reporting actual overhead removes the UNACCOUNTED_OVERHEAD flag
    const vdOv = evaluateVariantVerdict(base, candWithOverhead, {
      monthlyCalls: 200_000,
      targetRootKey: "cold_history_cache_write",
      calibration: prodCal,
    });
    assert.equal(vdOv.calibratedMonthly?.flags.includes("UNACCOUNTED_OVERHEAD"), false);
  });

  it("evaluates JSON schema, tool_called, and max_output_tokens assertions and runs command adapter bench", async () => {
    const check = evaluateAssertions(
      [
        { kind: "json_valid" },
        { kind: "json_schema", schema: { type: "object", required: ["priority"], properties: { priority: { enum: ["p0", "p1"] } } } },
        { kind: "tool_called", value: "lookup_order" },
        { kind: "max_output_tokens", value: 200 },
      ],
      { text: '{"priority":"p0"}', toolCalls: ["lookup_order"], outputTokens: 80 },
    );
    assert.equal(check.passed, true);

    const dir = mkdtempSync(join(tmpdir(), "trimto-bench-cmd-"));
    try {
      const cmdScript = `node -e '
        let buf = "";
        process.stdin.on("data", c => buf += c);
        process.stdin.on("end", () => {
          const req = JSON.parse(buf);
          const cheap = req.variant === "fast";
          console.log(JSON.stringify({
            output: { ok: true, priority: "p0" },
            model: cheap ? "gpt-4o-mini" : "gpt-4o",
            usage: { inputTokens: 1000, outputTokens: 50 },
            costUsd: cheap ? 0.0003 : 0.003
          }));
        });
      '`;
      const config: BenchConfig = {
        feature: "triage",
        monthlyCalls: 10_000,
        budgetUsd: 1.0,
        baseline: { name: "base", adapter: "command", command: cmdScript, model: "gpt-4o" },
        candidates: [{ name: "fast", adapter: "command", command: cmdScript, model: "gpt-4o-mini" }],
      };
      const cases: BenchCase[] = [
        {
          id: "c1",
          critical: true,
          input: { text: "urgent" },
          assertions: [{ kind: "json_schema", schema: { type: "object", required: ["ok", "priority"] } }],
        },
      ];
      const out = await runBench({ projectPath: dir, config, cases, outDir: join(dir, "runs"), noPdf: true });
      assert.equal(out.result.verdicts[0].verdict, "IMPROVED");
      assert.ok(out.mdPath && existsSync(out.mdPath));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves MCP tools/list and scan_repo + installs 3-client host skills cleanly", async () => {
    const initResp = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.ok(initResp && "result" in initResp);

    const listResp = (await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    const names = listResp.result.tools.map((t) => t.name);
    assert.ok(names.includes("scan_repo"));
    assert.ok(names.includes("discover_log_sources"));
    assert.ok(names.includes("audit_with_traces"));
    assert.ok(names.includes("inspect_callsite"));
    assert.ok(names.includes("run_replay"));
    assert.ok(names.includes("run_bench"));
    assert.ok(names.includes("check_code_diff"));
    assert.ok(names.includes("compare_traces"));

    const dir = mkdtempSync(join(tmpdir(), "trimto-host-"));
    try {
      writeFileSync(
        join(dir, "app.ts"),
        `import { generateText } from 'ai'; export const go = () => generateText({ model: 'gpt-4o', prompt: 'hi' });`,
        "utf8",
      );
      const scanResp = (await handleMcpRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "scan_repo", arguments: { path: dir } },
      })) as { result: { content: Array<{ text: string }> } };
      const payload = JSON.parse(scanResp.result.content[0].text) as {
        callsiteCount: number;
        nextAction: string;
      };
      assert.equal(payload.callsiteCount, 1);
      assert.equal(payload.nextAction, "ASK_USER_FOR_TRACES_OR_STATIC_FALLBACK");

      const pastedAuditResp = (await handleMcpRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "audit_with_traces",
          arguments: {
            path: dir,
            tracesText:
              "occurred_at,function_id,model_id,input_tokens,output_tokens,cost_usd\n2026-12-20T10:00:00Z,demo.chat,gpt-4o,2000,100,0.006\n",
          },
        },
      })) as { result: { content: Array<{ text: string }> } };
      const pastedPayload = JSON.parse(pastedAuditResp.result.content[0].text) as {
        mode: string;
        overall: { calls: number };
      };
      assert.equal(pastedPayload.mode, "full");
      assert.equal(pastedPayload.overall.calls, 1);

      const installed = setupHostIntegrations({ projectPath: dir, clients: ["claude", "codex", "agy"], scope: "project" });
      assert.equal(installed.installedSkills.length, 3);
      assert.ok(installed.mcpCliCommands.length >= 2);
      for (const s of installed.installedSkills) assert.equal(existsSync(s.path), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs built-in demo offline with multi-language findings, merged verifications, and redacted unified output", async () => {
    const { audit, bench } = await runBuiltInDemo();
    assert.equal(audit.mode, "full");
    assert.ok(audit.scan.callsites.length >= 3);
    assert.ok(audit.scan.logSources.length >= 1);
    assert.ok(audit.findings.length >= 4);
    assert.equal(audit.verifications?.length, 1);

    const md = renderAuditMarkdown(audit, { lang: "en", share: true });
    assert.ok(md.includes("## 1. Spend Overview"));
    assert.ok(md.includes("## 2. Optimization Summary"));
    assert.ok(md.includes("VERIFIED · SHIP"));
    assert.ok(md.includes("UNVERIFIED"));
    assert.ok(md.includes("NO REPLAY"));
    assert.ok(md.includes("(4) Replay Verification Results"));
    assert.ok(md.includes("After Fix"));
    assert.ok(md.includes("Pre-rollout verification"));
    assert.equal(md.includes("support-copilot.ts"), false); // Redacted by --share!
    assert.equal(md.includes("classify_tickets"), false); // Merged bench feature also redacted!
    assert.ok(audit.verifications?.[0] && audit.byFeature[audit.verifications[0].feature]); // Consistent feature-N ID across audit & bench!

    const html = renderAuditHtml(audit, { lang: "zh", share: true });
    assert.ok(html.includes("2. 全部优化项与验证结论"));
    assert.ok(html.includes("已实测 · 可行"));
    assert.ok(html.includes("待实测"));
    assert.ok(html.includes("无需回放"));
    assert.ok(html.includes("(4) 实测回放验收"));
    assert.ok(html.includes("逐用例验收矩阵"));
    assert.equal(html.includes("billing-outage-critical"), false); // Case ID redacted by --share!

    const midVerdict = bench.verdicts.find((v) => v.variantName === "mid-tier");
    const weakVerdict = bench.verdicts.find((v) => v.variantName === "nano-too-weak");
    assert.equal(midVerdict?.verdict, "IMPROVED");
    assert.equal(weakVerdict?.verdict, "REGRESSED");

    // Verify L0-32 terminal retries keep 100% exact counterfactual savings without L0-38 shaving them in half
    const l032 = audit.findings.find((f) => f.ruleId === "L0-32");
    assert.ok(l032 && l032.currentSpendMicroUsd.kind === "known" && l032.estimatedSavings.microUsdRange.kind === "known");
    assert.equal(l032.estimatedSavings.microUsdRange.value[0], l032.currentSpendMicroUsd.value);
  });
});

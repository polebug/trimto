import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCodeCheck, shouldFailCodeCheck, renderCodeCheckMarkdown } from "../src/check/index.js";
import { runCompare } from "../src/compare/index.js";
import { loadPriceCatalog } from "../src/core/pricing.js";
import { handleMcpRequest } from "../src/mcp/server.js";
import { runReplay } from "../src/replay/index.js";
import { renderCompareHtml, renderCompareMarkdown } from "../src/report/render-compare.js";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

describe("Full-Lifecycle Closure (`trimto check`, `prefixHash` replay, `trimto compare`)", () => {
  it("detects new static regressions, pricier model shifts, and resolved fixes via `trimto check` and MCP `check_code_diff`", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-check-test-"));
    try {
      git(dir, ["init"]);
      const agentPath = join(dir, "agent.ts");

      // Baseline commit: clean mid-tier model + bounded maxSteps, PLUS one unbounded inline JSON.stringify issue
      writeFileSync(
        agentPath,
        `import { generateText } from "ai";
export async function runSupport(rows: unknown[]) {
  return generateText({
    model: "anthropic/claude-sonnet-4-5",
    system: "You are a helpful support agent.",
    prompt: \`Analyze: \${JSON.stringify(rows)}\`,
    maxSteps: 8,
    experimental_telemetry: { isEnabled: true, functionId: "support.chat" },
  });
}
`,
        "utf8",
      );
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-m", "init"]);

      // Regression edit: upgrade to pricier flagship Opus + inject volatile timestamp in prompt prefix + uncap maxSteps
      writeFileSync(
        agentPath,
        `import { generateText } from "ai";
export async function runSupport(rows: unknown[]) {
  const payload = JSON.stringify(rows);
  return generateText({
    model: "anthropic/claude-opus-4-6",
    system: \`Current time: \${new Date().toISOString()}\\nYou are a helpful support agent.\`,
    prompt: payload,
    tools: { search: {}, lookup: {} },
    experimental_telemetry: { isEnabled: true, functionId: "support.chat" },
  });
}
`,
        "utf8",
      );

      const regRes = runCodeCheck({ projectPath: dir, baseRef: "HEAD" });
      assert.equal(regRes.verdict, "REGRESSION");
      assert.ok(regRes.regressions.length >= 1);
      assert.ok(regRes.modelShifts.some((m) => m.direction === "pricier" && (m.costMultiplier ?? 0) >= 1.5));
      assert.equal(shouldFailCodeCheck(regRes, "high"), true);
      const md = renderCodeCheckMarkdown(regRes, "zh");
      assert.ok(md.includes("新引入的成本风险"));
      assert.ok(md.includes("模型切换"));

      // Verify MCP check_code_diff returns matching result
      const mcpResp = (await handleMcpRequest({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "check_code_diff", arguments: { path: dir, baseRef: "HEAD" } },
      })) as { result: { content: Array<{ text: string }> } };
      const mcpData = JSON.parse(mcpResp.result.content[0].text) as { verdict: string };
      assert.equal(mcpData.verdict, "REGRESSION");

      // Fix edit: remove unbounded JSON.stringify + keep sonnet + bounded maxSteps
      writeFileSync(
        agentPath,
        `import { generateText } from "ai";
export async function runSupport(summary: string) {
  return generateText({
    model: "anthropic/claude-sonnet-4-5",
    system: "You are a helpful support agent.",
    prompt: summary,
    maxSteps: 8,
    experimental_telemetry: { isEnabled: true, functionId: "support.chat" },
  });
}
`,
        "utf8",
      );

      const passRes = runCodeCheck({ projectPath: dir, baseRef: "HEAD" });
      assert.equal(passRes.verdict, "PASS");
      assert.equal(passRes.regressions.length, 0);
      assert.ok(passRes.resolved.length >= 1);
      assert.equal(shouldFailCodeCheck(passRes, "high"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches byte-level warm-prefix mutations in real modified code via `prefixText` / `prefixHash` in `trimto replay`", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-prefixhash-"));
    try {
      const baseMs = Date.parse("2026-12-20T10:00:00Z");
      const rows: string[] = [];
      for (let s = 0; s < 10; s++) {
        for (let step = 0; step < 4; step++) {
          const isCold = step === 0;
          const cr = isCold ? 0 : 40_000;
          const cw = isCold ? 40_000 : 1_000;
          const cost = (200 * 3 + cr * 0.3 + cw * 3.75 + 200 * 15) / 1e6;
          rows.push(
            JSON.stringify({
              occurred_at: new Date(baseMs + s * 30 * 60_000 + step * 30_000).toISOString(),
              session_id: `u-${s}`,
              run_id: `r-${s}`,
              step_index: step,
              function_id: "chat.main",
              model_id: "anthropic/claude-sonnet-4-5",
              input_tokens: 200,
              cached_input_tokens: cr,
              cache_write_5m_input_tokens: cw,
              output_tokens: 200,
              cost_usd: cost,
            }),
          );
        }
      }
      const tracePath = join(dir, "traces.jsonl");
      writeFileSync(tracePath, `${rows.join("\n")}\n`, "utf8");

      // Candidate code accidentally interpolates current timestamp into prefixText on every turn!
      const unstableCodeCmd = `node -e '
        const fs = require("fs");
        for (const l of fs.readFileSync(0, "utf8").trim().split(/\\r?\\n/)) {
          const ev = JSON.parse(l);
          console.log(JSON.stringify({
            idx: ev.idx,
            prefixText: "system prompt ts=" + ev.timestampMs,
            prefixTokens: 35000,
            newTailTokens: 200,
            outputTokens: ev.outputTokens,
            triggered: true
          }));
        }
      '`;

      const out = runReplay({
        projectPath: dir,
        tracesPath: tracePath,
        config: {
          feature: "chat.main",
          candidates: [{ name: "mutating-code", adapter: "command", command: unstableCodeCmd }],
        },
        outDir: join(dir, ".trimto/replays"),
        noPdf: true,
      });

      assert.equal(out.result.verdicts[0].verdict, "COST_REGRESSION");
      assert.ok(out.result.verdicts[0].warmPrefixEvictionDelta >= 20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies post-deploy savings, regressions, mix-shift adjustment, insufficient-data gate, and redaction via `trimto compare`", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-compare-test-"));
    try {
      const splitIso = "2026-12-22T00:00:00Z";
      const splitMs = Date.parse(splitIso);
      const makeRow = (
        tsMs: number,
        fn: string,
        runId: string,
        cr: number,
        cw: number,
        outTok: number,
        status = "ok",
      ) => {
        const cost = (500 * 3 + cr * 0.3 + cw * 3.75 + outTok * 15) / 1e6;
        return JSON.stringify({
          occurred_at: new Date(tsMs).toISOString(),
          session_id: runId,
          run_id: runId,
          function_id: fn,
          model_id: "anthropic/claude-sonnet-4-5",
          input_tokens: 500,
          cached_input_tokens: cr,
          cache_write_5m_input_tokens: cw,
          output_tokens: outTok,
          duration_ms: 1200,
          status,
          cost_usd: cost,
        });
      };

      // Scenario 1: Realized savings (-35% unit cost) across 250 before + 250 after calls over 24h each
      const lines1: string[] = [];
      for (let i = 0; i < 250; i++) {
        lines1.push(makeRow(splitMs - 86_400_000 + i * 300_000, "agent.chat", `b-${i}`, 30_000, 20_000, 300));
        lines1.push(makeRow(splitMs + i * 300_000, "agent.chat", `a-${i}`, 30_000, 8_000, 300));
      }
      const splitTrace = join(dir, "continuous.jsonl");
      writeFileSync(splitTrace, `${lines1.join("\n")}\n`, "utf8");

      const okRes = runCompare({
        tracesPath: splitTrace,
        splitAt: splitIso,
        expectedDeltaPct: -40,
      });
      assert.equal(okRes.verdict, "SAVINGS_REALIZED");
      assert.ok(okRes.effectiveUnitCostDeltaPct < -30);
      assert.ok(okRes.annualizedDeltaMicroUsd < 0);
      assert.ok(renderCompareMarkdown(okRes, "zh").includes("省钱已兑现"));
      assert.ok(renderCompareHtml(okRes, { lang: "en" }).includes("SAVINGS REALIZED"));

      // Share redaction hides feature names
      const shareRes = runCompare({ tracesPath: splitTrace, splitAt: splitIso, share: true });
      assert.ok(shareRes.byFeature.every((f) => !f.feature.includes("agent.chat")));

      // Scenario 2: Mix-shift trap! Expensive `agent.chat` actually REGRESSED +20%,
      // while a cheap `tiny.translate` spiked from 10% -> 70% of traffic (making raw $/1k look cheaper!).
      // Laspeyres mix-adjusted delta MUST catch the real regression!
      const lines2: string[] = [];
      for (let i = 0; i < 300; i++) {
        const isTiny = i < 30; // 10% before
        lines2.push(
          makeRow(
            splitMs - 86_400_000 + i * 250_000,
            isTiny ? "tiny.translate" : "agent.chat",
            `mb-${i}`,
            isTiny ? 0 : 30_000,
            isTiny ? 500 : 20_000,
            isTiny ? 50 : 300,
          ),
        );
      }
      for (let i = 0; i < 300; i++) {
        const isTiny = i < 210; // 70% after (massive mix shift!)
        lines2.push(
          makeRow(
            splitMs + i * 250_000,
            isTiny ? "tiny.translate" : "agent.chat",
            `ma-${i}`,
            isTiny ? 0 : 15_000,
            isTiny ? 500 : 28_000, // agent.chat got MORE expensive!
            isTiny ? 50 : 300,
          ),
        );
      }
      const mixTrace = join(dir, "mix-shift.jsonl");
      writeFileSync(mixTrace, `${lines2.join("\n")}\n`, "utf8");

      const mixRes = runCompare({ tracesPath: mixTrace, splitAt: splitIso });
      assert.ok(mixRes.flags.includes("MIX_SHIFT_WARNING"));
      assert.ok(mixRes.rawUnitCostDeltaPct < -40, "raw $/1k looks misleadingly cheaper due to mix shift");
      assert.ok(
        mixRes.mixAdjustedUnitCostDeltaPct !== null && mixRes.mixAdjustedUnitCostDeltaPct > 15,
        "Laspeyres mix-adjusted delta catches the real regression",
      );
      assert.equal(mixRes.verdict, "PROD_REGRESSION");

      // Scenario 3: Insufficient data gate
      const tinyRes = runCompare({
        tracesPath: splitTrace,
        splitAt: splitIso,
        minCalls: 500,
      });
      assert.equal(tinyRes.verdict, "INSUFFICIENT_DATA");
      assert.ok(tinyRes.flags.includes("INSUFFICIENT_CALLS"));

      // Verify MCP compare_traces works end-to-end
      const mcpResp = (await handleMcpRequest({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "compare_traces",
          arguments: { tracesPath: splitTrace, splitAt: splitIso, expectedDeltaPct: -40 },
        },
      })) as { result: { content: Array<{ text: string }> } };
      const mcpData = JSON.parse(mcpResp.result.content[0].text) as { verdict: string };
      assert.equal(mcpData.verdict, "SAVINGS_REALIZED");
      assert.ok(loadPriceCatalog().models.length > 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

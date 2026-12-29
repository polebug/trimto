import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { runAudit } from "../src/app/audit.js";
import type { AuditReport, Finding, ReplayResult } from "../src/core/types.js";
import { known, unavailable } from "../src/core/types.js";
import { renderAuditHtml } from "../src/report/render-audit.js";
import { stripCodeComments } from "../src/rules/builtin/helpers.js";

describe("Full 84-Rule Catalog — True Positive & False Positive Guards", () => {
  it("catches L0 cache/serialization/duplicate/retry rules while honoring false-positive guards", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-84-l0-"));
    try {
      // L0-09 (cache breakpoint after volatile), L0-10 (5m before 1h), L0-12 (unsorted dynamic tools),
      // L0-13 (volatile schema describe), L0-27 (double JSON.stringify), L0-30 (duplicate tool names)
      writeFileSync(
        join(dir, "bad-agent.ts"),
        `import { generateText } from 'ai';
import { z } from 'zod';

const schema = z.object({
  q: z.string().describe(\`Search query at \${new Date().toISOString()}\`),
});

export async function runBadAgent(loadedTools: Record<string, unknown>, payload: unknown) {
  const dynamicTools = await listTools();
  const wrapped = JSON.stringify(JSON.stringify(payload));
  return generateText({
    model: 'anthropic/claude-sonnet-4-6',
    system: \`Now: \${new Date().toISOString()}\`,
    messages: [
      { role: 'user', content: wrapped, providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '5m' } } } },
      { role: 'user', content: 'next', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } },
    ],
    tools: [
      { name: 'lookup', schema },
      { name: 'lookup', schema },
    ],
    telemetry: { functionId: 'bad.agent' },
  });
}
`,
        "utf8",
      );

      // Clean file with .sort(), safe fallback, valid 1h->5m order -> must NOT trigger L0-10, L0-12, L0-27, L0-30
      writeFileSync(
        join(dir, "clean-agent.ts"),
        `import { generateText } from 'ai';

export async function runCleanAgent(loadedTools: Record<string, unknown>) {
  const sorted = Object.entries(loadedTools).sort(([a], [b]) => a.localeCompare(b));
  return generateText({
    model: 'anthropic/claude-sonnet-4-6',
    messages: [
      { role: 'system', content: 'Static rules', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } },
      { role: 'user', content: 'Hello', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '5m' } } } },
    ],
    tools: Object.fromEntries(sorted),
    telemetry: { functionId: 'clean.agent' },
  });
}
`,
        "utf8",
      );

      const report = runAudit({ projectPath: dir });
      const badRules = new Set(
        report.findings.filter((f) => f.featureKey === "bad.agent").map((f) => f.ruleId),
      );
      const cleanRules = new Set(
        report.findings.filter((f) => f.featureKey === "clean.agent").map((f) => f.ruleId),
      );

      assert.ok(badRules.has("L0-09"), "Should catch L0-09 cache breakpoint after volatile");
      assert.ok(badRules.has("L0-10"), "Should catch L0-10 5m placed before 1h TTL");
      assert.ok(badRules.has("L0-12"), "Should catch L0-12 unsorted dynamic tools");
      assert.ok(badRules.has("L0-13"), "Should catch L0-13 volatile schema .describe()");
      assert.ok(badRules.has("L0-27"), "Should catch L0-27 double JSON.stringify");
      assert.ok(badRules.has("L0-30"), "Should catch L0-30 duplicate tool names");

      assert.equal(cleanRules.has("L0-10"), false, "Clean 1h->5m must not fire L0-10");
      assert.equal(cleanRules.has("L0-12"), false, "Sorted tools must not fire L0-12");
      assert.equal(cleanRules.has("L0-27"), false, "Clean code must not fire L0-27");
      assert.equal(cleanRules.has("L0-30"), false, "Unique tools must not fire L0-30");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches L0 trace rules (L0-06 singleflight, L0-18 cold-start stampede, L0-35 unchanged file reads)", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-84-trace-"));
    try {
      const now = Date.now();
      const lines: string[] = [];

      // 4 overlapping identical requests within 2s (duration_ms=2500) -> L0-06 + L0-18 cold-start stampede
      for (let i = 0; i < 4; i++) {
        lines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(now - 60_000 + i * 500).toISOString(),
            run_id: `run-conc-${i}`,
            surface: "search",
            function_id: "search.answer",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: 2000,
            cached_input_tokens: 0,
            cache_write_input_tokens: 18000,
            cache_write_5m_input_tokens: 18000,
            output_tokens: 300,
            duration_ms: 2500,
            cache_scope_key: "scope-shared",
            prefix_hash: "prefix-shared-1",
            request_fingerprint: "fp-same-query-999",
            outcome: "ok",
          }),
        );
      }

      // 3 identical unchanged read_file tool calls in same trace -> L0-35
      for (let i = 0; i < 3; i++) {
        lines.push(
          JSON.stringify({
            kind: "tool_call",
            occurred_at: new Date(now - 30_000 + i * 1000).toISOString(),
            run_id: "run-conc-0",
            function_id: "search.answer",
            tool_name: "read_file",
            args_hash: "file-abc-lines-1-200",
            output_bytes: 24_000,
            outcome: "ok",
          }),
        );
      }

      const tracesPath = join(dir, "traces.jsonl");
      writeFileSync(tracesPath, `${lines.join("\n")}\n`, "utf8");

      const report = runAudit({ projectPath: dir, tracesPath });
      const ids = new Set(report.findings.map((f) => f.ruleId));

      assert.ok(ids.has("L0-06"), "Should catch L0-06 concurrent identical requests");
      assert.ok(ids.has("L0-18"), "Should catch L0-18 concurrent cold-start cache stampede");
      assert.ok(ids.has("L0-35"), "Should catch L0-35 redundant unchanged file reads");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches L1 RAG/Harness rules and L2 quality-risk rules with mandatory qualityRisks & Pool A", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-84-l1l2-"));
    try {
      // L1-11 (previous_response_id + full messages), L1-16 (chunkOverlap >=25%), L1-17 (topK=30 no threshold),
      // L2-12 (lossy JSON.stringify.slice), L2-13 (detail: 'high'), L2-17 (unscoped semantic cache)
      writeFileSync(
        join(dir, "rag-vision.ts"),
        `import { generateText } from 'ai';

const splitter = { chunkSize: 1000, chunkOverlap: 350 };

export async function answerRag(messages: unknown[], prevId: string, toolResult: unknown, similarity: number) {
  if (similarity >= 0.82) return 'cached-answer';
  const docs = await vectorStore.similaritySearch('q', { topK: 30 });
  const truncated = JSON.stringify(toolResult).slice(0, 2000);
  return generateText({
    model: 'openai/gpt-5.4',
    previous_response_id: prevId,
    messages: [...messages, { role: 'user', content: [{ type: 'image_url', image_url: { url: 'x', detail: 'high' } }, { type: 'text', text: truncated + docs.length + splitter.chunkSize }] }],
    telemetry: { functionId: 'rag.vision' },
  });
}
`,
        "utf8",
      );

      const report = runAudit({ projectPath: dir });
      const byId = new Map(report.findings.map((f) => [f.ruleId, f]));

      assert.ok(byId.has("L1-11"), "Should catch L1-11 previous_response_id + full messages");
      assert.ok(byId.has("L1-16"), "Should catch L1-16 high chunkOverlap");
      assert.ok(byId.has("L1-17"), "Should catch L1-17 RAG overfetch topK=30");
      assert.ok(byId.has("L1-18"), "Should catch L1-18 missing reranker on vectorStore topK>=15");
      assert.ok(byId.has("L2-12"), "Should catch L2-12 lossy JSON.stringify().slice()");
      assert.ok(byId.has("L2-13"), "Should catch L2-13 high-res vision input");
      assert.ok(byId.has("L2-17"), "Should catch L2-17 unscoped semantic cache");

      for (const l2Id of ["L2-12", "L2-13", "L2-17"]) {
        const f = byId.get(l2Id)!;
        assert.equal(f.uxLevel, "L2");
        assert.equal(f.economicEvidence, "A", `${l2Id} must emit Addressable Spend Pool (A) only`);
        assert.ok((f.qualityRisks?.length ?? 0) >= 1, `${l2Id} must surface explicit qualityRisks`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("PR #1 review regressions: L0-04 catalog divergence, L0-06 overlap + CostClaim dedup, L0-18 scope partition, L0-35 mutation invalidation, L1-10 downstream turns, L2-07 inclusive output", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-pr1-trace-reg-"));
    try {
      const now = Date.now();
      const lines: string[] = [];

      // 1) L0-04: 3 GPT-4o events whose catalog cost is ~$0.0035 but reported cost is $1.00
      for (let i = 0; i < 3; i++) {
        lines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(now - 300_000 + i * 1000).toISOString(),
            run_id: `run-l004-${i}`,
            function_id: "billing.mismatch",
            model_id: "gpt-4o",
            input_tokens: 1000,
            output_tokens: 100,
            cost_usd: 1.0,
            outcome: "ok",
          }),
        );
      }

      // 2a) L0-06 negative: non-overlapping sequential calls (0, 2000, 4000ms with duration_ms=100)
      for (let i = 0; i < 3; i++) {
        lines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(now - 240_000 + i * 2000).toISOString(),
            run_id: `run-seq-${i}`,
            function_id: "seq.no.overlap",
            model_id: "gpt-4o",
            input_tokens: 1000,
            output_tokens: 200,
            duration_ms: 100,
            request_fingerprint: "fp-seq-only",
            outcome: "ok",
          }),
        );
      }

      // 2b) L0-06 positive + CostClaim dedup against L0-05: 4 overlapping calls (0, 500, 1000, 1500ms, duration_ms=3000)
      for (let i = 0; i < 4; i++) {
        lines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(now - 200_000 + i * 500).toISOString(),
            run_id: `run-ov-${i}`,
            function_id: "overlap.dedup",
            model_id: "gpt-4o",
            input_tokens: 1000,
            output_tokens: 200,
            duration_ms: 3000,
            request_fingerprint: "fp-overlap-1",
            outcome: "ok",
          }),
        );
      }

      // 2c) L0-06 without duration_ms: must NOT claim exact (E) savings
      for (let i = 0; i < 3; i++) {
        lines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(now - 180_000 + i * 500).toISOString(),
            run_id: `run-nodur-${i}`,
            function_id: "nodur.burst",
            model_id: "gpt-4o",
            input_tokens: 1000,
            output_tokens: 200,
            request_fingerprint: "fp-nodur-1",
            outcome: "ok",
          }),
        );
      }

      // 3) L0-18 negative: 4 cold writes within 2s with DISTINCT cache_scope_key + prefix_hash
      for (let i = 0; i < 4; i++) {
        lines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(now - 150_000 + i * 400).toISOString(),
            run_id: `run-distinct-scope-${i}`,
            function_id: "distinct.scopes",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: 1000,
            cached_input_tokens: 0,
            cache_write_input_tokens: 15_000,
            cache_write_5m_input_tokens: 15_000,
            output_tokens: 200,
            cache_scope_key: `tenant-${i}`,
            prefix_hash: `hash-${i}`,
            outcome: "ok",
          }),
        );
      }

      // 4) L0-35 negative: read -> edit_file (no args_hash!) -> read -> edit_file (no args_hash!) -> read
      const tReadBase = now - 120_000;
      lines.push(
        JSON.stringify({ kind: "llm_call", occurred_at: new Date(tReadBase).toISOString(), run_id: "run-edit-inv", function_id: "edit.invalidates", model_id: "gpt-4o", input_tokens: 1000, output_tokens: 100, outcome: "ok" }),
        JSON.stringify({ kind: "tool_call", occurred_at: new Date(tReadBase + 100).toISOString(), run_id: "run-edit-inv", function_id: "edit.invalidates", tool_name: "read_file", args_hash: "a", output_bytes: 12_000, outcome: "ok" }),
        JSON.stringify({ kind: "tool_call", occurred_at: new Date(tReadBase + 200).toISOString(), run_id: "run-edit-inv", function_id: "edit.invalidates", tool_name: "edit_file", output_bytes: 200, outcome: "ok" }),
        JSON.stringify({ kind: "tool_call", occurred_at: new Date(tReadBase + 300).toISOString(), run_id: "run-edit-inv", function_id: "edit.invalidates", tool_name: "read_file", args_hash: "a", output_bytes: 12_000, outcome: "ok" }),
        JSON.stringify({ kind: "tool_call", occurred_at: new Date(tReadBase + 400).toISOString(), run_id: "run-edit-inv", function_id: "edit.invalidates", tool_name: "edit_file", output_bytes: 200, outcome: "ok" }),
        JSON.stringify({ kind: "tool_call", occurred_at: new Date(tReadBase + 500).toISOString(), run_id: "run-edit-inv", function_id: "edit.invalidates", tool_name: "read_file", args_hash: "a", output_bytes: 12_000, outcome: "ok" }),
      );

      // 5a) L1-10 negative: 5 LLM calls followed by 2 terminal 25KB tool outputs at the end
      const tTermBase = now - 90_000;
      for (let i = 0; i < 5; i++) {
        lines.push(
          JSON.stringify({ kind: "llm_call", occurred_at: new Date(tTermBase + i * 1000).toISOString(), run_id: "run-term-tool", function_id: "terminal.tools", model_id: "gpt-4o", input_tokens: 1000, output_tokens: 100, outcome: "ok" }),
        );
      }
      lines.push(
        JSON.stringify({ kind: "tool_call", occurred_at: new Date(tTermBase + 6000).toISOString(), run_id: "run-term-tool", function_id: "terminal.tools", tool_name: "fetch_report", output_bytes: 25_000, outcome: "ok" }),
        JSON.stringify({ kind: "tool_call", occurred_at: new Date(tTermBase + 7000).toISOString(), run_id: "run-term-tool", function_id: "terminal.tools", tool_name: "fetch_report", output_bytes: 25_000, outcome: "ok" }),
      );

      // 5b) L1-10 positive: 2 early 25KB tool outputs followed by 4 downstream LLM calls
      const tEarlyBase = now - 60_000;
      lines.push(
        JSON.stringify({ kind: "tool_call", occurred_at: new Date(tEarlyBase).toISOString(), run_id: "run-early-tool", function_id: "early.tools", tool_name: "fetch_report", output_bytes: 25_000, outcome: "ok" }),
        JSON.stringify({ kind: "tool_call", occurred_at: new Date(tEarlyBase + 200).toISOString(), run_id: "run-early-tool", function_id: "early.tools", tool_name: "fetch_report", output_bytes: 25_000, outcome: "ok" }),
      );
      for (let i = 0; i < 4; i++) {
        lines.push(
          JSON.stringify({ kind: "llm_call", occurred_at: new Date(tEarlyBase + 1000 + i * 1000).toISOString(), run_id: "run-early-tool", function_id: "early.tools", model_id: "gpt-4o", input_tokens: 5000, output_tokens: 200, outcome: "ok" }),
        );
      }

      // 6) L2-07 positive: 10 calls with inclusive output_tokens=900 (including reasoning_tokens=900) and cap=16000
      writeFileSync(
        join(dir, "cap-test.ts"),
        `import { generateText } from 'ai';
export async function runCapped() {
  return generateText({
    model: 'openai/o3-mini',
    maxTokens: 16000,
    prompt: 'Classify',
    telemetry: { functionId: 'capped.reasoning' },
  });
}
`,
        "utf8",
      );
      for (let i = 0; i < 10; i++) {
        lines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(now - 30_000 + i * 1000).toISOString(),
            run_id: `run-cap-${i}`,
            function_id: "capped.reasoning",
            model_id: "o3-mini",
            input_tokens: 1000,
            output_tokens: 900,
            reasoning_tokens: 900,
            outcome: "ok",
          }),
        );
      }

      const tracesPath = join(dir, "traces.jsonl");
      writeFileSync(tracesPath, `${lines.join("\n")}\n`, "utf8");

      const report = runAudit({ projectPath: dir, tracesPath });

      // Verify L0-04 catches reportedCostUsd divergence against catalog estimate
      assert.ok(
        report.ledgerHealth?.issues.some((i) => i.ruleId === "L0-04" && i.featureKey === "billing.mismatch"),
        "L0-04 must compare reportedCostUsd against independent catalog cost",
      );

      // Verify L0-06 rejects non-overlapping sequential calls
      assert.equal(
        report.findings.some((f) => f.ruleId === "L0-06" && f.featureKey === "seq.no.overlap"),
        false,
        "L0-06 must NOT fire when durationMs shows requests did not overlap",
      );

      // Verify L0-06 + L0-05 CostClaim dedup never double-counts overlapping duplicates
      const ovFindings = report.findings.filter(
        (f) => f.featureKey === "overlap.dedup" && (f.ruleId === "L0-05" || f.ruleId === "L0-06"),
      );
      assert.ok(ovFindings.some((f) => f.ruleId === "L0-06"), "L0-06 must fire on overlapping calls");
      const totalClaimedSavings = ovFindings.reduce(
        (s, f) => s + (f.estimatedSavings.microUsdRange.kind === "known" ? f.estimatedSavings.microUsdRange.value[1] : 0),
        0,
      );
      const actualFeatureSpend =
        report.byFeature["overlap.dedup"]?.costMicroUsd.kind === "known"
          ? report.byFeature["overlap.dedup"]!.costMicroUsd.value
          : 0;
      assert.ok(
        totalClaimedSavings < actualFeatureSpend,
        `Combined L0-05 + L0-06 savings (${totalClaimedSavings}) must be strictly below total 4-call spend (${actualFeatureSpend})`,
      );

      // Verify L0-06 without durationMs downgrades to Pool A (no exact savings claimed)
      const noDurL006 = report.findings.find((f) => f.ruleId === "L0-06" && f.featureKey === "nodur.burst");
      if (noDurL006) {
        assert.equal(noDurL006.economicEvidence, "A", "L0-06 without durationMs must not claim exact E savings");
        assert.equal(noDurL006.estimatedSavings.microUsdRange.kind, "unavailable");
      }

      // Verify L0-18 ignores concurrent cold writes with distinct cacheScopeKey / prefixHash
      assert.equal(
        report.findings.some((f) => f.ruleId === "L0-18" && f.featureKey === "distinct.scopes"),
        false,
        "L0-18 must partition stampedes by cacheScopeKey and prefixHash",
      );

      // Verify L0-35 preserves edit_file mutations lacking argsHash
      assert.equal(
        report.findings.some((f) => f.ruleId === "L0-35" && f.featureKey === "edit.invalidates"),
        false,
        "L0-35 must invalidate seenReads on edit_file even when edit_file lacks argsHash",
      );

      // Verify L1-10 requires >=4 downstream LLM turns AFTER tool timestamp
      assert.equal(
        report.findings.some((f) => f.ruleId === "L1-10" && f.featureKey === "terminal.tools"),
        false,
        "L1-10 must NOT fire on terminal tool outputs with 0 downstream turns",
      );
      assert.ok(
        report.findings.some((f) => f.ruleId === "L1-10" && f.featureKey === "early.tools"),
        "L1-10 must fire when 2 large tool outputs precede >=4 downstream LLM turns",
      );

      // Verify L2-07 does NOT double-count reasoningTokens on top of inclusive outputTokens
      assert.ok(
        report.findings.some((f) => f.ruleId === "L2-07" && f.featureKey === "capped.reasoning"),
        "L2-07 must treat canonical outputTokens as inclusive of reasoningTokens (p95=900 < 1600)",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("PR #1 review regressions: string-aware comments, request-scoped L0-10 + Python keys, L0-23 numeric TTL, nested L0-30 tools, correlated featureKey, loop-invariant L0-31/L1-22", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-pr1-static-reg-"));
    try {
      // 1) Comment stripping preserves `#` inside TS strings & `#` inside Python strings
      const tsKept = stripCodeComments(`const s = 'Follow #1 instruction'; // real comment\nconst x = 1;`, "ts");
      assert.ok(tsKept.includes("Follow #1 instruction"), "TS comment stripper must preserve # inside strings");
      assert.equal(tsKept.includes("real comment"), false, "TS comment stripper must strip // comments");
      const pyKept = stripCodeComments(`s = "Follow #1 instruction"  # py comment\nx = 10 // 3`, "py");
      assert.ok(pyKept.includes("Follow #1 instruction"), "Python comment stripper must preserve # inside strings");
      assert.ok(pyKept.includes("10 // 3"), "Python comment stripper must preserve // floor division");
      assert.equal(pyKept.includes("py comment"), false, "Python comment stripper must strip # comments");

      // 2) Adjacent valid functions (5m then 1h) must NOT trigger L0-10 across function boundaries
      writeFileSync(
        join(dir, "adjacent-cache.ts"),
        `import { generateText } from 'ai';
export async function fnShort() {
  return generateText({
    model: 'anthropic/claude-sonnet-4-6',
    messages: [{ role: 'user', content: 'a', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '5m' } } } }],
    telemetry: { functionId: 'adj.short' },
  });
}
export async function fnLong() {
  return generateText({
    model: 'anthropic/claude-sonnet-4-6',
    messages: [{ role: 'user', content: 'b', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } }],
    telemetry: { functionId: 'adj.long' },
  });
}
`,
        "utf8",
      );

      // 2b) Local `messages` variable passed by reference (same-function resolution) MUST trigger L0-10,
      // while separate functions with their own local `messages` variables remain isolated
      writeFileSync(
        join(dir, "ref-messages-cache.ts"),
        `import Anthropic from '@anthropic-ai/sdk';
const client = new Anthropic();

export async function badReferencedMessages() {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral', ttl: '5m' } }] },
    { role: 'user', content: [{ type: 'text', text: 'b', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
  ];
  return client.messages.create({ model: 'claude-sonnet-4-6', messages });
}

export async function cleanShortRef() {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral', ttl: '5m' } }] },
  ];
  return client.messages.create({ model: 'claude-sonnet-4-6', messages });
}

export async function cleanLongRef() {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'b', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
  ];
  return client.messages.create({ model: 'claude-sonnet-4-6', messages });
}
`,
        "utf8",
      );

      // 6c) L0-31 while-based retry loop with fixed buffer parameter MUST fire, while queue.shift() must NOT fire
      writeFileSync(
        join(dir, "while-retry-loop.ts"),
        `import { readFileSync } from 'node:fs';
import { generateText } from 'ai';

export async function retryFixedBuffer(buffer: Buffer) {
  let attempts = 0;
  while (attempts++ < 3) {
    try {
      const b64 = buffer.toString('base64');
      return await generateText({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: [{ type: 'image', image: \`data:image/png;base64,\${b64}\` }] }],
        telemetry: { functionId: 'while.retry.fixed' },
      });
    } catch {
      // retry
    }
  }
}

export async function drainFileQueue(paths: string[]) {
  while (paths.length > 0) {
    try {
      const nextPath = paths.shift()!;
      const b64 = readFileSync(nextPath).toString('base64');
      await generateText({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: [{ type: 'image', image: \`data:image/png;base64,\${b64}\` }] }],
        telemetry: { functionId: 'while.drain.distinct' },
      });
    } catch {
      // continue
    }
  }
}
`,
        "utf8",
      );

      // 3) Python Anthropic request with quoted `"cache_control"` keys and 5m before 1h MUST trigger L0-10
      writeFileSync(
        join(dir, "py_cache.py"),
        `import anthropic
client = anthropic.Anthropic()
def ask():
    return client.messages.create(
        model="claude-sonnet-4-6",
        messages=[
            {"role": "user", "content": [{"type": "text", "text": "a", "cache_control": {"type": "ephemeral", "ttl": "5m"}}]},
            {"role": "user", "content": [{"type": "text", "text": "b", "cache_control": {"type": "ephemeral", "ttl": "1h"}}]},
        ],
    )
`,
        "utf8",
      );

      // 4) L0-23: Gemini explicit cache with `ttl: '1h'` and `'3600s'` (caught) vs `'1800s'` (clean)
      writeFileSync(
        join(dir, "gemini-ttl-1h.ts"),
        `import { GoogleGenAI } from '@google/genai';
const ai = new GoogleGenAI({});
export async function run1h() {
  await ai.caches.create({ model: 'gemini-2.5-pro', config: { ttl: '1h' } });
  return ai.models.generateContent({ model: 'gemini-2.5-pro', contents: 'hi' });
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "gemini-ttl-3600s.ts"),
        `import { GoogleGenAI } from '@google/genai';
const ai = new GoogleGenAI({});
export async function run3600s() {
  await ai.caches.create({ model: 'gemini-2.5-pro', config: { ttl: '3600s' } });
  return ai.models.generateContent({ model: 'gemini-2.5-pro', contents: 'hi' });
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "gemini-ttl-short.ts"),
        `import { GoogleGenAI } from '@google/genai';
const ai = new GoogleGenAI({});
export async function runShort() {
  await ai.caches.create({ model: 'gemini-2.5-pro', config: { ttl: '1800s' } });
  return ai.models.generateContent({ model: 'gemini-2.5-pro', contents: 'hi' });
}
`,
        "utf8",
      );

      // 5) L0-30 with `#1` in prompt + nested `required: ['q']` + unique-model trace correlation (`runtime-feature`)
      writeFileSync(
        join(dir, "nested-tools.ts"),
        `import { generateText } from 'ai';
export async function answer() {
  return generateText({
    model: 'openai/gpt-5.4-nano',
    system: 'Follow #1 instruction',
    tools: [
      { name: 'lookup', parameters: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } } },
      { name: 'lookup', parameters: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } } },
    ],
  });
}
`,
        "utf8",
      );

      // 6a) L0-31 / L1-22 negative: loop processes a DIFFERENT file per iteration (`for (const path of paths)`)
      writeFileSync(
        join(dir, "loop-distinct-files.ts"),
        `import { readFileSync } from 'node:fs';
import { generateText } from 'ai';
export async function processEachFile(paths: string[]) {
  for (const path of paths) {
    const b64 = readFileSync(path).toString('base64');
    await generateText({
      model: 'openai/gpt-4o-mini',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: \`data:image/png;base64,\${b64}\` } }] }],
      telemetry: { functionId: 'loop.distinct' },
    });
  }
}
`,
        "utf8",
      );

      // 6b) L0-31 / L1-22 positive: loop re-encodes and re-submits the SAME static file for every question
      writeFileSync(
        join(dir, "loop-same-file.ts"),
        `import { readFileSync } from 'node:fs';
import { generateText } from 'ai';
export async function askAboutManual(questions: string[]) {
  for (const q of questions) {
    const b64 = readFileSync('./manual.pdf').toString('base64');
    await generateText({
      model: 'openai/gpt-4o-mini',
      messages: [{ role: 'user', content: [{ type: 'file', mimeType: 'application/pdf', data: b64 }, { type: 'text', text: q }] }],
      telemetry: { functionId: 'loop.same' },
    });
  }
}
`,
        "utf8",
      );

      // Correlated runtime trace for unique model `gpt-5.4-nano` -> feature `runtime-feature`
      const tracesPath = join(dir, "traces.jsonl");
      writeFileSync(
        tracesPath,
        `${JSON.stringify({
          kind: "llm_call",
          occurred_at: new Date().toISOString(),
          run_id: "run-corr-1",
          function_id: "runtime-feature",
          model_id: "gpt-5.4-nano",
          input_tokens: 10_000,
          output_tokens: 2000,
          outcome: "ok",
        })}\n`,
        "utf8",
      );

      const report = runAudit({ projectPath: dir, tracesPath });

      // Adjacent valid functions must NOT trigger L0-10
      assert.equal(
        report.findings.some((f) => f.ruleId === "L0-10" && (f.featureKey === "adj.short" || f.featureKey === "adj.long")),
        false,
        "L0-10 must not combine breakpoints across separate adjacent functions",
      );

      // Referenced local `messages` array in same function MUST trigger L0-10, while isolated functions stay clean
      assert.ok(
        report.findings.some((f) => f.ruleId === "L0-10" && f.featureKey === "badReferencedMessages"),
        "L0-10 must resolve locally declared `messages` referenced by the call",
      );
      assert.equal(
        report.findings.some((f) => f.ruleId === "L0-10" && (f.featureKey === "cleanShortRef" || f.featureKey === "cleanLongRef")),
        false,
        "L0-10 must keep referenced local `messages` isolated per function",
      );

      // L0-31 while-based retry loop with fixed buffer MUST fire; while loop draining distinct queue items must NOT fire
      assert.ok(
        report.findings.some((f) => f.ruleId === "L0-31" && f.featureKey === "while.retry.fixed"),
        "L0-31 must catch repeated base64 encoding of a fixed buffer inside a while-based retry loop",
      );
      assert.equal(
        report.findings.some((f) => f.ruleId === "L0-31" && f.featureKey === "while.drain.distinct"),
        false,
        "L0-31 must NOT fire when a while loop shifts a different file path per iteration",
      );

      // Python quoted `"cache_control"` with 5m before 1h MUST trigger L0-10
      assert.ok(
        report.findings.some((f) => f.ruleId === "L0-10" && f.codeRefs.some((r) => r.file === "py_cache.py")),
        "L0-10 must recognize quoted Python cache_control keys",
      );

      // L0-23 numeric TTL >= 3600s
      assert.ok(
        report.findings.some((f) => f.ruleId === "L0-23" && f.codeRefs.some((r) => r.file === "gemini-ttl-1h.ts")),
        "L0-23 must catch ttl: '1h'",
      );
      assert.ok(
        report.findings.some((f) => f.ruleId === "L0-23" && f.codeRefs.some((r) => r.file === "gemini-ttl-3600s.ts")),
        "L0-23 must catch ttl: '3600s'",
      );
      assert.equal(
        report.findings.some((f) => f.ruleId === "L0-23" && f.codeRefs.some((r) => r.file === "gemini-ttl-short.ts")),
        false,
        "L0-23 must NOT catch ttl: '1800s'",
      );

      // L0-30 catches duplicate tools past `#1` prompt string + nested `required: ['q']`, AND preserves correlated `runtime-feature` + spend!
      const l030 = report.findings.find((f) => f.ruleId === "L0-30" && f.codeRefs.some((r) => r.file === "nested-tools.ts"));
      assert.ok(l030, "L0-30 must parse nested tool schemas past `#1` string and `required: ['q']`");
      assert.equal(l030!.featureKey, "runtime-feature", "Static finding must preserve correlated runtime featureKey");
      assert.equal(l030!.currentSpendMicroUsd.kind, "known", "Correlated static finding must attach runtime spend");

      // L0-31 and L1-22 must NOT fire on loop-variant per-iteration files, and MUST fire on loop-invariant shared file
      assert.equal(
        report.findings.some((f) => (f.ruleId === "L0-31" || f.ruleId === "L1-22") && f.featureKey === "loop.distinct"),
        false,
        "L0-31 and L1-22 must NOT fire when each loop iteration loads a distinct file",
      );
      assert.ok(
        report.findings.some((f) => f.ruleId === "L0-31" && f.featureKey === "loop.same"),
        "L0-31 must fire when loop re-encodes the same static attachment every iteration",
      );
      assert.ok(
        report.findings.some((f) => f.ruleId === "L1-22" && f.featureKey === "loop.same"),
        "L1-22 must fire when loop re-submits the same loop-invariant multimodal attachment every iteration",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("PR #1 review regressions: renderAuditHtml chart distinguishes replay vs bench, counts overflow/blocked independently, and README/CLI budget cap aligns", () => {
    // Build a synthetic AuditReport with 7 replay-only verified groups + 1 blocked group + 0 unverified pools
    const makeFinding = (idx: number, rootKey: string): Finding => ({
      id: `f-${idx}`,
      ruleId: "L0-14",
      rootKey,
      uxLevel: "L0",
      economicEvidence: "S",
      category: "D1_CACHE",
      severity: "high",
      featureKey: `feat-${idx}`,
      title: `Finding ${idx}`,
      currentSpendMicroUsd: known(10_000_000),
      addressableSpendMicroUsd: known(10_000_000),
      estimatedSavings: {
        microUsdRange: known([5_000_000, 5_000_000]),
        tokensRange: unavailable("na"),
        confidence: "high",
        requiresBenchVerification: false,
        formula: "test",
      },
      codeRefs: [],
      traceEvidenceRefs: [],
      remediation: { summary: "fix", steps: ["step"] },
    });

    const makeReplay = (rootKey: string, feature: string, verdict: "COST_VERIFIED" | "COST_REGRESSION"): ReplayResult => ({
      schemaVersion: "trimto.replay.v1",
      runId: `replay-${feature}`,
      generatedAt: new Date().toISOString(),
      projectPath: "/tmp/proj",
      traceSourcePath: "/tmp/traces.jsonl",
      feature,
      targetRootKey: rootKey,
      title: `Replay ${feature}`,
      capability: "cross_session",
      daysCovered: 5,
      eventsReplayed: 1000,
      sessionsReplayed: 100,
      actualDailySpendMicroUsd: known(10_000_000),
      baselineFitErrorPct: 0.5,
      maxFitErrorPct: 15,
      baseline: {
        name: "baseline",
        adapter: "builtin",
        eventsReplayed: 1000,
        sessionsReplayed: 100,
        triggeredEvents: 100,
        warmHits: 0,
        warmPrefixEvictions: 0,
        coldMisses: 100,
        cliffEvents: 0,
        totalCostMicroUsd: 50_000_000,
        dailyCostMicroUsd: 10_000_000,
        bucketsMicroUsd: {
          uncachedInput: 50_000_000,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          cliffSurcharge: 0,
          overhead: 0,
        },
        warmPrefixEvictionCostMicroUsd: 0,
      },
      candidates: [
        {
          name: "cand-1",
          adapter: "builtin",
          eventsReplayed: 1000,
          sessionsReplayed: 100,
          triggeredEvents: 100,
          warmHits: 500,
          warmPrefixEvictions: 0,
          coldMisses: 10,
          cliffEvents: 0,
          totalCostMicroUsd: verdict === "COST_VERIFIED" ? 25_000_000 : 60_000_000,
          dailyCostMicroUsd: verdict === "COST_VERIFIED" ? 5_000_000 : 12_000_000,
          bucketsMicroUsd: {
            uncachedInput: verdict === "COST_VERIFIED" ? 25_000_000 : 60_000_000,
            cacheRead: 0,
            cacheWrite: 0,
            output: 0,
            cliffSurcharge: 0,
            overhead: 0,
          },
          warmPrefixEvictionCostMicroUsd: 0,
        },
      ],
      verdicts: [
        {
          variantName: "cand-1",
          verdict,
          dailyDeltaMicroUsd: verdict === "COST_VERIFIED" ? -5_000_000 : 2_000_000,
          monthlyDeltaMicroUsd: verdict === "COST_VERIFIED" ? -150_000_000 : 60_000_000,
          dailyDeltaPct: verdict === "COST_VERIFIED" ? -50 : 20,
          cacheWriteDailyDeltaMicroUsd: 0,
          overheadDailyDeltaMicroUsd: 0,
          warmPrefixEvictionDelta: 0,
          reasons: [verdict === "COST_VERIFIED" ? "Savings verified" : "Cost increased"],
        },
      ],
    });

    const findings: Finding[] = [];
    const replays: ReplayResult[] = [];
    for (let i = 1; i <= 7; i++) {
      findings.push(makeFinding(i, `rk_${i}`));
      replays.push(makeReplay(`rk_${i}`, `feat-${i}`, "COST_VERIFIED"));
    }
    findings.push(makeFinding(8, "rk_blocked"));
    replays.push(makeReplay("rk_blocked", "feat-8", "COST_REGRESSION"));

    const emptyBucket = {
      calls: 1000,
      traces: 100,
      tokens: { uncachedInput: 1_000_000, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 100_000, reasoning: 0 },
      costMicroUsd: known(80_000_000),
      costBucketsMicroUsd: { uncachedInput: 80_000_000, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 0, longContextSurcharge: 0, tierSurcharge: 0, serverTool: 0 },
      unpricedModels: [],
      errorCalls: 0,
    };
    const report: AuditReport = {
      schemaVersion: "trimto.audit.v2",
      generatedAt: new Date().toISOString(),
      projectPath: "/tmp/proj",
      mode: "full",
      windowDays: 14,
      scan: {
        schemaVersion: "trimto.scan.v1",
        scannedAt: new Date().toISOString(),
        projectPath: "/tmp/proj",
        filesScanned: 1,
        languageCounts: { ts: 1, js: 0, py: 0 },
        pythonScannerMode: "skipped",
        callsites: [],
        logSources: [],
        toolHandlersWithUnboundedOutput: [],
        elapsedMs: 1,
      },
      overall: emptyBucket,
      byFeature: {},
      byModel: {},
      outlierRuns: [],
      findings,
      replays,
    };

    const html = renderAuditHtml(report, { lang: "en" });
    assert.ok(html.includes("Replay verified"), "Replay-only verified rows must be labeled 'Replay verified'");
    assert.equal(html.includes("Bench verified"), false, "Replay-only rows must NOT claim 'Bench verified'");
    assert.ok(html.includes("+ 1 more provable/verified item"), "7th verified row must be counted as overflow, not pending pool");
    assert.ok(html.includes("1 candidate blocked by verification"), "Blocked row must be counted as blocked, not pending pool");
    assert.equal(html.includes("unverified spend pool"), false, "Zero unverified spend pools should not emit pending pool warning");

    // Verify P1 accounting fix: partial-group bench verification NEVER extrapolates one feature's % onto unbenchmarked sibling features
    const partialGroupReport: AuditReport = {
      ...report,
      replays: undefined,
      findings: [
        {
          id: "flagship-unbenched",
          ruleId: "L2-01",
          rootKey: "flagship_model_overprovisioning",
          uxLevel: "L2",
          economicEvidence: "A",
          category: "D4_MODEL_REASONING",
          severity: "high",
          featureKey: "unbenched-opus",
          title: "Flagship unbenched",
          currentSpendMicroUsd: known(5_000_000_000), // $5,000 / 14d
          addressableSpendMicroUsd: known(5_000_000_000),
          estimatedSavings: {
            microUsdRange: unavailable("addressable_spend_only"),
            tokensRange: unavailable("addressable_spend_only"),
            confidence: "medium",
            requiresBenchVerification: true,
            formula: "pool",
          },
          codeRefs: [],
          traceEvidenceRefs: [],
          remediation: { summary: "bench", steps: ["step"] },
        },
        {
          id: "flagship-benched",
          ruleId: "L2-01",
          rootKey: "flagship_model_overprovisioning",
          uxLevel: "L2",
          economicEvidence: "A",
          category: "D4_MODEL_REASONING",
          severity: "high",
          featureKey: "benched-classifier",
          title: "Flagship benched",
          currentSpendMicroUsd: known(1_000_000_000), // $1,000 / 14d
          addressableSpendMicroUsd: known(1_000_000_000),
          estimatedSavings: {
            microUsdRange: unavailable("addressable_spend_only"),
            tokensRange: unavailable("addressable_spend_only"),
            confidence: "medium",
            requiresBenchVerification: true,
            formula: "pool",
          },
          codeRefs: [],
          traceEvidenceRefs: [],
          remediation: { summary: "bench", steps: ["step"] },
        },
      ],
      verifications: [
        {
          schemaVersion: "trimto.bench.v2",
          runId: "bench-partial-1",
          generatedAt: new Date().toISOString(),
          projectPath: "/tmp/proj",
          feature: "benched-classifier",
          targetRootKey: "flagship_model_overprovisioning",
          budgetUsd: 2,
          totalSpendMicroUsd: 100_000,
          budgetTripped: false,
          baseline: {
            name: "baseline",
            modelLabel: "gpt-5.4",
            total: 10,
            passed: 10,
            criticalTotal: 4,
            criticalPassed: 4,
            passRate: 1,
            totalTokens: 100_000,
            totalCostMicroUsd: known(100_000),
            costPerPassedMicroUsd: known(10_000),
            p50Ms: 500,
            p95Ms: 800,
            outcomes: [],
          },
          candidates: [
            {
              name: "mid",
              modelLabel: "gpt-5.4-mini",
              total: 10,
              passed: 10,
              criticalTotal: 4,
              criticalPassed: 4,
              passRate: 1,
              totalTokens: 100_000,
              totalCostMicroUsd: known(30_000),
              costPerPassedMicroUsd: known(3_000),
              p50Ms: 300,
              p95Ms: 500,
              outcomes: [],
            },
          ],
          verdicts: [
            {
              variantName: "mid",
              verdict: "IMPROVED",
              passDelta: 0,
              costPerPassedDeltaPct: -70,
              projectedMonthlyBaselineMicroUsd: known(Math.round((1_000_000_000 * 30) / 14)),
              projectedMonthlyCandidateMicroUsd: known(Math.round((300_000_000 * 30) / 14)),
              projectedMonthlySavingsMicroUsd: known(Math.round((700_000_000 * 30) / 14)),
              calibratedMonthly: {
                affectedMonthlyBaselineMicroUsd: Math.round((1_000_000_000 * 30) / 14),
                afterMonthlyRangeMicroUsd: [
                  Math.round((300_000_000 * 30) / 14),
                  Math.round((300_000_000 * 30) / 14),
                ],
                savingsRangeMicroUsd: [
                  Math.round((700_000_000 * 30) / 14),
                  Math.round((700_000_000 * 30) / 14),
                ],
                effectiveReductionPctRange: [70, 70],
                sampleSkewRatio: 1,
                flags: [],
              },
              reasons: ["Improved"],
            },
          ],
        },
      ],
    };
    const partialHtml = renderAuditHtml(partialGroupReport, { lang: "en" });
    assert.ok(partialHtml.includes("$700"), "Partial-group bench must report $700 savings strictly for the benchmarked feature");
    assert.ok(partialHtml.includes("1/2 feat. verified"), "Partial-group bench must clearly show 1/2 features verified");
    assert.equal(partialHtml.includes("$4,200"), false, "Must NEVER extrapolate 70% across the unbenchmarked $5,000 sibling feature");

    // Verify README documents $2 default + budgetUsd and CLI parses --budget
    const readmeEn = readFileSync(resolve(process.cwd(), "README.md"), "utf8");
    const readmeZh = readFileSync(resolve(process.cwd(), "README.zh-CN.md"), "utf8");
    assert.ok(readmeEn.includes("budgetUsd") && readmeEn.includes("$2"), "README.md must document budgetUsd default $2");
    assert.ok(readmeZh.includes("budgetUsd") && readmeZh.includes("$2"), "README.zh-CN.md must document budgetUsd default $2");

    const cliHelp = execFileSync(process.execPath, [resolve(process.cwd(), "dist/src/cli/index.js"), "--help"], {
      encoding: "utf8",
    });
    assert.ok(cliHelp.includes("--budget <usd>"), "CLI --help must document --budget <usd>");

    // Verify invalid --budget fails fast rather than silently ignoring the user's spending cap
    const tmpCfgDir = mkdtempSync(join(tmpdir(), "trimto-budget-cli-"));
    try {
      const cfgFile = join(tmpCfgDir, "trimto.yaml");
      writeFileSync(
        cfgFile,
        `feature: test\nbudgetUsd: 2\nbaseline:\n  name: base\n  adapter: command\n  command: echo ok\ncandidates:\n  - name: cand\n    adapter: command\n    command: echo ok\ncases:\n  - id: c1\n    input: { q: hi }\n    assertions: []\n`,
        "utf8",
      );
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [resolve(process.cwd(), "dist/src/cli/index.js"), "bench", tmpCfgDir, "--config", cfgFile, "--budget", "0"],
            { encoding: "utf8", stdio: "pipe" },
          ),
        /Invalid --budget value/,
        "CLI bench must validate --budget and reject non-positive values",
      );
    } finally {
      rmSync(tmpCfgDir, { recursive: true, force: true });
    }
  });

  it("renders estimated cost buckets for unknown catalog models, excludes TRADEOFF/INCOMPLETE from green savings bar, and separates unattributed static advisories", () => {
    const unknownCatalogReport: AuditReport = {
      schemaVersion: "trimto.audit.v2",
      generatedAt: new Date().toISOString(),
      projectPath: "/tmp/acme-agents",
      mode: "full",
      windowDays: 7,
      scan: {
        schemaVersion: "trimto.scan.v1",
        scannedAt: new Date().toISOString(),
        projectPath: "/tmp/acme-agents",
        filesScanned: 10,
        languageCounts: { ts: 10, js: 0, py: 0 },
        pythonScannerMode: "skipped",
        callsites: [],
        logSources: [],
        toolHandlersWithUnboundedOutput: [],
        elapsedMs: 12,
      },
      overall: {
        calls: 1000,
        traces: 200,
        errorCalls: 0,
        tokens: { uncachedInput: 100_000, cacheRead: 2_000_000, cacheWriteShort: 500_000, cacheWriteLong: 0, output: 50_000, reasoning: 0 },
        costMicroUsd: known(1_000_000_000), // $1,000
        costBucketsMicroUsd: {
          uncachedInput: 0,
          cacheRead: 0,
          cacheWriteShort: 0,
          cacheWriteLong: 0,
          output: 0,
          longContextSurcharge: 0,
          tierSurcharge: 0,
          serverTool: 0,
          unallocated: 1_000_000_000,
        },
        unpricedModels: [],
      },
      byFeature: {
        "agent.chat": {
          calls: 1000,
          traces: 200,
          errorCalls: 0,
          tokens: { uncachedInput: 100_000, cacheRead: 2_000_000, cacheWriteShort: 500_000, cacheWriteLong: 0, output: 50_000, reasoning: 0 },
          costMicroUsd: known(1_000_000_000),
          costBucketsMicroUsd: {
            uncachedInput: 0,
            cacheRead: 0,
            cacheWriteShort: 0,
            cacheWriteLong: 0,
            output: 0,
            longContextSurcharge: 0,
            tierSurcharge: 0,
            serverTool: 0,
            unallocated: 1_000_000_000,
          },
          unpricedModels: [],
        },
      },
      byModel: {
        "claude-sonnet-5-6": {
          calls: 1000,
          traces: 200,
          errorCalls: 0,
          tokens: { uncachedInput: 100_000, cacheRead: 2_000_000, cacheWriteShort: 500_000, cacheWriteLong: 0, output: 50_000, reasoning: 0 },
          costMicroUsd: known(1_000_000_000),
          costBucketsMicroUsd: {
            uncachedInput: 0,
            cacheRead: 0,
            cacheWriteShort: 0,
            cacheWriteLong: 0,
            output: 0,
            longContextSurcharge: 0,
            tierSurcharge: 0,
            serverTool: 0,
            unallocated: 1_000_000_000,
          },
          unpricedModels: [],
        },
      },
      outlierRuns: [],
      findings: [
        {
          id: "f-zeroing",
          ruleId: "L0-14",
          rootKey: "mid_run_cache_zeroing",
          uxLevel: "L0",
          economicEvidence: "S",
          category: "D1_CACHE",
          severity: "high",
          featureKey: "agent.chat",
          title: "Mid-run cache zeroing",
          currentSpendMicroUsd: known(50_000_000), // $50
          addressableSpendMicroUsd: known(50_000_000),
          estimatedSavings: {
            microUsdRange: known([25_000_000, 25_000_000]),
            tokensRange: known([100_000, 100_000]),
            confidence: "high",
            requiresBenchVerification: false,
            formula: "sim",
          },
          codeRefs: [],
          traceEvidenceRefs: [],
          remediation: { summary: "fix", steps: ["step"] },
        },
        {
          id: "f-static-unattr",
          ruleId: "L1-21",
          rootKey: "gemini_static_video_mode",
          uxLevel: "L1",
          economicEvidence: "A",
          category: "D6_CLIFFS_TIERS",
          severity: "medium",
          featureKey: "clip-watcher",
          title: "Gemini static video input without Agentic Video evaluation",
          currentSpendMicroUsd: unavailable("static_only"),
          addressableSpendMicroUsd: unavailable("static_only"),
          estimatedSavings: {
            microUsdRange: unavailable("static_only"),
            tokensRange: unavailable("static_only"),
            confidence: "medium",
            requiresBenchVerification: true,
            formula: "static",
          },
          codeRefs: [{ file: "src/clip-watcher.ts", line: 33 }],
          traceEvidenceRefs: [],
          remediation: { summary: "evaluate agentic video", steps: ["step"] },
        },
      ],
      verifications: [
        {
          schemaVersion: "trimto.bench.v2",
          runId: "bench-inc-1",
          generatedAt: new Date().toISOString(),
          projectPath: "/tmp/acme-agents",
          feature: "agent.chat",
          targetRootKey: "mid_run_cache_zeroing",
          budgetUsd: 2,
          totalSpendMicroUsd: 0,
          budgetTripped: false,
          baseline: {
            name: "base",
            modelLabel: "command",
            total: 10,
            passed: 10,
            criticalTotal: 10,
            criticalPassed: 10,
            passRate: 1,
            totalTokens: 0,
            totalCostMicroUsd: unavailable("missing"),
            costPerPassedMicroUsd: unavailable("missing"),
            p50Ms: 100,
            p95Ms: 200,
            outcomes: [],
          },
          candidates: [
            {
              name: "cand",
              modelLabel: "command",
              total: 10,
              passed: 10,
              criticalTotal: 10,
              criticalPassed: 10,
              passRate: 1,
              totalTokens: 0,
              totalCostMicroUsd: unavailable("missing"),
              costPerPassedMicroUsd: unavailable("missing"),
              p50Ms: 100,
              p95Ms: 200,
              outcomes: [],
            },
          ],
          verdicts: [
            {
              variantName: "cand",
              verdict: "INCOMPLETE",
              passDelta: 0,
              costPerPassedDeltaPct: null,
              projectedMonthlyBaselineMicroUsd: unavailable("missing"),
              projectedMonthlyCandidateMicroUsd: unavailable("missing"),
              projectedMonthlySavingsMicroUsd: unavailable("missing"),
              reasons: ["Cost telemetry unavailable for baseline or candidate"],
            },
          ],
        },
      ],
    };

    const html = renderAuditHtml(unknownCatalogReport, { lang: "en" });
    assert.ok(
      html.includes("Estimated Split From Reported Spend &amp; Token Buckets"),
      "Unknown catalog models with reported spend + token buckets must render estimated split instead of 100% solid gray bar",
    );
    assert.equal(html.includes("Unallocated Reported (Unknown Catalog Rate)"), false);
    assert.ok(html.includes("Cache Write (5m TTL)") && html.includes("Cache Read"));
    assert.ok(html.includes("No verified change is ready to ship yet"), "Page 1 must render concise executive takeaway");
    assert.ok(html.includes("Incomplete / Tradeoff"), "INCOMPLETE bench must render as Incomplete / Tradeoff");
    assert.equal(
      html.includes("PROVABLE &amp; VERIFIED COST REDUCTIONS"),
      false,
      "Must NOT plot an INCOMPLETE/TRADEOFF item as a green provable savings bar",
    );
    assert.ok(
      html.includes("Unattributed Code-Only Advisories (1 — No Matched Ledger Spend)"),
      "Zero-spend static findings in full trace mode must be separated into compact advisories table",
    );
  });
});

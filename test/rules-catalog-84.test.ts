import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAudit } from "../src/app/audit.js";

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

      // 4 concurrent identical requests within 2s -> L0-06 + L0-18 cold-start stampede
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
});

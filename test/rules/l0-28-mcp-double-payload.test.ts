import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAudit } from "../../src/app/audit.js";

describe("Rule L0-28 (MCP Double-Payload: content + structuredContent)", () => {
  it("TRUE POSITIVE: flags MCP adapter serializing both content and structuredContent into model context", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-l0-28-tp-"));
    try {
      writeFileSync(
        join(dir, "mcp-adapter.ts"),
        `import { generateText } from 'ai';
export async function runWithMcp(mcpResult: { content: unknown; structuredContent: unknown }) {
  const toolText = JSON.stringify({ content: mcpResult.content, structuredContent: mcpResult.structuredContent });
  return generateText({
    model: 'anthropic/claude-sonnet-4-6',
    prompt: toolText,
    telemetry: { functionId: 'mcp.chat' },
  });
}
`,
        "utf8",
      );

      const report = runAudit({ projectPath: dir });
      const hit = report.findings.find((f) => f.ruleId === "L0-28");
      assert.ok(hit, "Expected L0-28 finding when both content and structuredContent are serialized");
      assert.equal(hit.uxLevel, "L0");
      assert.equal(hit.rootKey, "mcp_double_payload");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("FALSE POSITIVE GUARD: stays silent when adapter deduplicates with structuredContent ?? content", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-l0-28-fp-"));
    try {
      writeFileSync(
        join(dir, "mcp-clean.ts"),
        `import { generateText } from 'ai';
export async function runWithMcpClean(mcpResult: { content: unknown; structuredContent?: unknown }) {
  const payload = mcpResult.structuredContent ?? mcpResult.content;
  return generateText({
    model: 'anthropic/claude-sonnet-4-6',
    prompt: JSON.stringify(payload),
    telemetry: { functionId: 'mcp.clean' },
  });
}
`,
        "utf8",
      );

      const report = runAudit({ projectPath: dir });
      assert.equal(
        report.findings.some((f) => f.ruleId === "L0-28"),
        false,
        "L0-28 must NOT trigger when adapter falls back cleanly with structuredContent ?? content",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

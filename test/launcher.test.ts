import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildAgentSessionSpec, resolveAgentSelection } from "../src/agent/launcher.js";
import { ensureTrimtoDir } from "../src/core/trimto-dir.js";
import { handleMcpRequest } from "../src/mcp/server.js";
import { scanRepository } from "../src/scanner/index.js";

describe("Agent-First Launcher, Auto .trimto/.gitignore & Auto-PDF MCP Defaults", () => {
  it("creates .trimto/.gitignore automatically and builds exact launch specs for claude, codex, and agy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-launch-"));
    try {
      writeFileSync(
        join(dir, "chat.ts"),
        `import { generateText } from "ai";
export const run = () => generateText({ model: "anthropic/claude-sonnet-4-5", prompt: "hi" });`,
        "utf8",
      );
      const scan = scanRepository(dir);

      // Default language is English + autonomous post-authorization protocol enforced
      const claudeSpec = buildAgentSessionSpec({
        agent: { kind: "claude", binary: "/usr/local/bin/claude" },
        mode: "audit",
        targetPath: dir,
        scan,
        cliEntryPath: "/fake/trimto/cli.js",
        registerMcp: false,
      });
      try {
        assert.equal(claudeSpec.mcpMode, "inline_flag");
        assert.ok(claudeSpec.mcpConfigPath && existsSync(claudeSpec.mcpConfigPath));
        const mcpCfg = JSON.parse(readFileSync(claudeSpec.mcpConfigPath, "utf8")) as {
          mcpServers: { trimto: { command: string; args: string[] } };
        };
        assert.deepEqual(mcpCfg.mcpServers.trimto.args, ["/fake/trimto/cli.js", "mcp"]);
        assert.ok(claudeSpec.args.includes("--mcp-config"));
        assert.ok(claudeSpec.args.includes("--append-system-prompt"));
        assert.ok(claudeSpec.kickoffPrompt.includes('lang: "en"'));
        assert.ok(claudeSpec.kickoffPrompt.includes("AUTONOMOUS EXECUTION AFTER AUTHORIZATION"));
        assert.ok(claudeSpec.kickoffPrompt.includes("run_replay"));
      } finally {
        claudeSpec.cleanup();
      }

      // .trimto/.gitignore created automatically with `*`
      const gi = join(dir, ".trimto", ".gitignore");
      assert.ok(existsSync(gi));
      assert.ok(readFileSync(gi, "utf8").includes("*"));

      // Codex spec uses -C <dir>, keeps user chat prompt compact (never dumps full SKILL.md), and enforces PR safety
      const codexSpec = buildAgentSessionSpec({
        agent: { kind: "codex", binary: "/usr/local/bin/codex" },
        mode: "fix",
        goal: "cut cold history window",
        baseBranch: "main",
        draftPr: true,
        targetPath: dir,
        scan,
        cliEntryPath: "/fake/trimto/cli.js",
        registerMcp: false,
      });
      assert.equal(codexSpec.args[0], "-C");
      assert.equal(codexSpec.args[1], dir);
      assert.equal(codexSpec.args[2].includes("# TrimTo — Autonomous LLM Cost Audit"), false);
      assert.ok(codexSpec.kickoffPrompt.includes("cut cold history window"));
      assert.ok(codexSpec.kickoffPrompt.includes("prefixHash"));
      assert.ok(codexSpec.kickoffPrompt.includes("NEVER commit or push directly to `main`"));
      assert.ok(codexSpec.kickoffPrompt.includes("trimto/fix-<short-slug>"));
      assert.ok(codexSpec.kickoffPrompt.includes("gh pr create --draft"));

      // Zero-log-source audit skips pointless Turn-1 export prompt and instructs code review first
      const zeroLogSpec = buildAgentSessionSpec({
        agent: { kind: "codex", binary: "/usr/local/bin/codex" },
        mode: "audit",
        targetPath: dir,
        scan,
        cliEntryPath: "/fake/trimto/cli.js",
        registerMcp: false,
        dryRun: true,
      });
      assert.ok(zeroLogSpec.kickoffPrompt.includes("DO NOT stop on Turn 1 to ask permission to export non-existent logs"));
      assert.equal(zeroLogSpec.args[2].includes("# TrimTo — Autonomous LLM Cost Audit"), false);

      // Bare `trimto fix` without a target enters full sequential PR-by-PR queue mode
      const queueFixSpec = buildAgentSessionSpec({
        agent: { kind: "agy", binary: "/usr/local/bin/agy" },
        mode: "fix",
        baseBranch: "main",
        targetPath: dir,
        scan,
        cliEntryPath: "/fake/trimto/cli.js",
        registerMcp: false,
      });
      assert.ok(queueFixSpec.kickoffPrompt.includes("FULL SEQUENTIAL FIX QUEUE"));
      assert.ok(queueFixSpec.kickoffPrompt.includes("ONE BY ONE"));

      // agy spec uses -i (--prompt-interactive)
      const agySpec = buildAgentSessionSpec({
        agent: { kind: "agy", binary: "/usr/local/bin/agy" },
        mode: "compare",
        targetPath: dir,
        scan,
        cliEntryPath: "/fake/trimto/cli.js",
        registerMcp: false,
      });
      assert.equal(agySpec.args[0], "-i");
      assert.ok(agySpec.kickoffPrompt.includes("compare_traces"));

      // Selection picks saved/single agent cleanly without TTY
      const picked = await resolveAgentSelection({
        detected: [{ kind: "agy", binary: "/bin/agy" }],
        interactive: false,
      });
      assert.equal(picked?.kind, "agy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-writes PDF report and .trimto/.gitignore from MCP audit_with_traces even when outPath is omitted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-mcp-autopdf-"));
    try {
      ensureTrimtoDir(dir);
      writeFileSync(
        join(dir, "app.ts"),
        `import { generateText } from "ai"; export const f = () => generateText({ model: "gpt-4o", prompt: "hello" });`,
        "utf8",
      );
      const resp = (await handleMcpRequest({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "audit_with_traces",
          arguments: { path: dir },
        },
      })) as { result: { content: Array<{ text: string }> } };
      const data = JSON.parse(resp.result.content[0].text) as { exportedPath?: string };
      assert.ok(data.exportedPath && existsSync(data.exportedPath), "should auto-write report inside .trimto/reports/");
      assert.ok(data.exportedPath.includes(".trimto/reports/audit-"));
      assert.ok(existsSync(join(dir, ".trimto/.gitignore")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

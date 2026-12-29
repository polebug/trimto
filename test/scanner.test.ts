import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { scanRepository } from "../src/scanner/index.js";

describe("TS/JS & Python AST Scanners + Log-Source Discovery", () => {
  it("resolves wrapper models, 1-hop volatile prompt prefixes, deferred tool guards, retry vs batched loops, and DB/platform log sources", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-scan-test-"));
    try {
      mkdirSync(join(dir, "src/prompts"), { recursive: true });
      mkdirSync(join(dir, "src/agents"), { recursive: true });
      mkdirSync(join(dir, "src/db"), { recursive: true });
      mkdirSync(join(dir, "py"), { recursive: true });

      writeFileSync(
        join(dir, "src/prompts/chat.ts"),
        `export function buildChatPrompt(tenantId: string) {
  return \`Today: \${new Date().toISOString()}
Tenant: \${tenantId}
${"Follow every domain rule carefully.\n".repeat(45)}\`;
}
export function buildSafeTailPrompt(tenantId: string) {
  return \`${"Follow every domain rule carefully.\n".repeat(45)}
Tenant: \${tenantId}\`;
}
`,
        "utf8",
      );

      const twentyTools = Array.from({ length: 20 }, (_, i) => `t${i}: fn`).join(", ");
      writeFileSync(
        join(dir, "src/agents/support-agent.ts"),
        `import { streamText, isStepCount, toolSearch } from 'ai';
import { buildChatPrompt, buildSafeTailPrompt } from '../prompts/chat';
const MAIN_MODEL = gatewayModel('openai/gpt-5', 'support');
const MAX_STEPS = 50;

export function runSupportAgent(tenantId: string, messages: unknown[], fn: unknown) {
  return streamText({
    model: MAIN_MODEL,
    instructions: buildChatPrompt(tenantId),
    messages: messages as never,
    reasoning: 'high',
    stopWhen: isStepCount(MAX_STEPS),
    tools: { ${twentyTools} },
    telemetry: { functionId: 'support.chat' },
  });
}

export function runDeferredSupportAgent(tenantId: string, messages: unknown[], fn: unknown) {
  const find_tools = toolSearch();
  return streamText({
    model: MAIN_MODEL,
    instructions: buildSafeTailPrompt(tenantId),
    messages: messages as never,
    stopWhen: isStepCount(12),
    tools: { find_tools, ${twentyTools} },
    telemetry: { functionId: 'support.deferred' },
  });
}
`,
        "utf8",
      );

      writeFileSync(
        join(dir, "src/agents/loops.ts"),
        `import { generateText } from 'ai';
export async function nestedRetry(snapshot: unknown) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await generateText({
      model: 'anthropic/claude-opus-4-5',
      prompt: JSON.stringify(snapshot),
      maxRetries: 3,
    });
  }
}
export async function batchedTranslate(batches: string[][]) {
  for (const batch of batches) {
    await generateText({
      model: 'anthropic/claude-haiku-4-5',
      prompt: batch.join('\\n'),
      telemetry: { functionId: 'translate.batch' },
    });
  }
}
`,
        "utf8",
      );

      writeFileSync(
        join(dir, "src/db/client.ts"),
        `import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
export const sql = postgres(process.env.SUPABASE_DB_URL!);
export const db = drizzle(sql);
`,
        "utf8",
      );

      writeFileSync(
        join(dir, ".env.example"),
        `SUPABASE_DB_URL=postgres://user:pass@localhost:5432/app
LANGFUSE_HOST=https://cloud.langfuse.com
`,
        "utf8",
      );

      // Real .env must NEVER be read or leaked by discovery
      writeFileSync(
        join(dir, ".env"),
        `SECRET_DO_NOT_READ_DB_URL=postgres://super:secret@prod:5432/prod\n`,
        "utf8",
      );

      writeFileSync(
        join(dir, "src/db/schema.ts"),
        `import { Langfuse } from 'langfuse';
export const llmUsageLogs = pgTable('llm_usage_logs', {
  occurredAt: timestamp('occurred_at'),
  functionId: text('function_id'),
  modelId: text('model_id'),
  inputTokens: integer('input_tokens'),
  cachedInputTokens: integer('cached_input_tokens'),
  outputTokens: integer('output_tokens'),
  costUsd: numeric('cost_usd'),
});
`,
        "utf8",
      );

      writeFileSync(
        join(dir, "py/classifier.py"),
        `from openai import OpenAI
client = OpenAI()
MODEL = "gpt-4o"

def label_items(items):
    out = []
    for item in items:
        r = client.chat.completions.create(
            model=MODEL,
            messages=[{"role": "system", "content": "Label item"}, {"role": "user", "content": item}],
            response_format={"type": "json_object"},
        )
        out.append(r)
    return out
`,
        "utf8",
      );

      const res = scanRepository(dir);
      assert.equal(res.callsites.length, 5);

      const agent = res.callsites.find((c) => c.functionId === "support.chat")!;
      assert.equal(agent.modelId, "openai/gpt-5");
      assert.equal(agent.surface, "support");
      assert.equal(agent.maxSteps, 50);
      assert.equal(agent.boundToolCount, 20);
      assert.ok((agent.prompt?.volatilePrefixHits.length ?? 0) >= 1);

      const safe = res.callsites.find((c) => c.functionId === "support.deferred")!;
      assert.equal(safe.usesDeferredTools, true);
      assert.equal(safe.prompt?.volatilePrefixHits.length ?? 0, 0);

      const retryCs = res.callsites.find((c) => c.enclosingFunction === "nestedRetry")!;
      assert.equal(retryCs.loopKind, "retry_loop");
      assert.equal(retryCs.maxRetries, 3);
      assert.equal(retryCs.hasTelemetry, false);

      const batchCs = res.callsites.find((c) => c.enclosingFunction === "batchedTranslate")!;
      assert.equal(batchCs.loopKind, "batched_loop");

      const pyCs = res.callsites.find((c) => c.language === "py")!;
      assert.equal(pyCs.modelId, "gpt-4o");
      assert.equal(pyCs.loopKind, "item_loop");
      assert.equal(pyCs.hasStructuredOutput, true);

      const dbSource = res.logSources.find((l) => l.kind === "database_table" && l.name.includes("llm_usage_logs"))!;
      assert.ok(dbSource);
      assert.ok(dbSource.queryEntrypoints && dbSource.queryEntrypoints.length >= 1);
      assert.ok(dbSource.queryEntrypoints.some((q) => q.kind === "db_client" && q.file === "src/db/client.ts"));
      assert.ok(dbSource.queryEntrypoints.some((q) => q.kind === "env_template" && q.file === ".env.example"));
      assert.ok(dbSource.exportRecipe.includes("$SUPABASE_DB_URL"));
      assert.equal(JSON.stringify(res.logSources).includes("SECRET_DO_NOT_READ"), false);
      assert.ok(res.logSources.some((l) => l.kind === "langfuse"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects direct HTTP LLM calls and CLI agent subprocesses while ignoring CLI metadata commands", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-scan-cli-http-"));
    try {
      writeFileSync(
        join(dir, "runner.js"),
        `const { spawn, execFileSync } = require("child_process");
export function runAgent(args) {
  return spawn("claude", args, { stdio: "pipe" });
}
export function checkVersion() {
  return execFileSync("codex", ["mcp", "list"]);
}
export async function callRaw(body) {
  return fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify(body) });
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "eval.py"),
        `import subprocess
import requests

def run_cli(prompt):
    return subprocess.run(["claude", "-p", prompt])

def check_cli():
    return subprocess.run(["codex", "--version"])

def raw_api(payload):
    return requests.post("https://api.openai.com/v1/responses", json=payload)
`,
        "utf8",
      );
      const res = scanRepository(dir);
      const jsCli = res.callsites.find((c) => c.file === "runner.js" && c.sdk === "cli-agent");
      const jsHttp = res.callsites.find((c) => c.file === "runner.js" && c.sdk === "direct-http");
      const pyCli = res.callsites.find((c) => c.file === "eval.py" && c.sdk === "cli-agent");
      const pyHttp = res.callsites.find((c) => c.file === "eval.py" && c.sdk === "direct-http");
      assert.ok(jsCli && jsCli.operation === "claude-cli");
      assert.ok(jsHttp && jsHttp.operation === "fetch");
      assert.ok(pyCli && pyCli.operation === "claude-cli");
      assert.ok(pyHttp && pyHttp.operation === "http.post");
      assert.equal(res.callsites.length, 4, "Must ignore codex mcp list and codex --version metadata calls");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores local result/response variable bindings as enclosing functions, detects gateway surface telemetry, and filters NEXT_PUBLIC DB URLs", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-scan-scope-env-"));
    try {
      writeFileSync(
        join(dir, ".env.example"),
        `NEXT_PUBLIC_SUPABASE_URL=https://example.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=anon_key
DATABASE_URL=postgres://user:pass@localhost:5432/app
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "clip-watcher.ts"),
        `import { GoogleGenAI } from "@google/genai";
const ai = new GoogleGenAI({});
export async function watchClip(uri: string) {
  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [uri],
  });
  return response.text;
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "brief.ts"),
        `import { generateText } from "ai";
const gatewayModel = (id: string, surface: string) => ({ id, surface });
export async function generateBrief(prompt: string) {
  const result = await generateText({
    model: gatewayModel("anthropic/claude-sonnet-4-6", "creative_brief"),
    prompt,
  });
  return result.text;
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "usage-table.ts"),
        `export const aiUsageEvents = pgTable("ai_usage_events", {
  occurredAt: timestamp("occurred_at"),
  modelId: text("model_id"),
  inputTokens: integer("input_tokens"),
  outputTokens: integer("output_tokens"),
  costUsd: numeric("cost_usd"),
});
`,
        "utf8",
      );
      const res = scanRepository(dir);
      const clip = res.callsites.find((c) => c.file === "clip-watcher.ts")!;
      assert.equal(clip.enclosingFunction, "watchClip", "Must resolve enclosing function instead of local `response` binding");
      const brief = res.callsites.find((c) => c.file === "brief.ts")!;
      assert.equal(brief.enclosingFunction, "generateBrief");
      assert.equal(brief.surface, "creative_brief");
      assert.equal(brief.hasTelemetry, true, "Gateway model wrapper with explicit surface attribution must not be flagged missing telemetry");

      const dbSource = res.logSources.find((l) => l.kind === "database_table")!;
      assert.ok(dbSource.exportRecipe.includes("$DATABASE_URL"));
      assert.equal(dbSource.exportRecipe.includes("NEXT_PUBLIC_SUPABASE_URL"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

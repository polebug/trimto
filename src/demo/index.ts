import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAudit } from "../app/audit.js";
import type { BenchExecutor } from "../bench/adapters.js";
import { runBench } from "../bench/orchestrator.js";
import { buildProductionCalibrationFromLedger } from "../core/calibration.js";
import { buildLedger } from "../core/ledger.js";
import { loadPriceCatalog } from "../core/pricing.js";
import { redactAuditReport } from "../core/redact.js";
import { type AuditReport, type BenchCase, type BenchConfig, type BenchResult, known } from "../core/types.js";
import { loadTraces } from "../traces/index.js";

export interface DemoRunOutput {
  readonly audit: AuditReport;
  readonly bench: BenchResult;
}

export async function runBuiltInDemo(): Promise<DemoRunOutput> {
  const workDir = mkdtempSync(join(tmpdir(), "trimto-demo-"));
  try {
    mkdirSync(join(workDir, "src/agents"), { recursive: true });
    mkdirSync(join(workDir, "src/prompts"), { recursive: true });
    mkdirSync(join(workDir, "src/db"), { recursive: true });
    mkdirSync(join(workDir, "services"), { recursive: true });

    // 1. Prompt builder with volatile timestamp & tenant ID in top prefix
    writeFileSync(
      join(workDir, "src/prompts/support-prompt.ts"),
      `export function getSupportSystemPrompt(tenantId: string) {
  return \`Current time: \${new Date().toISOString()}
Tenant ID: \${tenantId}

# Customer Support Copilot Instructions
${"Always follow refund, billing, and escalation policy rules strictly.\n".repeat(75)}
\`;
}
`,
      "utf8",
    );

    // 2. TypeScript AI SDK agent: volatile prefix + 24 eager tools + 50 maxSteps + high reasoning
    const eagerTools = Array.from({ length: 24 }, (_, i) => `tool_${i + 1}: dummyTool`).join(", ");
    writeFileSync(
      join(workDir, "src/agents/support-copilot.ts"),
      `import { streamText, isStepCount } from 'ai';
import { getSupportSystemPrompt } from '../prompts/support-prompt';

const SUPPORT_MODEL = 'openai/gpt-5';
const MAX_STEPS = 50;

export async function runSupportCopilot(tenantId: string, messages: unknown[], dummyTool: unknown) {
  return streamText({
    model: SUPPORT_MODEL,
    instructions: getSupportSystemPrompt(tenantId),
    messages: messages as never,
    reasoning: 'high',
    stopWhen: isStepCount(MAX_STEPS),
    tools: { ${eagerTools} },
    telemetry: { functionId: 'support.copilot' },
  });
}
`,
      "utf8",
    );

    // 3. Uninstrumented nested-retry Anthropic agent (missing cacheControl + missing telemetry)
    writeFileSync(
      join(workDir, "src/agents/insight-report.ts"),
      `import { generateText } from 'ai';

const REPORT_MODEL = 'anthropic/claude-opus-4-5';

export async function generateWeeklyInsight(snapshot: unknown) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await generateText({
      model: REPORT_MODEL,
      system: \`${"Analyze revenue metrics, retention cohorts, and anomaly drivers.\n".repeat(120)}\`,
      prompt: JSON.stringify(snapshot),
      maxRetries: 3,
    });
    if (res.text) return res.text;
  }
  throw new Error('empty');
}
`,
      "utf8",
    );

    // 4. Python scoped ticket classifier hardcoded on flagship model
    writeFileSync(
      join(workDir, "services/ticket_classifier.py"),
      `from openai import OpenAI

client = OpenAI()
CLASSIFIER_MODEL = "gpt-4o"

def classify_tickets(items):
    results = []
    for item in items:
        resp = client.chat.completions.create(
            model=CLASSIFIER_MODEL,
            messages=[
                {"role": "system", "content": "Classify ticket into category and priority JSON."},
                {"role": "user", "content": item},
            ],
            response_format={"type": "json_object"},
        )
        results.append(resp)
    return results
`,
      "utf8",
    );

    // 5. Drizzle usage table (to showcase Log-Source Auto-Discovery!)
    writeFileSync(
      join(workDir, "src/db/llm-usage.ts"),
      `export const llmUsageEvents = pgTable('llm_usage_events', {
  id: text('id'),
  occurredAt: timestamp('occurred_at'),
  surface: text('surface'),
  functionId: text('function_id'),
  modelId: text('model_id'),
  inputTokens: integer('input_tokens'),
  cachedInputTokens: integer('cached_input_tokens'),
  cacheWriteInputTokens: integer('cache_write_input_tokens'),
  outputTokens: integer('output_tokens'),
  reasoningTokens: integer('reasoning_tokens'),
  costUsd: numeric('cost_usd'),
});
`,
      "utf8",
    );

    // 6. Realistic 14-day synthetic runtime traces JSONL
    const now = Date.now();
    const traceLines: string[] = [];

    // Support copilot: 120 calls with low 12% cache hit + 8 runaway 16-step runs + oversized tool output
    for (let r = 0; r < 18; r++) {
      const traceId = `run-sup-${String(r + 1).padStart(3, "0")}`;
      const isRunaway = r < 6;
      const steps = isRunaway ? 16 : 4;
      const baseTs = now - (13 - (r % 13)) * 86_400_000;
      for (let s = 0; s < steps; s++) {
        const inputTok = 18_000 + s * (isRunaway ? 9_500 : 2_000);
        const cachedTok = Math.round(inputTok * 0.12);
        const outTok = 900;
        const rsnTok = 650;
        traceLines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(baseTs + s * 4000).toISOString(),
            run_id: traceId,
            surface: "support",
            function_id: "support.copilot",
            model_id: "openai/gpt-5",
            input_tokens: inputTok,
            cached_input_tokens: cachedTok,
            output_tokens: outTok,
            reasoning_tokens: rsnTok,
            outcome: "ok",
            tool_calls: s % 2 === 0 ? ["tool_1", "tool_2"] : ["tool_3"],
          }),
        );
        if (isRunaway && s === 1) {
          traceLines.push(
            JSON.stringify({
              kind: "tool_call",
              occurred_at: new Date(baseTs + s * 4000 + 500).toISOString(),
              run_id: traceId,
              function_id: "support.copilot",
              tool_name: "fetch_full_order_history",
              output_bytes: 48_000,
              outcome: "ok",
            }),
          );
        }
      }
    }

    // Ticket classifier: 180 calls flat on flagship gpt-4o (short 90-token JSON outputs)
    for (let i = 0; i < 180; i++) {
      traceLines.push(
        JSON.stringify({
          kind: "llm_call",
          occurred_at: new Date(now - (i % 13) * 86_400_000).toISOString(),
          run_id: `run-cls-${i + 1}`,
          surface: "triage",
          function_id: "classify_tickets",
          model_id: "gpt-4o",
          input_tokens: 1_800,
          cached_input_tokens: 900,
          output_tokens: 85,
          outcome: i % 15 === 0 ? "error" : "ok",
        }),
      );
    }

    // Insight report: 35 calls on Opus with 0% cache read & 1h cache write mismatch
    for (let i = 0; i < 35; i++) {
      traceLines.push(
        JSON.stringify({
          kind: "llm_call",
          occurred_at: new Date(now - (i % 13) * 86_400_000).toISOString(),
          run_id: `run-ins-${i + 1}`,
          surface: "insight",
          function_id: "generateWeeklyInsight",
          model_id: "anthropic/claude-opus-4-5",
          input_tokens: 22_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 18_000,
          cache_write_1h_input_tokens: 18_000,
          output_tokens: 1_600,
          outcome: "ok",
        }),
      );
    }

    const tracesPath = join(workDir, "traces.jsonl");
    writeFileSync(tracesPath, `${traceLines.join("\n")}\n`, "utf8");

    const rawAudit = runAudit({
      projectPath: workDir,
      tracesPath,
      windowDays: 14,
      share: false,
    });

    // 7. Synthetic Replay A/B Benchmark proving IMPROVED (mid-tier) vs REGRESSED (critical veto on ultra-cheap)
    const demoCases: BenchCase[] = [
      {
        id: "billing-outage-critical",
        critical: true,
        input: { message: "Stripe webhook failing with 500 on checkout" },
        assertions: [
          { kind: "json_valid" },
          { kind: "json_schema", schema: { type: "object", required: ["category", "priority"], properties: { priority: { enum: ["p0", "p1"] } } } },
        ],
      },
      {
        id: "csv-export-question",
        critical: false,
        input: { message: "Where is the CSV export button?" },
        assertions: [
          { kind: "json_valid" },
          { kind: "json_schema", schema: { type: "object", required: ["category", "priority"] } },
        ],
      },
    ];
    const demoBenchConfig: BenchConfig = {
      feature: "classify_tickets",
      functionId: "classify_tickets",
      targetRootKey: "flagship_model_overprovisioning",
      title: "Ticket Classifier Model Tiering (gpt-4o → gpt-4o-mini / gpt-4.1-nano)",
      monthlyCalls: 120_000,
      budgetUsd: 5.0,
      baseline: {
        name: "baseline",
        description: "Current flagship routing (gpt-4o)",
        adapter: "command",
        command: "demo",
        model: "gpt-4o",
      },
      candidates: [
        {
          name: "mid-tier",
          description: "Downgrade classifier from gpt-4o to gpt-4o-mini",
          adapter: "command",
          command: "demo",
          model: "gpt-4o-mini",
        },
        {
          name: "nano-too-weak",
          description: "Aggressive downgrade to gpt-4.1-nano (tests critical-case veto)",
          adapter: "command",
          command: "demo",
          model: "gpt-4.1-nano",
        },
      ],
    };

    const fakeExec: BenchExecutor = async (variant, tc) => {
      if (variant.name === "baseline") {
        return {
          text: JSON.stringify({ category: tc.critical ? "billing" : "usage", priority: tc.critical ? "p0" : "p3" }),
          modelUsed: "gpt-4o",
          durationMs: 920,
          tokens: { uncachedInput: 1800, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 85, reasoning: 0 },
          costMicroUsd: known(5350),
        };
      }
      if (variant.name === "mid-tier") {
        return {
          text: JSON.stringify({ category: tc.critical ? "billing" : "usage", priority: tc.critical ? "p0" : "p3" }),
          modelUsed: "gpt-4o-mini",
          durationMs: 410,
          tokens: { uncachedInput: 1800, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 82, reasoning: 0 },
          costMicroUsd: known(320),
        };
      }
      // Ultra-cheap model fails critical priority assertion -> REGRESSED hard veto!
      return {
        text: JSON.stringify({ category: "general", priority: "p3" }),
        modelUsed: "gpt-4.1-nano",
        durationMs: 220,
        tokens: { uncachedInput: 1800, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 70, reasoning: 0 },
        costMicroUsd: known(210),
      };
    };

    const catalog = loadPriceCatalog();
    const loadedTraces = loadTraces(tracesPath, catalog, { windowDays: 14 });
    const demoLedger = buildLedger(loadedTraces.llmEvents, catalog);
    const demoCalibration = buildProductionCalibrationFromLedger({
      feature: demoBenchConfig.feature,
      functionId: demoBenchConfig.functionId,
      targetRootKey: demoBenchConfig.targetRootKey,
      ledger: demoLedger,
      toolEvents: loadedTraces.toolEvents,
      findings: rawAudit.findings,
      windowDays: 14,
    });

    const benchOut = await runBench({
      projectPath: workDir,
      config: demoBenchConfig,
      cases: demoCases,
      executor: fakeExec,
      calibrationOverride: demoCalibration,
    });

    const audit = redactAuditReport({
      ...rawAudit,
      verifications: [benchOut.result],
    });

    return { audit, bench: benchOut.result };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

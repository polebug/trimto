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

export interface DemoRunOptions {
  /** Redact synthetic identifiers with share-safe labels (default: true). */
  readonly redact?: boolean;
}

export async function runBuiltInDemo(opts: DemoRunOptions = {}): Promise<DemoRunOutput> {
  const workDir = mkdtempSync(join(tmpdir(), "trimto-demo-"));
  try {
    mkdirSync(join(workDir, "src/agents"), { recursive: true });
    mkdirSync(join(workDir, "src/prompts"), { recursive: true });
    mkdirSync(join(workDir, "src/db"), { recursive: true });
    mkdirSync(join(workDir, "services"), { recursive: true });

    // 1. Prompt builder with volatile timestamp & workspace ID in top prefix (triggers L1-01)
    writeFileSync(
      join(workDir, "src/prompts/support-prompt.ts"),
      `export function getSupportSystemPrompt(workspaceId: string) {
  return \`Current time: \${new Date().toISOString()}
Workspace ID: \${workspaceId}

# Customer Support Copilot Playbook
${"Always follow refund, billing, SLA, and escalation policy rules strictly.\n".repeat(80)}
\`;
}
`,
      "utf8",
    );

    // 2. TypeScript AI SDK agent (support.copilot): Anthropic Sonnet with volatile prefix
    writeFileSync(
      join(workDir, "src/agents/support-copilot.ts"),
      `import { streamText, isStepCount } from 'ai';
import { getSupportSystemPrompt } from '../prompts/support-prompt';

const SUPPORT_MODEL = 'anthropic/claude-sonnet-4-6';

export async function runSupportCopilot(workspaceId: string, messages: unknown[], tools: Record<string, unknown>) {
  return streamText({
    model: SUPPORT_MODEL,
    instructions: getSupportSystemPrompt(workspaceId),
    messages: messages as never,
    stopWhen: isStepCount(12),
    tools: {
      lookupOrder: tools.lookupOrder,
      refundOrder: tools.refundOrder,
      searchDocs: tools.searchDocs,
      escalateTicket: tools.escalateTicket,
    },
    telemetry: { functionId: 'support.copilot' },
  });
}
`,
      "utf8",
    );

    // 3. Uninstrumented stacked-retry Anthropic Opus job with 1h cache writes never reused
    writeFileSync(
      join(workDir, "src/agents/insight-report.ts"),
      `import { generateText } from 'ai';

const REPORT_MODEL = 'anthropic/claude-opus-4-6';

export async function weeklyInsights(snapshot: unknown) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await generateText({
      model: REPORT_MODEL,
      system: \`${"Analyze revenue cohorts, retention curves, and conversion drivers.\n".repeat(120)}\`,
      prompt: JSON.stringify(snapshot),
      maxRetries: 3,
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
    });
    if (res.text) return res.text;
  }
  throw new Error('empty');
}
`,
      "utf8",
    );

    // 4. Python ticket classifier hardcoded on flagship GPT-5.4
    writeFileSync(
      join(workDir, "services/ticket_classifier.py"),
      `from openai import OpenAI

client = OpenAI()
CLASSIFIER_MODEL = "openai/gpt-5.4"

def classify_tickets(ticket_payload: str):
    return client.chat.completions.create(
        model=CLASSIFIER_MODEL,
        messages=[
            {"role": "system", "content": "Classify support ticket into category, priority (p0-p3), and SLA queue JSON."},
            {"role": "user", "content": ticket_payload},
        ],
        response_format={"type": "json_object"},
    )
`,
      "utf8",
    );

    // 5. Drizzle usage table (showcases Log-Source Auto-Discovery)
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

    // 6. Production-scale 14-day synthetic runtime traces (~$9.5k / 14d ≈ $20.5k/mo, 36,600 calls)
    const now = Date.now();
    const traceLines: string[] = [];

    // A) support.copilot (Anthropic claude-sonnet-4-6):
    //    2,400 multi-step sessions × 6 steps = 14,400 calls; steps 3..5 drop warm cache mid-run (<5m) -> L0-14
    for (let r = 0; r < 2400; r++) {
      const runId = `run-sup-${String(r + 1).padStart(4, "0")}`;
      const scopeId = `session-${String((r % 300) + 1).padStart(3, "0")}`;
      const baseTs = now - (13 - (r % 14)) * 86_400_000 + (r % 144) * 600_000;
      for (let s = 0; s < 6; s++) {
        const zeroedMidRun = s >= 3;
        const basePrefix = 78_000 + s * 6_000;
        const cacheRead = zeroedMidRun ? 0 : s === 0 ? 0 : basePrefix - 6_000;
        const cacheWrite5m = s === 0 ? basePrefix : zeroedMidRun ? 12_000 : 6_000;
        const uncachedIn = zeroedMidRun ? basePrefix : 2_400;
        traceLines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(baseTs + s * 6_000).toISOString(),
            run_id: runId,
            session_id: scopeId,
            surface: "support",
            function_id: "support.copilot",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: uncachedIn,
            cached_input_tokens: cacheRead,
            cache_write_input_tokens: cacheWrite5m,
            cache_write_5m_input_tokens: cacheWrite5m,
            output_tokens: 680,
            outcome: "ok",
          }),
        );
      }
    }

    // B) weekly_insights (Anthropic claude-opus-4-6):
    //    4,200 one-shot async jobs paying 2.0x 1h cache writes with 0 reads -> L0-17, plus terminal 4xx retries -> L0-32
    for (let i = 0; i < 4200; i++) {
      const baseTs = now - (13 - (i % 14)) * 86_400_000 + (i % 240) * 350_000;
      const isTerminalErr = i % 7 === 0;
      traceLines.push(
        JSON.stringify({
          kind: "llm_call",
          occurred_at: new Date(baseTs).toISOString(),
          run_id: `run-ins-${i + 1}`,
          session_id: `report-job-${i + 1}`,
          surface: "analytics",
          function_id: "weekly_insights",
          model_id: "anthropic/claude-opus-4-6",
          input_tokens: 18_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 108_000,
          cache_write_1h_input_tokens: 108_000,
          output_tokens: isTerminalErr ? 40 : 1_800,
          outcome: isTerminalErr ? "error" : "ok",
          error_code: isTerminalErr ? "invalid_request_error" : undefined,
          http_status: isTerminalErr ? 400 : 200,
        }),
      );
    }

    // C) classify_tickets (OpenAI gpt-5.4):
    //    18,000 structured classification calls over 14d (~38,600/mo, ~$1,763/mo tiering target)
    for (let i = 0; i < 18000; i++) {
      const baseTs = now - (13 - (i % 14)) * 86_400_000 + (i % 720) * 115_000;
      traceLines.push(
        JSON.stringify({
          kind: "llm_call",
          occurred_at: new Date(baseTs).toISOString(),
          run_id: `run-cls-${i + 1}`,
          session_id: `triage-batch-${Math.floor(i / 40)}`,
          surface: "triage",
          function_id: "classify_tickets",
          model_id: "openai/gpt-5.4",
          input_tokens: 28_000,
          cached_input_tokens: 14_000,
          output_tokens: 480,
          outcome: i % 80 === 0 ? "error" : "ok",
          error_code: i % 80 === 0 ? "schema_validation_error" : undefined,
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

    // 7. Synthetic Replay A/B Benchmark (12 cases, 6 critical) proving IMPROVED (mid-tier) vs REGRESSED (hard veto)
    const caseSpecs: ReadonlyArray<{ readonly id: string; readonly critical: boolean }> = [
      { id: "billing-outage-critical", critical: true },
      { id: "duplicate-charge-refund", critical: true },
      { id: "enterprise-sso-lockout", critical: true },
      { id: "gdpr-data-deletion", critical: true },
      { id: "webhook-500-checkout", critical: true },
      { id: "sla-breach-escalation", critical: true },
      { id: "csv-export-question", critical: false },
      { id: "seat-invite-question", critical: false },
      { id: "invoice-pdf-request", critical: false },
      { id: "dark-mode-toggle", critical: false },
      { id: "api-rate-limit-docs", critical: false },
      { id: "timezone-display-pref", critical: false },
    ];
    const demoCases: BenchCase[] = caseSpecs.map((c) => ({
      id: c.id,
      critical: c.critical,
      input: { message: `Customer ticket: ${c.id}` },
      assertions: [
        { kind: "json_valid" },
        {
          kind: "json_schema",
          schema: {
            type: "object",
            required: ["category", "priority"],
            properties: { priority: { enum: c.critical ? ["p0", "p1"] : ["p2", "p3"] } },
          },
        },
      ],
    }));

    const demoBenchConfig: BenchConfig = {
      feature: "classify_tickets",
      functionId: "classify_tickets",
      targetRootKey: "flagship_model_overprovisioning",
      title: "Ticket Classifier Model Tiering (gpt-5.4 → gpt-5.4-mini / ultra-cheap)",
      monthlyCalls: 38_571,
      budgetUsd: 5.0,
      baseline: {
        name: "baseline",
        description: "Current flagship routing (gpt-5.4)",
        adapter: "command",
        command: "demo",
        model: "openai/gpt-5.4",
      },
      candidates: [
        {
          name: "mid-tier",
          description: "Route ticket triage to gpt-5.4-mini (structured schema)",
          adapter: "command",
          command: "demo",
          model: "openai/gpt-5.4-mini",
        },
        {
          name: "nano-too-weak",
          description: "Aggressive downgrade + hard truncation (critical-case veto test)",
          adapter: "command",
          command: "demo",
          model: "openai/gpt-4.1-nano",
        },
      ],
    };

    const vetoedIds = new Set([
      "billing-outage-critical",
      "duplicate-charge-refund",
      "webhook-500-checkout",
      "sla-breach-escalation",
    ]);

    const fakeExec: BenchExecutor = async (variant, tc) => {
      if (variant.name === "baseline") {
        return {
          text: JSON.stringify({ category: tc.critical ? "incident" : "support", priority: tc.critical ? "p0" : "p3" }),
          modelUsed: "openai/gpt-5.4",
          durationMs: 1180,
          tokens: { uncachedInput: 14_000, cacheRead: 14_000, cacheWriteShort: 0, cacheWriteLong: 0, output: 480, reasoning: 0 },
          costMicroUsd: known(45_700),
        };
      }
      if (variant.name === "mid-tier") {
        return {
          text: JSON.stringify({ category: tc.critical ? "incident" : "support", priority: tc.critical ? "p0" : "p3" }),
          modelUsed: "openai/gpt-5.4-mini",
          durationMs: 490,
          tokens: { uncachedInput: 14_000, cacheRead: 14_000, cacheWriteShort: 0, cacheWriteLong: 0, output: 460, reasoning: 0 },
          costMicroUsd: known(13_620),
        };
      }
      // Ultra-cheap model fails 4 of 6 critical cases -> REGRESSED hard veto!
      const failedCrit = tc.critical && vetoedIds.has(tc.id);
      return {
        text: JSON.stringify({ category: "general", priority: failedCrit ? "p3" : tc.critical ? "p1" : "p3" }),
        modelUsed: "openai/gpt-4.1-nano",
        durationMs: 240,
        tokens: { uncachedInput: 14_000, cacheRead: 14_000, cacheWriteShort: 0, cacheWriteLong: 0, output: 240, reasoning: 0 },
        costMicroUsd: known(3_850),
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

    const merged: AuditReport = {
      ...rawAudit,
      projectPath: "demo-ai-app",
      verifications: [benchOut.result],
    };

    const audit = opts.redact === false ? merged : redactAuditReport(merged);
    return { audit, bench: benchOut.result };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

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

# Customer Support Agent Playbook
${"Always follow refund, billing, SLA, and escalation policy rules strictly.\n".repeat(80)}
\`;
}
`,
      "utf8",
    );

    // 2. module-1 (TS multi-turn agent on Claude Sonnet): mid-run cache zeroing (L0-14),
    //    oversized raw tool outputs (L0-29), volatile system prefix (L1-01), cold history cache writes (L2-10)
    writeFileSync(
      join(workDir, "src/agents/support-copilot.ts"),
      `import { streamText, isStepCount } from 'ai';
import { getSupportSystemPrompt } from '../prompts/support-prompt';

const SUPPORT_MODEL = 'anthropic/claude-sonnet-4-6';

export async function runSupportAgent(workspaceId: string, messages: unknown[], tools: Record<string, unknown>) {
  return streamText({
    model: SUPPORT_MODEL,
    instructions: getSupportSystemPrompt(workspaceId),
    messages: messages as never,
    stopWhen: isStepCount(12),
    tools: {
      searchRecords: tools.searchRecords,
      lookupOrder: tools.lookupOrder,
      refundOrder: tools.refundOrder,
      escalateTicket: tools.escalateTicket,
    },
    telemetry: { functionId: 'module-1' },
  });
}
`,
      "utf8",
    );

    // 3. module-2 (TS background worker on Claude Sonnet): manual retry loop stacked on SDK maxRetries
    //    + repeated terminal 400 error retries (L0-32)
    writeFileSync(
      join(workDir, "src/agents/batch-worker.ts"),
      `import { generateText } from 'ai';

const WORKER_MODEL = 'anthropic/claude-sonnet-4-6';

export async function runBatchWorker(payload: unknown) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await generateText({
      model: WORKER_MODEL,
      system: "Extract normalized account metrics and anomaly flags in JSON.",
      prompt: JSON.stringify(payload),
      maxRetries: 3,
      telemetry: { functionId: 'module-2' },
    });
    if (res.text) return res.text;
  }
  throw new Error('empty');
}
`,
      "utf8",
    );

    // 4. module-3 (Python ticket classifier hardcoded on flagship GPT-5.4 -> L2-01 bench verified + hard veto)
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

    // 6. Realistic 14-day synthetic runtime traces (~$9.5k / 14d ≈ $20k/mo) with strictly monotonic timestamps
    //    covering the 5 most universal AI agent waste patterns (zero niche filler, zero timestamp collisions).
    const now = Date.now();
    const start14d = now - 14 * 86_400_000;
    const traceLines: string[] = [];

    // A) module-1 (Multi-turn support agent, Claude Sonnet 4.6):
    //    3,000 multi-step runs × 5 steps = 15,000 calls:
    //    - High step-0 cold history cache writes (110k tokens after >5m gap) -> L2-10 (~$2.9k/14d pool)
    //    - Oversized 48 KB raw tool payload (`search_records`) entering step 1 & re-read across 4 steps -> L0-29 (~$1.3k/14d pool)
    //    - Steps 3..4 drop warm cache read mid-run within <5m -> L0-14 (provable ~$1,250/14d savings!)
    const supStepMs = Math.floor((14 * 86_400_000) / 3_000);
    for (let r = 0; r < 3_000; r++) {
      const runId = `run-m1-${String(r + 1).padStart(4, "0")}`;
      const sessionId = `session-${String((r % 400) + 1).padStart(3, "0")}`;
      const baseTs = start14d + r * supStepMs;
      const hasMidRunZero = r % 2 === 0;

      for (let s = 0; s < 5; s++) {
        const ts = baseTs + s * 6_000;
        // Step 0 writes 110k cold history; Step 1 ingests +12k tokens from a 48KB raw tool result
        const stepInTotal = s === 0 ? 110_000 : 110_000 + 12_000 + (s - 1) * 2_000;
        const zeroedMidRun = hasMidRunZero && s >= 3;
        const cacheRead = s === 0 || zeroedMidRun ? 0 : stepInTotal - (s === 1 ? 12_000 : 2_000);
        const cacheWrite5m = s === 0 ? 110_000 : zeroedMidRun ? 12_000 : s === 1 ? 12_000 : 2_000;
        const uncachedIn = zeroedMidRun ? stepInTotal - 12_000 : 1_800;

        traceLines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(ts).toISOString(),
            run_id: runId,
            session_id: sessionId,
            cache_scope_key: sessionId,
            surface: "support",
            function_id: "module-1",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: uncachedIn,
            cached_input_tokens: cacheRead,
            cache_write_input_tokens: cacheWrite5m,
            cache_write_5m_input_tokens: cacheWrite5m,
            output_tokens: 620,
            outcome: "ok",
          }),
        );

        // Emit explicit 48 KB raw tool dump between Step 0 and Step 1 (verified entering model context)
        if (s === 0) {
          traceLines.push(
            JSON.stringify({
              kind: "tool_call",
              occurred_at: new Date(ts + 2_000).toISOString(),
              run_id: runId,
              function_id: "module-1",
              tool_name: "search_records",
              output_bytes: 49_152,
              entered_model_tokens: 12_000,
              outcome: "ok",
            }),
          );
        }
      }
    }

    // B) module-2 (Background analysis worker, Claude Sonnet 4.6):
    //    2,400 normal runs + 350 failed traces that retry identical terminal 400 errors 3x -> L0-32 Exact Counterfactual (E)!
    const m2StepMs = Math.floor((14 * 86_400_000) / 2_750);
    for (let i = 0; i < 2_750; i++) {
      const baseTs = start14d + i * m2StepMs + 1_500;
      const isFailedRetryTrace = i % 8 === 0;
      const runId = `run-m2-${String(i + 1).padStart(4, "0")}`;
      if (isFailedRetryTrace) {
        // 3 identical 400 invalid_request_error attempts inside same trace -> attempts 2 & 3 are exact avoidable waste (E)!
        for (let attempt = 0; attempt < 3; attempt++) {
          traceLines.push(
            JSON.stringify({
              kind: "llm_call",
              occurred_at: new Date(baseTs + attempt * 1_500).toISOString(),
              run_id: runId,
              session_id: runId,
              cache_scope_key: runId,
              surface: "worker",
              function_id: "module-2",
              model_id: "anthropic/claude-sonnet-4-6",
              input_tokens: 42_000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 40,
              outcome: "error",
              error_code: "400_invalid_request_error",
            }),
          );
        }
      } else {
        traceLines.push(
          JSON.stringify({
            kind: "llm_call",
            occurred_at: new Date(baseTs).toISOString(),
            run_id: runId,
            session_id: runId,
            cache_scope_key: runId,
            surface: "worker",
            function_id: "module-2",
            model_id: "anthropic/claude-sonnet-4-6",
            input_tokens: 16_000,
            cached_input_tokens: 28_000,
            cache_write_input_tokens: 0,
            output_tokens: 850,
            outcome: "ok",
          }),
        );
      }
    }

    // C) module-3 (Structured ticket classification on flagship OpenAI gpt-5.4):
    //    22,000 calls over 14d (~$2,160/14d ≈ $4,630/mo, ONLY flagship workflow -> clean 1:1 bench verification!)
    const m3StepMs = Math.floor((14 * 86_400_000) / 22_000);
    for (let i = 0; i < 22_000; i++) {
      const baseTs = start14d + i * m3StepMs + 300;
      traceLines.push(
        JSON.stringify({
          kind: "llm_call",
          occurred_at: new Date(baseTs).toISOString(),
          run_id: `run-m3-${i + 1}`,
          session_id: `triage-batch-${Math.floor(i / 40)}`,
          cache_scope_key: `triage-batch-${Math.floor(i / 40)}`,
          surface: "triage",
          function_id: "module-3",
          model_id: "openai/gpt-5.4",
          input_tokens: 28_000,
          cached_input_tokens: 14_000,
          output_tokens: 480,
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

    // 7. Synthetic Replay A/B Benchmark (12 cases, 6 critical) on module-3 proving IMPROVED (mid-tier) vs REGRESSED (hard veto)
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
      feature: "module-3",
      functionId: "module-3",
      targetRootKey: "flagship_model_overprovisioning",
      title: "Ticket Classifier Model Tiering (gpt-5.4 → gpt-5.4-mini / ultra-cheap)",
      monthlyCalls: 47_143,
      budgetUsd: 2.0,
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
      cases: demoCases,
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
      projectPath: "acme-ai-agents",
      verifications: [benchOut.result],
    };

    const audit = opts.redact === false ? merged : redactAuditReport(merged);
    return { audit, bench: benchOut.result };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

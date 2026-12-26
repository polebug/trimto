import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { totalTokensOf } from "../core/ledger.js";
import { loadPriceCatalog } from "../core/pricing.js";
import { redactBenchResult } from "../core/redact.js";
import {
  type BenchCase,
  type BenchCaseOutcome,
  type BenchConfig,
  type BenchResult,
  type BenchVariantConfig,
  type BenchVariantSummary,
  known,
  unavailable,
} from "../core/types.js";
import { evaluateVariantVerdict, percentile } from "../core/verdict.js";
import type { ReportLang } from "../report/explain.js";
import { exportHtmlToPdf } from "../report/pdf.js";
import { renderBenchHtml, renderBenchMarkdown } from "../report/render-bench.js";
import { type BenchExecutor, defaultBenchExecutor } from "./adapters.js";
import { evaluateAssertions } from "./assertions.js";

export interface RunBenchOptions {
  readonly projectPath: string;
  readonly config: BenchConfig;
  readonly cases: BenchCase[];
  readonly executor?: BenchExecutor;
  readonly calibrationOverride?: BenchConfig["calibration"];
  readonly outDir?: string;
  readonly lang?: ReportLang;
  readonly noPdf?: boolean;
  readonly share?: boolean;
}

export interface RunBenchArtifacts {
  readonly result: BenchResult;
  readonly runDir?: string;
  readonly pdfPath?: string;
  readonly mdPath?: string;
}

function summarizeVariant(
  variant: BenchVariantConfig,
  outcomes: BenchCaseOutcome[],
): BenchVariantSummary {
  const passed = outcomes.filter((o) => o.passed).length;
  const criticalOutcomes = outcomes.filter((o) => o.critical);
  const criticalPassed = criticalOutcomes.filter((o) => o.passed).length;
  const totalTokens = outcomes.reduce((s, o) => s + totalTokensOf(o.tokens), 0);

  let hasCost = outcomes.length > 0;
  let costSum = 0;
  for (const o of outcomes) {
    if (o.costMicroUsd.kind === "known") costSum += o.costMicroUsd.value;
    else hasCost = false;
  }

  const durations = outcomes.map((o) => o.durationMs);
  return {
    name: variant.name,
    description: variant.description,
    modelLabel: variant.model ?? variant.adapter,
    passed,
    total: outcomes.length,
    passRate: outcomes.length > 0 ? passed / outcomes.length : 0,
    criticalPassed,
    criticalTotal: criticalOutcomes.length,
    totalTokens,
    totalCostMicroUsd: hasCost ? known(costSum) : unavailable("partial_or_missing_cost"),
    costPerPassedMicroUsd:
      hasCost && passed > 0 ? known(Math.round(costSum / passed)) : unavailable(passed === 0 ? "zero_passed" : "missing_cost"),
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    outcomes,
  };
}

export async function runBench(opts: RunBenchOptions): Promise<RunBenchArtifacts> {
  const catalog = loadPriceCatalog();
  const executor = opts.executor ?? defaultBenchExecutor;
  const timeoutSec = opts.config.timeoutSec ?? 60;
  const budgetMicroUsd = Math.round(opts.config.budgetUsd * 1_000_000);
  const ts = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
  const runId = `${ts}-${randomBytes(2).toString("hex")}`;

  const allVariants: BenchVariantConfig[] = [opts.config.baseline, ...opts.config.candidates];
  const outcomesByVariant = new Map<string, BenchCaseOutcome[]>();
  for (const v of allVariants) outcomesByVariant.set(v.name, []);

  let totalSpendMicroUsd = 0;
  let budgetTripped = false;

  // Interleaved AB / BA execution per case to cancel provider cache/latency drift
  for (let i = 0; i < opts.cases.length; i++) {
    const tc = opts.cases[i];
    const order = i % 2 === 0 ? allVariants : [...allVariants].reverse();

    for (const variant of order) {
      if (totalSpendMicroUsd >= budgetMicroUsd) {
        budgetTripped = true;
        break;
      }

      const execOut = await executor(variant, tc, opts.projectPath, timeoutSec, catalog);
      const staticOverheadMicro =
        variant.overheadCostPerCallUsd && variant.overheadCostPerCallUsd > 0
          ? Math.round(variant.overheadCostPerCallUsd * 1_000_000)
          : 0;
      const reportedOverheadMicro = execOut.overheadCostMicroUsd ?? 0;
      const overheadCostMicroUsd = reportedOverheadMicro > 0 ? reportedOverheadMicro : staticOverheadMicro;
      const effectiveCostMicroUsd =
        execOut.costMicroUsd.kind === "known"
          ? known(execOut.costMicroUsd.value + overheadCostMicroUsd)
          : execOut.costMicroUsd;

      if (effectiveCostMicroUsd.kind === "known") {
        totalSpendMicroUsd += effectiveCostMicroUsd.value;
      }

      const evalRes = execOut.error
        ? { passed: false, failedAssertions: [`execution_error: ${execOut.error}`] }
        : evaluateAssertions(
            tc.assertions,
            {
              text: execOut.text,
              parsedJson: execOut.parsedJson,
              toolCalls: execOut.toolCalls,
              outputTokens: execOut.tokens.output,
            },
            opts.projectPath,
          );

      outcomesByVariant.get(variant.name)!.push({
        caseId: tc.id,
        critical: Boolean(tc.critical),
        passed: evalRes.passed,
        failedAssertions: evalRes.failedAssertions,
        durationMs: execOut.durationMs,
        tokens: execOut.tokens,
        costMicroUsd: effectiveCostMicroUsd,
        ...(overheadCostMicroUsd > 0 ? { overheadCostMicroUsd } : {}),
        error: execOut.error,
        outputPreview: execOut.text.slice(0, 180),
      });
      if (process.stderr.isTTY) {
        const doneCount = Array.from(outcomesByVariant.values()).reduce((s, a) => s + a.length, 0);
        const totalRuns = opts.cases.length * allVariants.length;
        const costTxt =
          effectiveCostMicroUsd.kind === "known" ? `$${(effectiveCostMicroUsd.value / 1_000_000).toFixed(4)}` : "n/a";
        process.stderr.write(
          `[${doneCount}/${totalRuns}] ${tc.id} · ${variant.name} → ${evalRes.passed ? "PASS" : "FAIL"} (${costTxt})\n`,
        );
      }

      if (totalSpendMicroUsd >= budgetMicroUsd) {
        budgetTripped = true;
        break;
      }
    }
    if (budgetTripped) break;
  }

  const baselineSummary = summarizeVariant(
    opts.config.baseline,
    outcomesByVariant.get(opts.config.baseline.name)!,
  );
  const candidateSummaries = opts.config.candidates.map((c) =>
    summarizeVariant(c, outcomesByVariant.get(c.name)!),
  );
  const activeCalibration = opts.calibrationOverride ?? opts.config.calibration;
  const verdicts = candidateSummaries.map((cs, idx) =>
    evaluateVariantVerdict(baselineSummary, cs, {
      budgetTripped,
      monthlyCalls: activeCalibration?.prodMonthlyVolume ?? opts.config.monthlyCalls,
      eligibleShare: opts.config.eligibleShare,
      targetRootKey: opts.config.targetRootKey,
      calibration: activeCalibration,
      variantConfig: opts.config.candidates[idx],
    }),
  );

  let result: BenchResult = {
    schemaVersion: "trimto.bench.v2",
    runId,
    generatedAt: new Date().toISOString(),
    projectPath: resolve(opts.projectPath),
    feature: opts.config.feature,
    functionId: opts.config.functionId,
    targetRootKey: opts.config.targetRootKey,
    title: opts.config.title,
    monthlyCalls: activeCalibration?.prodMonthlyVolume ?? opts.config.monthlyCalls,
    ...(activeCalibration ? { calibration: activeCalibration } : {}),
    budgetUsd: opts.config.budgetUsd,
    budgetTripped,
    totalSpendMicroUsd,
    baseline: baselineSummary,
    candidates: candidateSummaries,
    verdicts,
  };

  if (opts.share) result = redactBenchResult(result);

  if (!opts.outDir) {
    return { result };
  }

  const lang = opts.lang ?? "en";
  const runDir = join(resolve(opts.outDir), runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "result.json"), JSON.stringify(result, null, 2), "utf8");
  const mdPath = join(runDir, "report.md");
  writeFileSync(mdPath, renderBenchMarkdown(result, lang), "utf8");
  const html = renderBenchHtml(result, lang);
  writeFileSync(join(runDir, "report.html"), html, "utf8");

  let pdfPath: string | undefined;
  if (!opts.noPdf) {
    const exp = exportHtmlToPdf(html, join(runDir, "report.pdf"));
    pdfPath = exp.outPath;
  }

  return { result, runDir, pdfPath, mdPath };
}

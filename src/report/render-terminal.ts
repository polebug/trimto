import { totalTokensOf } from "../core/ledger.js";
import { formatUsd, formatUsdCompact } from "../core/pricing.js";
import type { AuditReport, BenchResult, RepoScanResult } from "../core/types.js";
import { type ReportLang, groupFindingsByRootCause } from "./explain.js";
import {
  formatCalibrationFlag,
  formatSavingsRangeCompact,
  rankCandidates,
  verdictLabel,
} from "./render-bench.js";

function fmtTok(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(abs / 1_000).toFixed(1)}k`;
  return String(Math.round(abs));
}

export function renderScanTerminal(scan: RepoScanResult): string {
  const lines: string[] = [];
  lines.push(`TrimTo Scan · ${scan.projectPath}`);
  lines.push(
    `Scanned ${scan.filesScanned} files (TS ${scan.languageCounts.ts}, JS ${scan.languageCounts.js}, Py ${scan.languageCounts.py}) in ${scan.elapsedMs}ms`,
  );
  lines.push("");

  lines.push(`LLM CALLSITES (${scan.callsites.length})`);
  if (scan.callsites.length === 0) {
    lines.push("  No LLM SDK callsites detected.");
  } else {
    for (const cs of scan.callsites.slice(0, 20)) {
      const tel = cs.hasTelemetry ? "telemetry=ok" : "telemetry=missing";
      const tools =
        cs.boundToolCount > 0
          ? ` · tools=${cs.boundToolCount}${cs.usesDeferredTools || cs.usesCodeMode ? "(deferred)" : ""}`
          : "";
      lines.push(
        `  · ${cs.file}:${cs.line}  [${cs.sdk} ${cs.operation}]  model=${cs.modelId ?? "dynamic"}${cs.functionId ? `  fn=${cs.functionId}` : ""}${tools}  (${tel})`,
      );
    }
    if (scan.callsites.length > 20) {
      lines.push(`  … +${scan.callsites.length - 20} more callsites`);
    }
  }

  lines.push("");
  lines.push(`DISCOVERED LOG & TELEMETRY SOURCES (${scan.logSources.length})`);
  if (scan.logSources.length === 0) {
    lines.push("  None detected. Run `trimto audit .` for static-only findings, or pass `--traces <file>`.");
  } else {
    for (const ls of scan.logSources) {
      const perm = ls.requiresPermission ? "[ask permission]" : "[local]";
      lines.push(`  · ${ls.name} ${perm}  (${ls.file}${ls.line ? `:${ls.line}` : ""})`);
      for (const qe of (ls.queryEntrypoints ?? []).slice(0, 2)) {
        lines.push(`    query entrypoint: ${qe.label} (${qe.file}${qe.line ? `:${qe.line}` : ""})`);
      }
      lines.push(`    export: ${ls.exportRecipe}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function renderAuditTerminal(report: AuditReport, lang: ReportLang = "en"): string {
  const lines: string[] = [];
  const totalCost = report.overall.costMicroUsd.kind === "known" ? report.overall.costMicroUsd.value : 0;
  const { allMajor } = groupFindingsByRootCause(report.findings, totalCost, lang);
  const verifications = report.verifications ?? [];

  lines.push(`TrimTo Audit · ${report.projectPath}`);
  if (report.mode === "full") {
    lines.push(
      `Window: ${report.windowDays}d · Est. Spend: ${formatUsd(totalCost)} · Tokens: ${fmtTok(totalTokensOf(report.overall.tokens))} · Calls: ${report.overall.calls.toLocaleString("en-US")} · Callsites: ${report.scan.callsites.length}`,
    );
  } else {
    lines.push(
      `Static-Only Mode · Files: ${report.scan.filesScanned} · Callsites: ${report.scan.callsites.length} · Log Sources Found: ${report.scan.logSources.length}`,
    );
  }

  if (allMajor.length > 0) {
    lines.push("");
    lines.push("OPTIMIZATION & VERIFICATION SUMMARY");
    for (const g of allMajor) {
      const attached = verifications.filter(
        (v) =>
          v.targetRootKey === g.rootKey ||
          (!v.targetRootKey &&
            g.features.includes(v.feature) &&
            (g.rootKey === "flagship_model_overprovisioning" || g.rootKey === "excessive_reasoning_budget")),
      );
      let tag = g.verificationGate === "replay_required" ? "UNVERIFIED" : "NO REPLAY";
      if (attached.length > 0) {
        const anyPass = attached.some((v) => v.verdicts.some((vd) => vd.verdict === "IMPROVED"));
        tag = anyPass ? "VERIFIED:SHIP" : "VERIFIED:BLOCKED";
      }
      const spend = g.totalSpendMicroUsd !== null ? formatUsdCompact(g.totalSpendMicroUsd) : "—";
      const sav = g.savingsRangeMicroUsd
        ? `${formatUsdCompact(g.savingsRangeMicroUsd[0])}–${formatUsdCompact(g.savingsRangeMicroUsd[1])}`
        : "—";
      const after =
        g.totalSpendMicroUsd !== null && g.savingsRangeMicroUsd
          ? `${formatUsdCompact(Math.max(0, g.totalSpendMicroUsd - g.savingsRangeMicroUsd[1]))}–${formatUsdCompact(Math.max(0, g.totalSpendMicroUsd - g.savingsRangeMicroUsd[0]))}`
          : "—";
      lines.push(
        spend !== "—"
          ? `  ${g.refNum} [${tag} · ${g.severity.toUpperCase()}] ${g.title}\n      ${report.windowDays}d ${spend} → After ${after} · Est. Save ${sav}`
          : `  ${g.refNum} [${tag} · ${g.severity.toUpperCase()}] ${g.title}`,
      );
      for (const v of attached) {
        for (const { summary: c, verdict: vd } of rankCandidates(v)) {
          const delta =
            vd.costPerPassedDeltaPct !== null
              ? ` (${vd.costPerPassedDeltaPct >= 0 ? "+" : ""}${vd.costPerPassedDeltaPct.toFixed(1)}%)`
              : "";
          const calNote =
            vd.calibratedMonthly && vd.verdict === "IMPROVED"
              ? ` · prod-calibrated save ${formatSavingsRangeCompact(vd.calibratedMonthly.savingsRangeMicroUsd)}/mo (eff. -${vd.calibratedMonthly.effectiveReductionPctRange[0].toFixed(0)}%–${vd.calibratedMonthly.effectiveReductionPctRange[1].toFixed(0)}%)`
              : "";
          lines.push(
            `      ↳ [${verdictLabel(vd.verdict, "en")}] ${c.description ?? c.name} (${c.passed}/${c.total} pass, ${c.costPerPassedMicroUsd.kind === "known" ? formatUsd(c.costPerPassedMicroUsd.value) : "—"}/pass${delta}${calNote})`,
          );
        }
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

export function renderBenchTerminal(result: BenchResult): string {
  const lines: string[] = [];
  lines.push(`TrimTo Bench · ${result.feature} (${result.runId})`);
  lines.push(
    `Spend: ${formatUsd(result.totalSpendMicroUsd)} / $${result.budgetUsd.toFixed(2)} budget${result.budgetTripped ? " [BUDGET TRIPPED]" : ""}`,
  );
  lines.push("");
  lines.push(
    `  baseline  ${result.baseline.name} (${result.baseline.modelLabel}): ${result.baseline.passed}/${result.baseline.total} pass · ${result.baseline.costPerPassedMicroUsd.kind === "known" ? formatUsd(result.baseline.costPerPassedMicroUsd.value) : "—"}/pass`,
  );
  for (const c of result.candidates) {
    const v = result.verdicts.find((x) => x.variantName === c.name);
    const calStr =
      v?.calibratedMonthly && v.verdict === "IMPROVED"
        ? ` · prod save ${formatSavingsRangeCompact(v.calibratedMonthly.savingsRangeMicroUsd)}/mo`
        : "";
    lines.push(
      `  ${(v?.verdict ?? "—").padEnd(19)} ${c.name} (${c.modelLabel}): ${c.passed}/${c.total} pass · ${c.costPerPassedMicroUsd.kind === "known" ? formatUsd(c.costPerPassedMicroUsd.value) : "—"}/pass${calStr}`,
    );
    const flags = v?.calibratedMonthly?.flags ?? v?.calibrationFlags ?? [];
    if (flags.length > 0 && v?.verdict !== "REGRESSED") {
      const skew = v?.calibratedMonthly?.sampleSkewRatio ?? null;
      lines.push(`                      calibration: ${flags.map((f) => formatCalibrationFlag(f, skew, "en")).join(" · ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

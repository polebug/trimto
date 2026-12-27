import { totalTokensOf } from "../core/ledger.js";
import { formatUsd, formatUsdCompact } from "../core/pricing.js";
import type { AuditReport, BenchResult, ReplayResult, RepoScanResult } from "../core/types.js";
import { type ReportLang, groupFindingsByRootCause } from "./explain.js";
import {
  formatCalibrationFlag,
  formatSavingsRangeCompact,
  rankCandidates,
  verdictLabel,
} from "./render-bench.js";
import { rankReplayCandidates } from "./render-replay.js";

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
  const replays = report.replays ?? [];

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

  if (report.ledgerHealth && report.ledgerHealth.issues.length > 0) {
    lines.push("");
    lines.push("LEDGER HEALTH (EXCLUDED FROM SAVINGS)");
    for (const iss of report.ledgerHealth.issues) {
      lines.push(`  · [${iss.ruleId ?? "LEDGER"}] ${iss.title}`);
    }
  }

  if (allMajor.length > 0) {
    lines.push("");
    lines.push("OPTIMIZATION & VERIFICATION SUMMARY (RANKED L0 → L1 → L2)");
    for (const g of allMajor) {
      const attachedBench = verifications.filter(
        (v) =>
          v.targetRootKey === g.rootKey ||
          (!v.targetRootKey &&
            g.features.includes(v.feature) &&
            (g.rootKey === "flagship_model_overprovisioning" || g.rootKey === "excessive_reasoning_budget")),
      );
      const attachedReplay = replays.filter(
        (r) => r.targetRootKey === g.rootKey || (!r.targetRootKey && g.features.includes(r.feature)),
      );
      let tag = g.verificationGate === "replay_required" ? "UNVERIFIED" : "NO REPLAY";
      if (attachedBench.length > 0 || attachedReplay.length > 0) {
        const replayBlocked =
          attachedReplay.length > 0 &&
          !attachedReplay.some((r) => r.verdicts.some((v) => v.verdict === "COST_VERIFIED"));
        const benchBlocked =
          attachedBench.length > 0 &&
          !attachedBench.some((v) => v.verdicts.some((vd) => vd.verdict === "IMPROVED"));
        tag = replayBlocked || benchBlocked ? "VERIFIED:BLOCKED" : "VERIFIED:SHIP";
      }
      const spend = g.totalSpendMicroUsd !== null ? formatUsdCompact(g.totalSpendMicroUsd) : "—";
      const sav = g.savingsRangeMicroUsd
        ? `${formatUsdCompact(g.savingsRangeMicroUsd[0])}${g.savingsRangeMicroUsd[0] === g.savingsRangeMicroUsd[1] ? "" : `–${formatUsdCompact(g.savingsRangeMicroUsd[1])}`}`
        : "—";
      const after =
        g.totalSpendMicroUsd !== null && g.savingsRangeMicroUsd
          ? `${formatUsdCompact(Math.max(0, g.totalSpendMicroUsd - g.savingsRangeMicroUsd[1]))}${g.savingsRangeMicroUsd[0] === g.savingsRangeMicroUsd[1] ? "" : `–${formatUsdCompact(Math.max(0, g.totalSpendMicroUsd - g.savingsRangeMicroUsd[0]))}`}`
          : "—";
      const econLine =
        spend !== "—" && sav !== "—"
          ? `\n      ${report.windowDays}d ${spend} → After ${after} · Save ${sav} (${g.economicEvidence})`
          : spend !== "—"
            ? `\n      ${report.windowDays}d Addressable Spend Pool: ${spend} (A · Pending Replay/Bench)`
            : "";
      lines.push(
        `  ${g.refNum} [${g.uxLevel} · ${tag} · ${g.severity.toUpperCase()}] ${g.title}${econLine}`,
      );
      for (const r of attachedReplay) {
        for (const { summary: c, verdict: v } of rankReplayCandidates(r)) {
          const sign = v.dailyDeltaMicroUsd >= 0 ? "+" : "-";
          lines.push(
            `      ↳ [REPLAY:${v.verdict}] ${c.description ?? c.name} (${sign}${formatUsd(Math.abs(v.dailyDeltaMicroUsd))}/day, ${v.dailyDeltaPct >= 0 ? "+" : ""}${v.dailyDeltaPct.toFixed(1)}% · ${r.daysCovered}d timeline)`,
          );
        }
      }
      for (const v of attachedBench) {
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

export function renderReplayTerminal(result: ReplayResult): string {
  const lines: string[] = [];
  const fit =
    result.baselineFitErrorPct !== null
      ? `${result.baselineFitErrorPct >= 0 ? "+" : ""}${result.baselineFitErrorPct.toFixed(2)}%`
      : "n/a";
  lines.push(`TrimTo Multi-Day Replay · ${result.feature} (${result.runId})`);
  lines.push(
    `Span: ${result.daysCovered}d · Events: ${result.eventsReplayed.toLocaleString("en-US")} · Sessions: ${result.sessionsReplayed.toLocaleString("en-US")} · Capability: ${result.capability} · Baseline Fit: ${fit} · LLM Cost: $0.00`,
  );
  lines.push("");
  const days = Math.max(1 / 24, result.daysCovered);
  const baseCw = Math.round(result.baseline.bucketsMicroUsd.cacheWrite / days);
  lines.push(
    `  BASELINE            ${result.baseline.name}: ${formatUsd(result.baseline.dailyCostMicroUsd)}/day (cache_write ${formatUsd(baseCw)}/day, warm evictions ${result.baseline.warmPrefixEvictions})`,
  );
  for (const { summary: c, verdict: v } of rankReplayCandidates(result)) {
    const sign = v.dailyDeltaMicroUsd >= 0 ? "+" : "-";
    const cw = Math.round(c.bucketsMicroUsd.cacheWrite / days);
    const ov = Math.round(c.bucketsMicroUsd.overhead / days);
    lines.push(
      `  ${v.verdict.padEnd(19)} ${c.name}: ${formatUsd(c.dailyCostMicroUsd)}/day (${sign}${formatUsd(Math.abs(v.dailyDeltaMicroUsd))}/day, ${v.dailyDeltaPct >= 0 ? "+" : ""}${v.dailyDeltaPct.toFixed(1)}% · cw ${formatUsd(cw)}/d · ov ${formatUsd(ov)}/d · warm evict ${c.warmPrefixEvictions})`,
    );
    for (const r of v.reasons) lines.push(`                      ↳ ${r}`);
  }
  return `${lines.join("\n")}\n`;
}

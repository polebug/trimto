import { formatUsd, formatUsdCompact } from "../core/pricing.js";
import type {
  BenchCalibrationFlag,
  BenchResult,
  BenchVariantSummary,
  BenchVariantVerdict,
  Value,
} from "../core/types.js";
import type { ReportLang } from "./explain.js";

export function formatCalibrationFlag(
  flag: BenchCalibrationFlag,
  skewRatio: number | null,
  lang: ReportLang,
): string {
  const zh = lang === "zh";
  switch (flag) {
    case "SAMPLE_SKEW":
      return zh
        ? `样本偏重 ${skewRatio ? `${skewRatio.toFixed(1)}×` : ""}（已按生产切片锚定）`
        : `sample skew ${skewRatio ? `${skewRatio.toFixed(1)}×` : ""} (trace-anchored)`;
    case "COLD_CACHE_BIAS":
      return zh ? "本地冷缓存偏差（已按热缓存折算）" : "cold-cache bias (warm-cache calibrated)";
    case "UNACCOUNTED_OVERHEAD":
      return zh ? "含未计辅助开销缓冲" : "unreported overhead buffer";
    case "SMALL_SAMPLE":
      return zh ? "小样本 (<10)" : "small sample (<10)";
    case "UNANCHORED":
      return zh ? "未锚定生产日志（请传 --traces 校准）" : "unanchored (pass --traces to calibrate)";
  }
}

export function formatSavingsRangeCompact(range: readonly [number, number]): string {
  const [lo, hi] = range;
  if (Math.abs(hi - lo) < 500_000 || formatUsdCompact(lo) === formatUsdCompact(hi)) {
    return formatUsdCompact(hi);
  }
  return `${formatUsdCompact(lo)}–${formatUsdCompact(hi)}`;
}

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function fmtTok(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return `${sign}${Math.round(abs)}`;
}

function fmtUsdVal(v: Value<number>): string {
  return v.kind === "known" ? formatUsd(v.value) : "—";
}

export function verdictLabel(v: BenchVariantVerdict["verdict"], lang: ReportLang): string {
  const zh = lang === "zh";
  switch (v) {
    case "IMPROVED":
      return zh ? "建议上线" : "RECOMMENDED";
    case "REGRESSED":
      return zh ? "不可上线" : "REJECTED";
    case "NEUTRAL_OR_TRADEOFF":
      return zh ? "待权衡" : "TRADEOFF";
    case "INCOMPLETE":
      return zh ? "未完成" : "INCOMPLETE";
  }
}

function verdictPill(v: BenchVariantVerdict["verdict"], lang: ReportLang): string {
  const cls =
    v === "IMPROVED"
      ? "pill-green"
      : v === "REGRESSED"
        ? "pill-red"
        : v === "NEUTRAL_OR_TRADEOFF"
          ? "pill-amber"
          : "pill-gray";
  return `<span class="pill ${cls}">${verdictLabel(v, lang)}</span>`;
}

export function localizeReason(reason: string, lang: ReportLang): string {
  if (lang !== "zh") return reason;
  let m: RegExpExecArray | null;
  if ((m = /^Critical case regression \(hard veto\): (.+)$/.exec(reason))) {
    return `核心用例退化（硬否决拦截）：${m[1]}`;
  }
  if ((m = /^Pass count dropped \((\d+)\/(\d+) vs baseline (\d+)\/(\d+)\)$/.exec(reason))) {
    return `总通过率下滑（${m[1]}/${m[2]}，低于基线 ${m[3]}/${m[4]}）`;
  }
  if ((m = /^Quality held \((\d+)\/(\d+)\) with Cost\/Pass (-?[\d.]+)% lower$/.exec(reason))) {
    return `通过率持平（${m[1]}/${m[2]}），单次通过成本降低 ${Math.abs(Number(m[3])).toFixed(1)}%`;
  }
  if ((m = /^Quality held \((\d+)\/(\d+)\) with negligible cost delta \(([-+]?[\d.]+)%\)$/.exec(reason))) {
    return `通过率持平（${m[1]}/${m[2]}），但成本变化不明显（${m[3]}%）`;
  }
  if ((m = /^Same pass count \((\d+)\/(\d+)\) but Cost\/Pass increased \+?([\d.]+)%/.exec(reason))) {
    return `通过率持平（${m[1]}/${m[2]}），但单次通过成本反增 +${m[3]}%`;
  }
  if ((m = /^Cost\/Pass increased by \+?([\d.]+)%/.exec(reason))) {
    return `单次通过成本不降反增 +${m[1]}%`;
  }
  if (/budget cap tripped/i.test(reason)) {
    return "触发预算熔断，样本未跑全";
  }
  if (/missing cost/i.test(reason)) {
    return "缺少完整计费信息，无法判定成本变化";
  }
  return reason;
}

const VERDICT_SORT_RANK: Record<BenchVariantVerdict["verdict"], number> = {
  IMPROVED: 1,
  NEUTRAL_OR_TRADEOFF: 2,
  INCOMPLETE: 3,
  REGRESSED: 4,
};

export interface RankedCandidate {
  summary: BenchVariantSummary;
  verdict: BenchVariantVerdict;
}

export function rankCandidates(result: BenchResult): RankedCandidate[] {
  return result.candidates
    .map((summary) => {
      const verdict =
        result.verdicts.find((v) => v.variantName === summary.name) ?? {
          variantName: summary.name,
          verdict: "INCOMPLETE" as const,
          reasons: ["Missing verdict"],
          passDelta: 0,
          costPerPassedDeltaPct: null,
          projectedMonthlyBaselineMicroUsd: { kind: "unavailable" as const, reason: "missing" },
          projectedMonthlyCandidateMicroUsd: { kind: "unavailable" as const, reason: "missing" },
          projectedMonthlySavingsMicroUsd: { kind: "unavailable" as const, reason: "missing" },
        };
      return { summary, verdict };
    })
    .sort((a, b) => {
      const rDiff = VERDICT_SORT_RANK[a.verdict.verdict] - VERDICT_SORT_RANK[b.verdict.verdict];
      if (rDiff !== 0) return rDiff;
      const sa = a.verdict.costPerPassedDeltaPct ?? 999;
      const sb = b.verdict.costPerPassedDeltaPct ?? 999;
      return sa - sb;
    });
}

export function buildDecisionSummaryLine(
  rc: RankedCandidate,
  baseline: BenchVariantSummary,
  lang: ReportLang,
): string {
  const zh = lang === "zh";
  const { summary: s, verdict: vd } = rc;
  const parts: string[] = [];

  // 1. Sample cost delta (strictly scoped to tested replay cases)
  if (vd.costPerPassedDeltaPct !== null) {
    const pct = vd.costPerPassedDeltaPct;
    if (pct < 0) {
      parts.push(zh ? `样本单次成本降 ${Math.abs(pct).toFixed(1)}%` : `Sample Cost/Pass ${pct.toFixed(1)}%`);
    } else if (pct > 0) {
      parts.push(zh ? `样本单次成本反增 +${pct.toFixed(1)}%` : `Sample Cost/Pass +${pct.toFixed(1)}%`);
    } else {
      parts.push(zh ? "样本单次成本持平" : "Sample Cost/Pass flat");
    }
  }

  // 2. Production-calibrated monthly savings (or explicit unanchored warning)
  if (vd.calibratedMonthly) {
    const cal = vd.calibratedMonthly;
    const [savLo, savHi] = cal.savingsRangeMicroUsd;
    const [redLo, redHi] = cal.effectiveReductionPctRange;
    const sliceStr = formatUsdCompact(cal.affectedMonthlyBaselineMicroUsd);

    if (savHi < 0) {
      parts.push(
        zh
          ? `生产校准月增 +${formatUsdCompact(Math.abs(savHi))}/月（受影响切片 ${sliceStr}/月）`
          : `prod-calibrated +${formatUsdCompact(Math.abs(savHi))}/mo (affected slice ${sliceStr}/mo)`,
      );
    } else if (vd.verdict === "IMPROVED") {
      const rangeStr = formatSavingsRangeCompact([savLo, savHi]);
      const redStr =
        Math.abs(redHi - redLo) >= 1
          ? `${redLo.toFixed(0)}%–${redHi.toFixed(0)}%`
          : `${redHi.toFixed(0)}%`;
      parts.push(
        zh
          ? `生产校准月省 ${rangeStr}（受影响切片 ${sliceStr}/月，实效降 ${redStr}）`
          : `prod-calibrated save ${rangeStr}/mo (affected slice ${sliceStr}/mo, eff. -${redStr})`,
      );
    } else if (vd.verdict === "REGRESSED" && (vd.costPerPassedDeltaPct === null || vd.costPerPassedDeltaPct < 0)) {
      parts.push(
        zh
          ? "虽样本表面更便宜，但质量不达标已拦截"
          : "cheaper on raw tokens, but blocked by quality gate",
      );
    }
  } else if (
    vd.projectedMonthlyBaselineMicroUsd.kind === "known" &&
    vd.projectedMonthlyCandidateMicroUsd.kind === "known" &&
    vd.projectedMonthlySavingsMicroUsd.kind === "known"
  ) {
    const sav = vd.projectedMonthlySavingsMicroUsd.value;
    const bStr = formatUsdCompact(vd.projectedMonthlyBaselineMicroUsd.value);
    const cStr = formatUsdCompact(vd.projectedMonthlyCandidateMicroUsd.value);
    if (sav < 0) {
      parts.push(
        zh
          ? `未锚定月费 ${bStr} → ${cStr}（月增 +${formatUsdCompact(Math.abs(sav))}）`
          : `unanchored ${bStr} → ${cStr}/mo (+${formatUsdCompact(Math.abs(sav))}/mo)`,
      );
    } else if (vd.verdict === "IMPROVED") {
      parts.push(
        zh
          ? `未锚定外推上限 ${bStr} → ${cStr}/月（传 --traces 校准生产月省）`
          : `unanchored upper bound ${bStr} → ${cStr}/mo (pass --traces to calibrate)`,
      );
    } else if (vd.verdict === "REGRESSED" && (vd.costPerPassedDeltaPct === null || vd.costPerPassedDeltaPct < 0)) {
      parts.push(
        zh
          ? "虽样本表面更便宜，但质量不达标已拦截"
          : "cheaper on raw tokens, but blocked by quality gate",
      );
    }
  }

  // 3. Quality & latency
  const reasons = vd.reasons.map((r) => localizeReason(r, lang));
  if (vd.verdict === "IMPROVED") {
    const latDelta = baseline.p50Ms > 0 ? Math.round(((s.p50Ms - baseline.p50Ms) / baseline.p50Ms) * 100) : 0;
    parts.push(
      zh
        ? `总通过 ${s.passed}/${s.total}（核心 ${s.criticalPassed}/${s.criticalTotal}）`
        : `pass ${s.passed}/${s.total} (critical ${s.criticalPassed}/${s.criticalTotal})`,
    );
    if (latDelta <= -10) {
      parts.push(zh ? `p50 延迟快 ${Math.abs(latDelta)}%` : `p50 latency ${latDelta}%`);
    }
  } else {
    for (const r of reasons) parts.push(r);
  }

  // 4. Calibration reality flags (concise, transparent)
  const flags = vd.calibratedMonthly?.flags ?? vd.calibrationFlags ?? [];
  const visibleFlags = flags.filter((f) => !(f === "UNANCHORED" && vd.verdict === "REGRESSED"));
  if (visibleFlags.length > 0 && vd.verdict !== "REGRESSED") {
    const skew = vd.calibratedMonthly?.sampleSkewRatio ?? null;
    const tagList = visibleFlags.map((f) => formatCalibrationFlag(f, skew, lang)).join(" · ");
    parts.push(zh ? `校准提示：${tagList}` : `Calibration: ${tagList}`);
  }

  return parts.join(zh ? "；" : "; ");
}

export function renderBenchMarkdown(result: BenchResult, lang: ReportLang = "en"): string {
  const zh = lang === "zh";
  const ranked = rankCandidates(result);
  const approved = ranked.filter((r) => r.verdict.verdict === "IMPROVED");
  const rejected = ranked.filter((r) => r.verdict.verdict !== "IMPROVED");
  const lines: string[] = [];

  lines.push(zh ? `# TrimTo 回放 A/B 验收报告 — \`${result.feature}\`` : `# TrimTo Replay A/B Benchmark — \`${result.feature}\``);
  lines.push("");
  lines.push(
    `> **Run**: \`${result.runId}\` · **${zh ? "开销" : "Spend"}**: ${formatUsd(result.totalSpendMicroUsd)} / $${result.budgetUsd.toFixed(2)}${result.monthlyCalls ? ` · **${zh ? "月流量折算" : "Monthly Volume"}**: ${result.monthlyCalls.toLocaleString("en-US")} calls` : ""}`,
  );
  lines.push("");

  lines.push(zh ? "## 1. 验收结论：哪些方案可行，哪些不行" : "## 1. Verdict: What to Ship vs. What to Reject");
  lines.push("");
  if (approved.length > 0) {
    lines.push(zh ? "### 可行方案（建议上线）" : "### Recommended to Ship");
    for (const rc of approved) {
      lines.push(`- **[${verdictLabel(rc.verdict.verdict, lang)}] ${rc.summary.name}** (\`${rc.summary.modelLabel}\`): ${buildDecisionSummaryLine(rc, result.baseline, lang)}`);
    }
    lines.push("");
  } else {
    lines.push(zh ? "- **当前无候选方案通过质量与省钱双门禁，建议保持现网基线。**" : "- **No candidate cleared both quality and cost gates; keep current baseline.**");
    lines.push("");
  }

  if (rejected.length > 0) {
    lines.push(zh ? "### 不可行 / 待权衡方案（不建议直接上线）" : "### Rejected / Tradeoff Candidates (Do Not Ship)");
    for (const rc of rejected) {
      lines.push(`- **[${verdictLabel(rc.verdict.verdict, lang)}] ${rc.summary.name}** (\`${rc.summary.modelLabel}\`): ${buildDecisionSummaryLine(rc, result.baseline, lang)}`);
    }
    lines.push("");
  }

  lines.push(zh ? "## 2. 方案对比汇总" : "## 2. Variant Comparison");
  lines.push("");
  lines.push(
    zh
      ? "| 结论 | 方案 | 模型 | 通过率 | 核心用例 | 单次通过成本 | p50 延迟 | 月费折算 |"
      : "| Verdict | Variant | Model | Pass | Critical | Cost / Pass | p50 | Est. Monthly |",
  );
  lines.push("|---|---|---|---:|---:|---:|---:|---:|");

  const baseMonthly = result.verdicts[0]?.projectedMonthlyBaselineMicroUsd;
  lines.push(
    `| ${zh ? "基线" : "BASELINE"} | **${result.baseline.name}** | \`${result.baseline.modelLabel}\` | ${result.baseline.passed}/${result.baseline.total} | ${result.baseline.criticalPassed}/${result.baseline.criticalTotal} | **${fmtUsdVal(result.baseline.costPerPassedMicroUsd)}** | ${(result.baseline.p50Ms / 1000).toFixed(2)}s | ${baseMonthly ? fmtUsdVal(baseMonthly) : "—"} |`,
  );
  for (const { summary: cand, verdict: vd } of ranked) {
    const deltaStr =
      vd.costPerPassedDeltaPct !== null
        ? ` (${vd.costPerPassedDeltaPct >= 0 ? "+" : ""}${vd.costPerPassedDeltaPct.toFixed(1)}%)`
        : "";
    lines.push(
      `| **${verdictLabel(vd.verdict, lang)}** | **${cand.name}** | \`${cand.modelLabel}\` | ${cand.passed}/${cand.total} | ${cand.criticalPassed}/${cand.criticalTotal} | **${fmtUsdVal(cand.costPerPassedMicroUsd)}**${deltaStr} | ${(cand.p50Ms / 1000).toFixed(2)}s | ${fmtUsdVal(vd.projectedMonthlyCandidateMicroUsd)} |`,
    );
  }
  lines.push("");

  return `${lines.join("\n")}\n`;
}

export function renderBenchHtml(result: BenchResult, lang: ReportLang = "en"): string {
  const zh = lang === "zh";
  const ranked = rankCandidates(result);
  const approved = ranked.filter((r) => r.verdict.verdict === "IMPROVED");
  const tradeoffs = ranked.filter(
    (r) => r.verdict.verdict === "NEUTRAL_OR_TRADEOFF" || r.verdict.verdict === "INCOMPLETE",
  );
  const rejected = ranked.filter((r) => r.verdict.verdict === "REGRESSED");
  const orderedSummaries = [result.baseline, ...ranked.map((r) => r.summary)];

  const bestApproved = approved[0];
  const bestSavingsText =
    bestApproved && bestApproved.verdict.calibratedMonthly
      ? `${formatSavingsRangeCompact(bestApproved.verdict.calibratedMonthly.savingsRangeMicroUsd)}/${zh ? "月" : "mo"}`
      : bestApproved && bestApproved.verdict.costPerPassedDeltaPct !== null
        ? `${bestApproved.verdict.costPerPassedDeltaPct.toFixed(1)}%`
        : "—";
  const bestSubText = bestApproved
    ? bestApproved.verdict.calibratedMonthly
      ? `${bestApproved.summary.name} (${zh ? "生产校准" : "trace-calibrated"})`
      : `${bestApproved.summary.name} (${zh ? "样本单次降幅" : "sample delta"})`
    : zh
      ? "保持现网基线"
      : "Keep baseline";

  // Section 1: Clear GO vs NO-GO decision blocks (the #1 thing a reader looks for!)
  const renderDecisionList = (items: RankedCandidate[], kind: "go" | "no") =>
    items
      .map((rc) => {
        const summaryLine = buildDecisionSummaryLine(rc, result.baseline, lang);
        return `
        <div class="dec-item ${kind === "go" ? "dec-go" : "dec-no"}">
          <div class="dec-head">
            ${verdictPill(rc.verdict.verdict, lang)}
            <strong class="dec-name">${escapeHtml(rc.summary.description ? `${rc.summary.description} (${rc.summary.name})` : rc.summary.name)}</strong>
            <code class="dec-model">${escapeHtml(rc.summary.modelLabel)}</code>
          </div>
          <div class="dec-body">${escapeHtml(summaryLine)}</div>
        </div>`;
      })
      .join("");

  const goBlockHtml =
    approved.length > 0
      ? `<div class="dec-group">
          <div class="dec-group-title dec-title-go">${zh ? `可行方案（建议上线 · ${approved.length} 项）` : `Recommended to Ship (${approved.length})`}</div>
          ${renderDecisionList(approved, "go")}
        </div>`
      : `<div class="dec-group">
          <div class="dec-group-title dec-title-no">${zh ? "无推荐上线方案" : "No Recommended Candidate"}</div>
          <p class="muted" style="margin:4px 0 0;">${zh ? "所有候选方案均未同时通过质量与降本门禁，建议保持当前基线配置。" : "No candidate cleared both quality and cost-reduction gates. Keep the current baseline."}</p>
        </div>`;

  const notGoItems = [...tradeoffs, ...rejected];
  const noGoBlockHtml =
    notGoItems.length > 0
      ? `<div class="dec-group">
          <div class="dec-group-title dec-title-no">${zh ? `不可行 / 拦截方案（不建议上线 · ${notGoItems.length} 项）` : `Rejected / Not Recommended (${notGoItems.length})`}</div>
          ${renderDecisionList(notGoItems, "no")}
        </div>`
      : "";

  // Section 2: Comparison table sorted Baseline -> Recommended -> Tradeoff -> Rejected
  const tableRows = orderedSummaries
    .map((s, idx) => {
      const isBase = idx === 0;
      const vd = isBase ? null : result.verdicts.find((v) => v.variantName === s.name);
      const monthlyHtml = (() => {
        if (isBase) {
          const baseCal = result.verdicts[0]?.calibratedMonthly;
          if (baseCal) {
            return `<div>${escapeHtml(formatUsdCompact(baseCal.affectedMonthlyBaselineMicroUsd))}</div><div class="muted" style="font-size:9.5px;">${zh ? "受影响切片" : "affected slice"}</div>`;
          }
          const m = result.verdicts[0]?.projectedMonthlyBaselineMicroUsd;
          return m ? `${escapeHtml(fmtUsdVal(m))}<div class="muted" style="font-size:9.5px;">${zh ? "未锚定" : "unanchored"}</div>` : "—";
        }
        if (vd?.calibratedMonthly) {
          const cal = vd.calibratedMonthly;
          const afterStr = formatSavingsRangeCompact(cal.afterMonthlyRangeMicroUsd);
          const [sLo, sHi] = cal.savingsRangeMicroUsd;
          const sub =
            sHi < 0
              ? `<div class="bad" style="font-size:9.5px;">+${escapeHtml(formatUsdCompact(Math.abs(sHi)))}/${zh ? "月" : "mo"}</div>`
              : vd.verdict === "IMPROVED"
                ? `<div class="sav" style="font-size:9.5px;">${zh ? "省" : "save"} ${escapeHtml(formatSavingsRangeCompact([sLo, sHi]))}</div>`
                : `<div class="muted" style="font-size:9.5px;">${zh ? "已拦截" : "blocked"}</div>`;
          return `<div>${escapeHtml(afterStr)}</div>${sub}`;
        }
        const m = vd?.projectedMonthlyCandidateMicroUsd;
        return m ? escapeHtml(fmtUsdVal(m)) : "—";
      })();
      const deltaStr =
        vd?.costPerPassedDeltaPct !== null && vd?.costPerPassedDeltaPct !== undefined
          ? `<span class="${vd.verdict === "REGRESSED" && vd.costPerPassedDeltaPct < 0 ? "muted" : vd.costPerPassedDeltaPct < 0 ? "sav" : "bad"}">(${vd.costPerPassedDeltaPct >= 0 ? "+" : ""}${vd.costPerPassedDeltaPct.toFixed(1)}%)</span>`
          : "";
      const rowCls = vd?.verdict === "IMPROVED" ? "row-go" : vd?.verdict === "REGRESSED" ? "row-no" : "";
      return `
      <tr class="${rowCls}">
        <td class="nw">${isBase ? `<span class="pill pill-gray">${zh ? "现网基线" : "BASELINE"}</span>` : verdictPill(vd?.verdict ?? "INCOMPLETE", lang)}</td>
        <td class="nw"><strong>${escapeHtml(s.name)}</strong></td>
        <td class="nw"><code>${escapeHtml(s.modelLabel)}</code></td>
        <td class="num">${s.passed}/${s.total}</td>
        <td class="num">${s.criticalPassed}/${s.criticalTotal}</td>
        <td class="num">${fmtTok(s.totalTokens)}</td>
        <td class="num"><strong>${escapeHtml(fmtUsdVal(s.costPerPassedMicroUsd))}</strong> ${deltaStr}</td>
        <td class="num">${(s.p50Ms / 1000).toFixed(2)}s</td>
        <td class="num">${monthlyHtml}</td>
      </tr>`;
    })
    .join("");

  // Cost/Pass bar chart — clearly marks REJECTED bars as muted/crossed-out status so shortest bar isn't misread as winner
  const maxCpt = Math.max(
    ...orderedSummaries.map((s) => (s.costPerPassedMicroUsd.kind === "known" ? s.costPerPassedMicroUsd.value : 0)),
    1,
  );
  const barRows = orderedSummaries
    .map((s, idx) => {
      const y = 10 + idx * 28;
      const val = s.costPerPassedMicroUsd.kind === "known" ? s.costPerPassedMicroUsd.value : 0;
      const w = Math.max(4, (val / maxCpt) * 290);
      const vd = idx === 0 ? null : result.verdicts.find((v) => v.variantName === s.name);
      const isRejected = vd?.verdict === "REGRESSED";
      const color =
        idx === 0
          ? "#52525b"
          : vd?.verdict === "IMPROVED"
            ? "#15803d"
            : isRejected
              ? "#fca5a5"
              : "#d97706";
      const statusSuffix =
        idx === 0
          ? zh
            ? "基线"
            : "baseline"
          : verdictLabel(vd?.verdict ?? "INCOMPLETE", lang);
      return `
      <g transform="translate(0,${y})">
        <text x="0" y="13" class="svg-lbl ${isRejected ? "svg-muted" : ""}">${escapeHtml(s.name)}</text>
        <rect x="195" y="4" width="290" height="10" rx="2" fill="#f4f4f5" />
        <rect x="195" y="4" width="${w.toFixed(1)}" height="10" rx="2" fill="${color}" />
        <text x="495" y="13" class="svg-val ${isRejected ? "svg-muted" : ""}">${escapeHtml(fmtUsdVal(s.costPerPassedMicroUsd))}/pass · ${s.passed}/${s.total} · ${escapeHtml(statusSuffix)}</text>
      </g>`;
    })
    .join("");

  // Section 3: Per-Case Verification Matrix highlighting baseline PASS -> candidate FAIL regressions!
  const baseByCase = new Map(result.baseline.outcomes.map((o) => [o.caseId, o]));
  const caseIds = result.baseline.outcomes.map((o) => ({ id: o.caseId, critical: o.critical }));
  const caseMatrixHead = orderedSummaries
    .map((s, idx) => {
      const vd = idx === 0 ? null : result.verdicts.find((v) => v.variantName === s.name);
      const tag =
        idx === 0
          ? zh
            ? "基线"
            : "BASE"
          : vd?.verdict === "IMPROVED"
            ? zh
              ? "可行"
              : "GO"
            : vd?.verdict === "REGRESSED"
              ? zh
                ? "拦截"
                : "NO"
              : "—";
      return `<th class="num">${escapeHtml(s.name)} <span class="th-tag">(${tag})</span></th>`;
    })
    .join("");

  const caseMatrixRows = caseIds
    .map(({ id, critical }) => {
      const baseOut = baseByCase.get(id);
      const cells = orderedSummaries
        .map((s, idx) => {
          const o = s.outcomes.find((x) => x.caseId === id);
          if (!o) return '<td class="num muted">—</td>';
          const costStr = o.costMicroUsd.kind === "known" ? formatUsd(o.costMicroUsd.value) : "—";
          const isRegression = idx > 0 && Boolean(baseOut?.passed) && !o.passed;
          const isFix = idx > 0 && baseOut !== undefined && !baseOut.passed && o.passed;
          const statusHtml = isRegression
            ? `<span class="case-reg">${zh ? "退化 FAIL" : "REGR FAIL"}</span>`
            : isFix
              ? `<span class="case-fix">${zh ? "修复 PASS" : "FIX PASS"}</span>`
              : `<span class="${o.passed ? "case-pass" : "case-fail"}">${o.passed ? "PASS" : "FAIL"}</span>`;
          return `<td class="num ${isRegression ? "cell-reg" : ""}">${statusHtml} <span class="muted">${escapeHtml(costStr)}</span></td>`;
        })
        .join("");
      return `<tr><td class="nw"><code>${escapeHtml(id)}</code>${critical ? ' <span class="crit-tag">CRIT</span>' : ""}</td>${cells}</tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8" />
<title>TrimTo Bench · ${escapeHtml(result.feature)}</title>
<style>
  @page { size: A4; margin: 13mm 14mm 12mm 14mm; }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Noto Sans SC", sans-serif;
    color: #09090b; max-width: 940px; margin: 0 auto; padding: 20px; font-size: 10.8px; line-height: 1.54;
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  code { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88em; background: #f4f4f5; padding: 1px 4px; border-radius: 2px; color: #09090b; }
  td code { background: none; padding: 0; font-size: 10px; color: #3f3f46; }
  .nw { white-space: nowrap; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .muted { color: #71717a; }
  .sav { color: #15803d; font-weight: 700; }
  .bad { color: #dc2626; font-weight: 700; }

  header { border-top: 3px solid #09090b; border-bottom: 1px solid #d4d4d8; padding: 11px 0 10px; margin-bottom: 16px; }
  .brand { font-size: 9.5px; font-weight: 700; color: #71717a; letter-spacing: 0.12em; text-transform: uppercase; }
  h1 { margin: 4px 0 4px; font-size: 23px; font-weight: 700; letter-spacing: -0.03em; line-height: 1.15; }
  .meta-line { font-size: 10.3px; color: #71717a; }

  h2 { font-size: 15.5px; font-weight: 700; margin: 20px 0 10px; border-bottom: 1.5px solid #09090b; padding-bottom: 5px; break-after: avoid; }

  .kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 0; margin: 8px 0 14px; break-inside: avoid; }
  .kpi { padding: 3px 14px 3px 0; }
  .kpi + .kpi { border-left: 1px solid #e4e4e7; padding-left: 14px; }
  .kpi-lbl { font-size: 9.8px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: #52525b; }
  .kpi-val { font-size: 19px; font-weight: 700; font-variant-numeric: tabular-nums; line-height: 1.25; margin: 2px 0; }
  .kpi-val-go { color: #15803d; }
  .kpi-val-no { color: #dc2626; }
  .kpi-sub { font-size: 9.8px; color: #71717a; }

  /* Clear GO / NO-GO Decision Lists — Pure Swiss Editorial (no pastel color blocks) */
  .dec-group { margin: 10px 0 12px; break-inside: avoid; }
  .dec-group-title { font-size: 11.4px; font-weight: 700; margin-bottom: 5px; color: #09090b; }
  .dec-title-go { color: #15803d; }
  .dec-title-no { color: #dc2626; }
  .dec-item { padding: 6px 0 7px 11px; margin: 4px 0; border-left: 2.5px solid #e4e4e7; }
  .dec-go { border-left-color: #15803d; }
  .dec-no { border-left-color: #dc2626; }
  .dec-head { display: flex; align-items: center; gap: 7px; margin-bottom: 3px; }
  .dec-name { font-size: 11.2px; color: #09090b; }
  .dec-model { font-size: 9.6px; color: #52525b; }
  .dec-body { font-size: 10.4px; color: #3f3f46; line-height: 1.5; }

  table { width: 100%; border-collapse: collapse; margin: 6px 0 12px; font-size: 10.3px; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  th { text-align: left; font-size: 9.4px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: #52525b; border-bottom: 1.5px solid #09090b; padding: 5px 5px; white-space: nowrap; }
  .th-tag { font-weight: 500; color: #71717a; text-transform: none; }
  td { border-bottom: 1px solid #e4e4e7; padding: 5.5px 5px; }
  tbody tr:last-child td { border-bottom: none; }
  .row-no td { color: #71717a; }

  .chart { border-top: 1px solid #e4e4e7; padding: 9px 0 4px; margin: 4px 0 10px; break-inside: avoid; }
  .svg-lbl { font-size: 10.2px; fill: #09090b; font-weight: 600; }
  .svg-val { font-size: 9.8px; fill: #3f3f46; font-family: ui-monospace, monospace; }
  .svg-muted { fill: #a1a1aa; }

  .pill { display: inline-block; font-size: 9px; font-weight: 700; letter-spacing: 0.04em; padding: 2px 6px; border-radius: 2px; color: #ffffff; vertical-align: middle; }
  .pill-green { background: #15803d; }
  .pill-red { background: #dc2626; }
  .pill-amber { background: #d97706; }
  .pill-gray { background: #71717a; }

  .crit-tag { display: inline-block; font-size: 8.2px; font-weight: 700; letter-spacing: 0.04em; background: #09090b; color: #fff; padding: 1px 4px; border-radius: 2px; margin-left: 4px; vertical-align: middle; }
  .case-pass { color: #15803d; font-weight: 700; font-size: 9.5px; }
  .case-fix { color: #15803d; font-weight: 700; font-size: 9.5px; }
  .case-fail { color: #71717a; font-weight: 600; font-size: 9.5px; }
  .case-reg { color: #dc2626; font-weight: 700; font-size: 9.5px; }
  .cell-reg { }

  footer {
    margin-top: 14px; padding-top: 7px; border-top: 1px solid #d4d4d8;
    font-size: 9.6px; color: #71717a; display: flex; justify-content: space-between;
    break-before: avoid; break-inside: avoid;
  }
  @media print { body { padding: 0; max-width: none; } }
</style>
</head>
<body>
  <header>
    <div class="brand">TRIMTO · ${zh ? "回放 A/B 验收报告" : "REPLAY A/B VERIFICATION REPORT"}</div>
    <h1>${escapeHtml(result.title ?? result.feature)}</h1>
    <div class="meta-line">
      Run <code>${escapeHtml(result.runId)}</code> · ${zh ? "本次实测开销" : "Bench Spend"}: ${escapeHtml(formatUsd(result.totalSpendMicroUsd))} / $${result.budgetUsd.toFixed(2)} · ${zh ? "样本" : "Cases"}: ${result.baseline.total} (${result.baseline.criticalTotal} ${zh ? "核心" : "critical"})${result.monthlyCalls ? ` · ${zh ? "月流量折算" : "Monthly Volume"}: ${result.monthlyCalls.toLocaleString("en-US")} calls` : ""}
    </div>
  </header>

  <h2 style="margin-top:4px;">${zh ? "1. 验收结论：哪些方案可行，哪些不行" : "1. Decision Summary: Ship vs. Reject"}</h2>
  <section class="kpi-grid">
    <div class="kpi">
      <div class="kpi-lbl">${zh ? "建议上线" : "Recommended"}</div>
      <div class="kpi-val ${approved.length > 0 ? "kpi-val-go" : ""}">${approved.length} ${zh ? "个方案" : "option(s)"}</div>
      <div class="kpi-sub">${zh ? "质量达标且显著省钱" : "Quality held + cheaper"}</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${zh ? "已拦截 / 不可行" : "Rejected"}</div>
      <div class="kpi-val ${rejected.length > 0 ? "kpi-val-no" : ""}">${rejected.length} ${zh ? "个方案" : "option(s)"}</div>
      <div class="kpi-sub">${zh ? "掉质量或反而更贵" : "Regressed or costlier"}</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${zh ? "最优方案预计月省" : "Best Est. Savings"}</div>
      <div class="kpi-val ${bestApproved ? "kpi-val-go" : ""}">${escapeHtml(bestSavingsText)}</div>
      <div class="kpi-sub">${escapeHtml(bestSubText)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${zh ? "现网基线成本" : "Baseline Cost/Pass"}</div>
      <div class="kpi-val">${escapeHtml(fmtUsdVal(result.baseline.costPerPassedMicroUsd))}</div>
      <div class="kpi-sub">${zh ? `通过 ${result.baseline.passed}/${result.baseline.total} · p50 ${(result.baseline.p50Ms / 1000).toFixed(1)}s` : `${result.baseline.passed}/${result.baseline.total} pass · p50 ${(result.baseline.p50Ms / 1000).toFixed(1)}s`}</div>
    </div>
  </section>

  ${goBlockHtml}
  ${noGoBlockHtml}

  <h2>${zh ? "2. 方案对比汇总（成本 × 质量 × 延迟）" : "2. Variant Comparison (Cost × Quality × Latency)"}</h2>
  <table>
    <thead>
      <tr>
        <th>${zh ? "判定" : "Decision"}</th><th>${zh ? "方案" : "Variant"}</th><th>${zh ? "模型" : "Model"}</th>
        <th class="num">${zh ? "总通过" : "Pass"}</th><th class="num">${zh ? "核心用例" : "Critical"}</th>
        <th class="num">Tokens</th><th class="num">${zh ? "单次通过成本" : "Cost / Pass"}</th>
        <th class="num">p50</th><th class="num">${zh ? "月费折算" : "Est. Monthly"}</th>
      </tr>
    </thead>
    <tbody>${tableRows}</tbody>
  </table>

  <div class="chart">
    <svg viewBox="0 0 740 ${orderedSummaries.length * 28 + 14}" style="width:100%;height:auto;display:block;">
      ${barRows}
    </svg>
  </div>

  ${
    caseMatrixRows
      ? `<h2>${zh ? "3. 逐用例明细（标注退化与修复）" : "3. Per-Case Verification Matrix"}</h2>
  <table>
    <thead><tr><th>${zh ? "测试用例" : "Case"}</th>${caseMatrixHead}</tr></thead>
    <tbody>${caseMatrixRows}</tbody>
  </table>`
      : ""
  }

  <footer>
    <span>Generated by <strong>TrimTo</strong></span>
    <span>${zh ? "隔离回放验收 · 已启用核心用例硬否决" : "Isolated replay verification · critical-case hard veto enabled"}</span>
  </footer>
</body>
</html>`;
}

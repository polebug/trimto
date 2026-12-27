import { formatUsd, formatUsdCompact } from "../core/pricing.js";
import type { CompareResult, CompareVerdictKind } from "../core/types.js";
import type { ReportLang } from "./explain.js";

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function compareVerdictLabel(v: CompareVerdictKind, lang: ReportLang): string {
  const zh = lang === "zh";
  switch (v) {
    case "SAVINGS_REALIZED":
      return zh ? "省钱已兑现" : "SAVINGS REALIZED";
    case "BELOW_EXPECTATION":
      return zh ? "省幅不及预期" : "BELOW EXPECTATION";
    case "NO_CHANGE":
      return zh ? "账单无显著变化" : "NO MATERIAL CHANGE";
    case "PROD_REGRESSION":
      return zh ? "生产反贵 · 建议回滚" : "PROD REGRESSION";
    case "INSUFFICIENT_DATA":
      return zh ? "样本不足 · 继续观察" : "INSUFFICIENT DATA";
  }
}

export function localizeCompareReason(reason: string, lang: ReportLang): string {
  if (lang !== "zh") return reason;
  let m: RegExpExecArray | null;
  if ((m = /^Verified ([-+]?[\d.]+)% normalized unit cost reduction \(([^;]+); cache hit ([\d.]+)% -> ([\d.]+)%\)\.$/.exec(reason))) {
    const mode = m[2] === "mix-adjusted" ? "剔除结构漂移" : "归一化原始值";
    return `已验证归一化单位成本下降 ${m[1]}%（${mode}；缓存命中率 ${m[3]}% → ${m[4]}%）。`;
  }
  if ((m = /^Normalized unit cost ([-+]?[\d.]+)% \(([^)]+)\) achieved (\d+)% of expected ([-+]?[\d.]+)% savings\.$/.exec(reason))) {
    const mode = m[2] === "mix-adjusted" ? "剔除结构漂移" : "归一化原始值";
    return `归一化单位成本变化 ${m[1]}%（${mode}），兑现了上线前预期 ${m[4]}% 降幅的 ${m[3]}%。`;
  }
  if ((m = /^Realized ([-+]?[\d.]+)% unit cost reduction, below expected ([-+]?[\d.]+)% \((\d+)% realization\)\.$/.exec(reason))) {
    return `实际单位成本仅降 ${m[1]}%，低于上线前预期的 ${m[2]}%（兑现率 ${m[3]}%）。`;
  }
  if ((m = /^Normalized unit cost changed ([-+]?[\d.]+)%, missing expected ([-+]?[\d.]+)% savings\.$/.exec(reason))) {
    return `归一化单位成本变化 ${m[1]}%，未兑现预期的 ${m[2]}% 降幅。`;
  }
  if ((m = /^Normalized unit cost stayed flat \(([-+]?[\d.]+)%, within \+\/-3% noise band\)\.$/.exec(reason))) {
    return `归一化单位成本基本持平（${m[1]}%，处于 ±3% 正常波动区间内）。`;
  }
  if ((m = /^Production regression detected \((.+)\) — consider toggling feature flag off or rolling back\.$/.exec(reason))) {
    const drivers = m[1]
      .replaceAll("normalized unit cost", "归一化单位成本")
      .replaceAll("cache hit dropped", "缓存命中率下跌")
      .replaceAll("avg steps/run", "平均步数/运行")
      .replaceAll("error rate", "错误率");
    return `检测到生产回归（${drivers}）—— 建议立即关闭灰度开关或回滚。`;
  }
  if ((m = /^Sample below confidence gate \(before: (\d+) calls \/ ([\d.]+)h, after: (\d+) calls \/ ([\d.]+)h; need >=(\d+) calls & >=(\d+)h\)\.$/.exec(reason))) {
    return `样本量低于置信门槛（上线前 ${m[1]} 次/${m[2]}h，上线后 ${m[3]} 次/${m[4]}h；需 ≥${m[5]} 次且 ≥${m[6]}h）。`;
  }
  if ((m = /^Feature traffic mix shifted ([\d.]+)% between windows \(raw ([-+]?[\d.]+)% vs mix-adjusted ([-+]?[\d.]+)%\)\.$/.exec(reason))) {
    return `前后窗口业务模块流量结构发生 ${m[1]}% 漂移（原始 ${m[2]}% vs 剔除漂移后 ${m[3]}%，已采用后者裁决）。`;
  }
  if ((m = /^Watch out: avg steps\/run increased ([\d.]+) -> ([\d.]+)\.$/.exec(reason))) {
    return `风险提示：平均单次运行步数上升（${m[1]} → ${m[2]}），需核查是否触发更多重试或工具往返。`;
  }
  if ((m = /^Watch out: p95 latency rose (\d+)ms -> (\d+)ms\.$/.exec(reason))) {
    return `风险提示：P95 延迟上升（${m[1]}ms → ${m[2]}ms）。`;
  }
  return reason;
}

function fmtSignedPct(v: number): string {
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
}

function fmtSignedPp(v: number): string {
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}pp`;
}

export function renderCompareTerminal(res: CompareResult, lang: ReportLang = "en"): string {
  const zh = lang === "zh";
  const lines: string[] = [];
  const scope = res.featureFilter ? ` · ${res.featureFilter}` : "";
  lines.push(`TrimTo Compare [${compareVerdictLabel(res.verdict, lang)}]${scope}`);
  lines.push(
    zh
      ? `上线前: ${res.before.calls.toLocaleString("en-US")} 次 (${res.before.spanDays}d) · 上线后: ${res.after.calls.toLocaleString("en-US")} 次 (${res.after.spanDays}d)`
      : `Before: ${res.before.calls.toLocaleString("en-US")} calls (${res.before.spanDays}d) · After: ${res.after.calls.toLocaleString("en-US")} calls (${res.after.spanDays}d)`,
  );
  lines.push(
    zh
      ? `千次调用成本: ${formatUsd(res.before.costPer1kCallsMicroUsd)} → ${formatUsd(res.after.costPer1kCallsMicroUsd)} (原始 ${fmtSignedPct(res.rawUnitCostDeltaPct)}${res.mixAdjustedUnitCostDeltaPct !== null ? ` · 剔除结构漂移 ${fmtSignedPct(res.mixAdjustedUnitCostDeltaPct)}` : ""})`
      : `$/1k calls: ${formatUsd(res.before.costPer1kCallsMicroUsd)} -> ${formatUsd(res.after.costPer1kCallsMicroUsd)} (raw ${fmtSignedPct(res.rawUnitCostDeltaPct)}${res.mixAdjustedUnitCostDeltaPct !== null ? ` · mix-adjusted ${fmtSignedPct(res.mixAdjustedUnitCostDeltaPct)}` : ""})`,
  );
  const annSign = res.annualizedDeltaMicroUsd >= 0 ? "+" : "-";
  lines.push(
    zh
      ? `缓存命中率: ${(res.before.cacheHitRate * 100).toFixed(1)}% → ${(res.after.cacheHitRate * 100).toFixed(1)}% · 均步数: ${res.before.avgStepsPerRun.toFixed(2)} → ${res.after.avgStepsPerRun.toFixed(2)} · 30天折算影响: ${annSign}${formatUsdCompact(Math.abs(res.annualizedDeltaMicroUsd))}/月`
      : `Cache hit: ${(res.before.cacheHitRate * 100).toFixed(1)}% -> ${(res.after.cacheHitRate * 100).toFixed(1)}% · Avg steps/run: ${res.before.avgStepsPerRun.toFixed(2)} -> ${res.after.avgStepsPerRun.toFixed(2)} · 30d impact: ${annSign}${formatUsdCompact(Math.abs(res.annualizedDeltaMicroUsd))}/mo`,
  );
  if (res.flags.length > 0) {
    lines.push(`Flags: ${res.flags.join(", ")}`);
  }
  for (const r of res.reasons) {
    lines.push(`  ↳ ${localizeCompareReason(r, lang)}`);
  }
  if (res.byFeature.length > 0) {
    lines.push("");
    lines.push(zh ? "BY FEATURE (按业务模块对比)" : "BY FEATURE");
    for (const f of res.byFeature.slice(0, 8)) {
      lines.push(
        `  ${f.feature.padEnd(28)} $/1k ${formatUsd(f.beforePer1kMicroUsd)} -> ${formatUsd(f.afterPer1kMicroUsd)} (${fmtSignedPct(f.unitCostDeltaPct)}) · cache ${fmtSignedPp(f.cacheHitDeltaPp)} · ${f.beforeCalls} -> ${f.afterCalls} calls`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function renderCompareMarkdown(res: CompareResult, lang: ReportLang = "en"): string {
  const zh = lang === "zh";
  const icon =
    res.verdict === "SAVINGS_REALIZED"
      ? "✅"
      : res.verdict === "PROD_REGRESSION"
        ? "❌"
        : res.verdict === "BELOW_EXPECTATION" || res.verdict === "INSUFFICIENT_DATA"
          ? "⚠️"
          : "➖";
  const annSign = res.annualizedDeltaMicroUsd >= 0 ? "+" : "-";
  const lines: string[] = [];

  lines.push(
    zh
      ? `## ${icon} TrimTo 上线后生产账单验收 — ${compareVerdictLabel(res.verdict, lang)}`
      : `## ${icon} TrimTo Post-Deploy Production Verification — ${compareVerdictLabel(res.verdict, lang)}`,
  );
  lines.push("");
  if (res.splitAtIso) {
    lines.push(zh ? `- **发版切分时间**：\`${res.splitAtIso}\`` : `- **Deploy Split**: \`${res.splitAtIso}\``);
  }
  if (res.featureFilter) {
    lines.push(zh ? `- **范围**：\`${res.featureFilter}\`` : `- **Scope**: \`${res.featureFilter}\``);
  }
  if (res.expectedDeltaPct !== undefined) {
    lines.push(
      zh
        ? `- **预期 vs 实测**：预期 **${fmtSignedPct(res.expectedDeltaPct)}**（${res.expectedSourceLabel ?? "目标"}） → 实际归一化单位成本 **${fmtSignedPct(res.effectiveUnitCostDeltaPct)}**`
        : `- **Expected vs Actual**: Expected **${fmtSignedPct(res.expectedDeltaPct)}** (${res.expectedSourceLabel ?? "target"}) → Realized **${fmtSignedPct(res.effectiveUnitCostDeltaPct)}**`,
    );
  }
  lines.push(
    zh
      ? `- **按上线后流量折算 30 天影响**：**${annSign}${formatUsdCompact(Math.abs(res.annualizedDeltaMicroUsd))}/月**`
      : `- **Projected 30d Impact (at post-deploy volume)**: **${annSign}${formatUsdCompact(Math.abs(res.annualizedDeltaMicroUsd))}/mo**`,
  );
  for (const r of res.reasons) lines.push(`- ${localizeCompareReason(r, lang)}`);

  lines.push("");
  lines.push(zh ? "| 核心归一化指标 | 上线前 | 上线后 | 变化 |" : "| Normalized Metric | Before | After | Delta |");
  lines.push("|---|---:|---:|---:|");
  lines.push(
    `| ${zh ? "千次调用成本 ($/1k calls)" : "Cost / 1k calls"} | ${formatUsd(res.before.costPer1kCallsMicroUsd)} | ${formatUsd(res.after.costPer1kCallsMicroUsd)} | **${fmtSignedPct(res.rawUnitCostDeltaPct)}** |`,
  );
  if (res.mixAdjustedUnitCostDeltaPct !== null && !res.featureFilter) {
    lines.push(
      `| ${zh ? "剔除结构漂移后单位成本" : "Mix-Adjusted Unit Cost"} | — | — | **${fmtSignedPct(res.mixAdjustedUnitCostDeltaPct)}** |`,
    );
  }
  const runDelta =
    res.before.costPerRunMicroUsd > 0
      ? ((res.after.costPerRunMicroUsd - res.before.costPerRunMicroUsd) / res.before.costPerRunMicroUsd) * 100
      : 0;
  lines.push(
    `| ${zh ? "单次运行成本 ($/run)" : "Cost / run"} | ${formatUsd(res.before.costPerRunMicroUsd)} | ${formatUsd(res.after.costPerRunMicroUsd)} | ${fmtSignedPct(runDelta)} |`,
  );
  const cwDelta =
    res.before.cacheWritePer1kCallsMicroUsd > 0
      ? ((res.after.cacheWritePer1kCallsMicroUsd - res.before.cacheWritePer1kCallsMicroUsd) /
          res.before.cacheWritePer1kCallsMicroUsd) *
        100
      : 0;
  lines.push(
    `| ${zh ? "缓存写入成本 ($/1k calls)" : "Cache Write / 1k calls"} | ${formatUsd(res.before.cacheWritePer1kCallsMicroUsd)} | ${formatUsd(res.after.cacheWritePer1kCallsMicroUsd)} | ${fmtSignedPct(cwDelta)} |`,
  );
  lines.push(
    `| ${zh ? "缓存命中率" : "Cache Hit Rate"} | ${(res.before.cacheHitRate * 100).toFixed(1)}% | ${(res.after.cacheHitRate * 100).toFixed(1)}% | ${fmtSignedPp((res.after.cacheHitRate - res.before.cacheHitRate) * 100)} |`,
  );
  const stepDelta =
    res.before.avgStepsPerRun > 0
      ? ((res.after.avgStepsPerRun - res.before.avgStepsPerRun) / res.before.avgStepsPerRun) * 100
      : 0;
  lines.push(
    `| ${zh ? "平均步数 / 运行" : "Avg Steps / Run"} | ${res.before.avgStepsPerRun.toFixed(2)} | ${res.after.avgStepsPerRun.toFixed(2)} | ${fmtSignedPct(stepDelta)} |`,
  );
  lines.push(
    `| ${zh ? "错误 / 超时率" : "Error Rate"} | ${(res.before.errorRate * 100).toFixed(2)}% | ${(res.after.errorRate * 100).toFixed(2)}% | ${fmtSignedPp((res.after.errorRate - res.before.errorRate) * 100)} |`,
  );
  if (res.before.p95LatencyMs !== null && res.after.p95LatencyMs !== null) {
    const latDelta = ((res.after.p95LatencyMs - res.before.p95LatencyMs) / Math.max(1, res.before.p95LatencyMs)) * 100;
    lines.push(
      `| P95 ${zh ? "延迟" : "Latency"} | ${(res.before.p95LatencyMs / 1000).toFixed(2)}s | ${(res.after.p95LatencyMs / 1000).toFixed(2)}s | ${fmtSignedPct(latDelta)} |`,
    );
  }
  lines.push(
    `| ${zh ? "调用量 / 时长" : "Volume / Span"} | ${res.before.calls.toLocaleString("en-US")} (${res.before.spanDays}d) | ${res.after.calls.toLocaleString("en-US")} (${res.after.spanDays}d) | — |`,
  );

  if (res.byFeature.length > 0) {
    lines.push("");
    lines.push(zh ? "### 按业务模块拆解" : "### By Feature Breakdown");
    lines.push(
      zh
        ? "| 业务模块 | 上线前 $/1k | 上线后 $/1k | 单位成本变化 | 缓存命中变化 | 调用量 |"
        : "| Feature | Before $/1k | After $/1k | Unit Delta | Cache Hit | Calls |",
    );
    lines.push("|---|---:|---:|---:|---:|---:|");
    for (const f of res.byFeature.slice(0, 12)) {
      lines.push(
        `| \`${f.feature}\` | ${formatUsd(f.beforePer1kMicroUsd)} | ${formatUsd(f.afterPer1kMicroUsd)} | **${fmtSignedPct(f.unitCostDeltaPct)}** | ${fmtSignedPp(f.cacheHitDeltaPp)} | ${f.beforeCalls.toLocaleString("en-US")} → ${f.afterCalls.toLocaleString("en-US")} |`,
      );
    }
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

export function renderCompareHtml(res: CompareResult, opts: { lang?: ReportLang; share?: boolean } = {}): string {
  const lang: ReportLang = opts.lang ?? "en";
  const zh = lang === "zh";
  const badgeCls =
    res.verdict === "SAVINGS_REALIZED"
      ? "b-go"
      : res.verdict === "PROD_REGRESSION"
        ? "b-bad"
        : res.verdict === "BELOW_EXPECTATION" || res.verdict === "INSUFFICIENT_DATA"
          ? "b-warn"
          : "b-low";

  const deltaCls =
    res.effectiveUnitCostDeltaPct <= -3
      ? "sav"
      : res.effectiveUnitCostDeltaPct >= 3
        ? "bad"
        : "muted";
  const annSign = res.annualizedDeltaMicroUsd >= 0 ? "+" : "-";
  const runDelta =
    res.before.costPerRunMicroUsd > 0
      ? ((res.after.costPerRunMicroUsd - res.before.costPerRunMicroUsd) / res.before.costPerRunMicroUsd) * 100
      : 0;
  const cwDelta =
    res.before.cacheWritePer1kCallsMicroUsd > 0
      ? ((res.after.cacheWritePer1kCallsMicroUsd - res.before.cacheWritePer1kCallsMicroUsd) /
          res.before.cacheWritePer1kCallsMicroUsd) *
        100
      : 0;
  const stepDelta =
    res.before.avgStepsPerRun > 0
      ? ((res.after.avgStepsPerRun - res.before.avgStepsPerRun) / res.before.avgStepsPerRun) * 100
      : 0;

  const metricRows = [
    [
      zh ? "千次调用成本 ($/1k calls)" : "Cost / 1k Calls",
      formatUsd(res.before.costPer1kCallsMicroUsd),
      formatUsd(res.after.costPer1kCallsMicroUsd),
      fmtSignedPct(res.rawUnitCostDeltaPct),
      res.rawUnitCostDeltaPct <= -3 ? "sav" : res.rawUnitCostDeltaPct >= 3 ? "bad" : "",
    ],
    ...(res.mixAdjustedUnitCostDeltaPct !== null && !res.featureFilter
      ? [
          [
            zh ? "剔除流量结构漂移后单位成本 (Laspeyres)" : "Mix-Adjusted Unit Cost (Laspeyres)",
            "—",
            "—",
            fmtSignedPct(res.mixAdjustedUnitCostDeltaPct),
            res.mixAdjustedUnitCostDeltaPct <= -3 ? "sav" : res.mixAdjustedUnitCostDeltaPct >= 3 ? "bad" : "",
          ],
        ]
      : []),
    [
      zh ? "单次运行成本 ($/run)" : "Cost / Run",
      formatUsd(res.before.costPerRunMicroUsd),
      formatUsd(res.after.costPerRunMicroUsd),
      fmtSignedPct(runDelta),
      runDelta <= -3 ? "sav" : runDelta >= 3 ? "bad" : "",
    ],
    [
      zh ? "缓存写入成本 ($/1k calls)" : "Cache Write / 1k Calls",
      formatUsd(res.before.cacheWritePer1kCallsMicroUsd),
      formatUsd(res.after.cacheWritePer1kCallsMicroUsd),
      fmtSignedPct(cwDelta),
      cwDelta <= -5 ? "sav" : cwDelta >= 5 ? "bad" : "",
    ],
    [
      zh ? "缓存命中率" : "Cache Hit Rate",
      `${(res.before.cacheHitRate * 100).toFixed(1)}%`,
      `${(res.after.cacheHitRate * 100).toFixed(1)}%`,
      fmtSignedPp((res.after.cacheHitRate - res.before.cacheHitRate) * 100),
      res.after.cacheHitRate - res.before.cacheHitRate >= 0.03
        ? "sav"
        : res.before.cacheHitRate - res.after.cacheHitRate >= 0.05
          ? "bad"
          : "",
    ],
    [
      zh ? "平均步数 / 运行" : "Avg Steps / Run",
      res.before.avgStepsPerRun.toFixed(2),
      res.after.avgStepsPerRun.toFixed(2),
      fmtSignedPct(stepDelta),
      stepDelta >= 15 ? "bad" : "",
    ],
    [
      zh ? "错误 / 超时率" : "Error / Timeout Rate",
      `${(res.before.errorRate * 100).toFixed(2)}%`,
      `${(res.after.errorRate * 100).toFixed(2)}%`,
      fmtSignedPp((res.after.errorRate - res.before.errorRate) * 100),
      res.after.errorRate - res.before.errorRate >= 0.02 ? "bad" : "",
    ],
    ...(res.before.p95LatencyMs !== null && res.after.p95LatencyMs !== null
      ? [
          [
            `P95 ${zh ? "延迟" : "Latency"}`,
            `${(res.before.p95LatencyMs / 1000).toFixed(2)}s`,
            `${(res.after.p95LatencyMs / 1000).toFixed(2)}s`,
            fmtSignedPct(((res.after.p95LatencyMs - res.before.p95LatencyMs) / Math.max(1, res.before.p95LatencyMs)) * 100),
            res.after.p95LatencyMs >= res.before.p95LatencyMs * 1.3 ? "bad" : "",
          ],
        ]
      : []),
  ]
    .map(
      ([lbl, b, a, d, cls]) =>
        `<tr><td>${escapeHtml(lbl)}</td><td class="num">${escapeHtml(b)}</td><td class="num"><strong>${escapeHtml(a)}</strong></td><td class="num"><strong class="${cls}">${escapeHtml(d)}</strong></td></tr>`,
    )
    .join("");

  const featRows = res.byFeature
    .slice(0, 12)
    .map((f) => {
      const cls = f.unitCostDeltaPct <= -3 ? "sav" : f.unitCostDeltaPct >= 3 ? "bad" : "muted";
      return `<tr>
        <td><code>${escapeHtml(f.feature)}</code></td>
        <td class="num">${escapeHtml(formatUsd(f.beforePer1kMicroUsd))}</td>
        <td class="num"><strong>${escapeHtml(formatUsd(f.afterPer1kMicroUsd))}</strong></td>
        <td class="num"><strong class="${cls}">${escapeHtml(fmtSignedPct(f.unitCostDeltaPct))}</strong></td>
        <td class="num">${escapeHtml(fmtSignedPp(f.cacheHitDeltaPp))}</td>
        <td class="num muted">${f.beforeCalls.toLocaleString("en-US")} → ${f.afterCalls.toLocaleString("en-US")}</td>
      </tr>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8" />
<title>TrimTo Compare — ${escapeHtml(res.featureFilter ?? "All Features")}</title>
<style>
  @page { size: A4; margin: 14mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; color: #18181b; font-size: 11px; line-height: 1.5; margin: 0; }
  .brand { font-size: 9.5px; font-weight: 700; letter-spacing: 0.12em; color: #71717a; text-transform: uppercase; }
  .head-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 4px 0 6px; }
  h1 { font-size: 18px; margin: 0; }
  h2 { font-size: 12.5px; margin: 16px 0 6px; padding-bottom: 4px; border-bottom: 1.5px solid #18181b; }
  .meta { font-size: 10.2px; color: #52525b; margin-bottom: 12px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 10px 0 14px; }
  .kpi { border: 1px solid #e4e4e7; border-radius: 6px; padding: 9px 10px; background: #fafafa; }
  .kpi-lbl { font-size: 9.2px; color: #71717a; margin-bottom: 3px; }
  .kpi-val { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .kpi-sub { font-size: 9.2px; color: #71717a; margin-top: 2px; }
  .reasons { border-left: 3px solid #18181b; padding: 6px 10px; background: #fafafa; margin: 0 0 12px; font-size: 10.4px; }
  .reasons div { margin: 2px 0; }
  table { width: 100%; border-collapse: collapse; margin-top: 4px; }
  th { text-align: left; font-size: 9.5px; color: #52525b; border-bottom: 1.2px solid #18181b; padding: 5.5px 6px; }
  td { border-bottom: 1px solid #e4e4e7; padding: 6px; vertical-align: top; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .muted { color: #71717a; }
  .sav { color: #15803d; }
  .bad { color: #b91c1c; }
  .badge { display: inline-block; padding: 3px 8px; border-radius: 4px; font-size: 10px; font-weight: 700; white-space: nowrap; }
  .b-go { background: #15803d; color: #fff; }
  .b-bad { background: #dc2626; color: #fff; }
  .b-warn { background: #d97706; color: #fff; }
  .b-low { background: #e4e4e7; color: #3f3f46; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9.5px; }
</style>
</head>
<body>
  <div class="brand">TRIMTO · ${zh ? "上线后生产账单实效验收（$0 LLM 费用）" : "POST-DEPLOY PRODUCTION BILL VERIFICATION ($0 LLM COST)"}${opts.share ? (zh ? " · 脱敏版" : " · REDACTED") : ""}</div>
  <div class="head-row">
    <h1>${escapeHtml(res.featureFilter ? `${res.featureFilter} · ${zh ? "发版前后对比" : "Before vs After"}` : zh ? "全仓发版前后生产账单对比" : "Production Before vs After Cost Verification")}</h1>
    <span class="badge ${badgeCls}">${escapeHtml(compareVerdictLabel(res.verdict, lang))}</span>
  </div>
  <div class="meta">
    ${res.splitAtIso ? `${zh ? "切分时间" : "Split"}: <code>${escapeHtml(res.splitAtIso)}</code> · ` : ""}
    ${zh ? "上线前" : "Before"}: ${res.before.calls.toLocaleString("en-US")} ${zh ? "次" : "calls"} (${res.before.spanDays}d) ·
    ${zh ? "上线后" : "After"}: ${res.after.calls.toLocaleString("en-US")} ${zh ? "次" : "calls"} (${res.after.spanDays}d)
    ${res.expectedDeltaPct !== undefined ? ` · ${zh ? "预期" : "Expected"}: <strong>${escapeHtml(fmtSignedPct(res.expectedDeltaPct))}</strong>` : ""}
  </div>

  <div class="kpi-grid">
    <div class="kpi">
      <div class="kpi-lbl">${zh ? "归一化单位成本变化" : "Normalized Unit Cost"}</div>
      <div class="kpi-val ${deltaCls}">${escapeHtml(fmtSignedPct(res.effectiveUnitCostDeltaPct))}</div>
      <div class="kpi-sub">${escapeHtml(formatUsd(res.before.costPer1kCallsMicroUsd))} → ${escapeHtml(formatUsd(res.after.costPer1kCallsMicroUsd))} / 1k</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${zh ? "折算 30 天账单影响" : "30d Projected Impact"}</div>
      <div class="kpi-val ${deltaCls}">${annSign}${escapeHtml(formatUsdCompact(Math.abs(res.annualizedDeltaMicroUsd)))}</div>
      <div class="kpi-sub">${zh ? "按发版后流量估算" : "at post-deploy volume"}</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${zh ? "缓存命中率" : "Cache Hit Rate"}</div>
      <div class="kpi-val">${(res.after.cacheHitRate * 100).toFixed(1)}%</div>
      <div class="kpi-sub">${zh ? "上线前" : "Before"} ${(res.before.cacheHitRate * 100).toFixed(1)}% (${escapeHtml(fmtSignedPp((res.after.cacheHitRate - res.before.cacheHitRate) * 100))})</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${zh ? "平均步数 / 运行" : "Avg Steps / Run"}</div>
      <div class="kpi-val">${res.after.avgStepsPerRun.toFixed(2)}</div>
      <div class="kpi-sub">${zh ? "上线前" : "Before"} ${res.before.avgStepsPerRun.toFixed(2)} · ${zh ? "错误率" : "Err"} ${(res.after.errorRate * 100).toFixed(2)}%</div>
    </div>
  </div>

  <div class="reasons">
    ${res.reasons.map((r) => `<div>· ${escapeHtml(localizeCompareReason(r, lang))}</div>`).join("")}
  </div>

  <h2>${zh ? "1. 核心归一化指标与副作用对比" : "1. Normalized Unit Economics & Side-Effect Guardrails"}</h2>
  <table>
    <thead>
      <tr>
        <th>${zh ? "指标" : "Metric"}</th>
        <th class="num">${zh ? "上线前" : "Before"}</th>
        <th class="num">${zh ? "上线后" : "After"}</th>
        <th class="num">${zh ? "变化" : "Delta"}</th>
      </tr>
    </thead>
    <tbody>${metricRows}</tbody>
  </table>

  ${
    featRows
      ? `<h2>${zh ? "2. 按业务模块拆解" : "2. By Feature Breakdown"}</h2>
  <table>
    <thead>
      <tr>
        <th>${zh ? "业务模块" : "Feature"}</th>
        <th class="num">${zh ? "上线前 $/1k" : "Before $/1k"}</th>
        <th class="num">${zh ? "上线后 $/1k" : "After $/1k"}</th>
        <th class="num">${zh ? "单位成本变化" : "Unit Delta"}</th>
        <th class="num">${zh ? "缓存命中" : "Cache Hit"}</th>
        <th class="num">${zh ? "调用量" : "Calls"}</th>
      </tr>
    </thead>
    <tbody>${featRows}</tbody>
  </table>`
      : ""
  }
</body>
</html>`;
}

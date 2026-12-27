import { formatUsd, formatUsdCompact } from "../core/pricing.js";
import type { ReplayResult, ReplayVariantSummary, ReplayVariantVerdict } from "../core/types.js";
import type { ReportLang } from "./explain.js";

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function replayVerdictLabel(v: ReplayVariantVerdict["verdict"], lang: ReportLang): string {
  const zh = lang === "zh";
  switch (v) {
    case "COST_VERIFIED":
      return zh ? "账单验证省钱" : "COST VERIFIED";
    case "ZERO_IMPACT":
      return zh ? "几乎无收益" : "ZERO IMPACT";
    case "COST_REGRESSION":
      return zh ? "账单反贵 · 拦截" : "COST REGRESSION";
    case "MODEL_MISMATCH":
      return zh ? "拟合未校准" : "MODEL MISMATCH";
  }
}

export function localizeReplayReason(reason: string, lang: ReportLang): string {
  if (lang !== "zh") return reason;
  let m: RegExpExecArray | null;
  if ((m = /^Policy is \+\$([\d.]+)\/day \(\+([\d.]+)%\) MORE expensive than baseline(?:: (.+))?$/.exec(reason))) {
    const tail = m[3] ? `（元凶：${m[3].replaceAll("warm-prefix evictions", "热窗前缀失效").replaceAll("auxiliary overhead", "辅助开销")}）` : "";
    return `比现网基线反贵 +$${m[1]}/天（+${m[2]}%）${tail}`;
  }
  if ((m = /^Verified -\$([\d.]+)\/day \(-([\d.]+)%\) across ([\d.]+)d \(([\d,]+) triggered\)(?:; (.+))?$/.exec(reason))) {
    const tail = m[5] ? `（${m[5].replaceAll("incl. overhead", "已含辅助开销")}）` : "";
    return `${m[3]}天全量回放净省 -$${m[1]}/天（-${m[2]}%，命中 ${m[4]} 次）${tail}`;
  }
  if (/triggered 0 times/.test(reason)) {
    return "多日全量回放命中 0 次（$0.00/天，属无效优化）";
  }
  if ((m = /^Baseline fit error ([-+]?[\d.]+)% exceeds ±([\d.]+)%/.exec(reason))) {
    return `基线拟合误差 ${m[1]}% 超出 ±${m[2]}% 校准红线，结果不可采信`;
  }
  if ((m = /^(\d+)% of simulated cold starts still hit real cache_read/.exec(reason))) {
    return `提示：${m[1]}% 的模拟冷启动在现网仍命中历史 cache_read，说明 session_id 大概率是单次 run 级别而非会话/用户级，请按 conversation_id / user_id 重新导出`;
  }
  if (/Trace lacks session_id/.test(reason)) {
    return "日志缺少 session_id，无法验证跨会话 TTL / 冷启动策略";
  }
  return reason;
}

const ORDER: Record<ReplayVariantVerdict["verdict"], number> = {
  COST_VERIFIED: 1,
  ZERO_IMPACT: 2,
  MODEL_MISMATCH: 3,
  COST_REGRESSION: 4,
};

export interface RankedReplayCandidate {
  summary: ReplayVariantSummary;
  verdict: ReplayVariantVerdict;
}

export function rankReplayCandidates(result: ReplayResult): RankedReplayCandidate[] {
  return result.candidates
    .map((summary) => ({
      summary,
      verdict:
        result.verdicts.find((v) => v.variantName === summary.name) ?? {
          variantName: summary.name,
          verdict: "MODEL_MISMATCH" as const,
          dailyDeltaMicroUsd: 0,
          dailyDeltaPct: 0,
          monthlyDeltaMicroUsd: 0,
          cacheWriteDailyDeltaMicroUsd: 0,
          overheadDailyDeltaMicroUsd: 0,
          warmPrefixEvictionDelta: 0,
          reasons: ["Missing verdict"],
        },
    }))
    .sort((a, b) => ORDER[a.verdict.verdict] - ORDER[b.verdict.verdict] || a.verdict.dailyDeltaMicroUsd - b.verdict.dailyDeltaMicroUsd);
}

export function renderReplayMarkdown(result: ReplayResult, lang: ReportLang = "en"): string {
  const zh = lang === "zh";
  const ranked = rankReplayCandidates(result);
  const days = Math.max(1 / 24, result.daysCovered);
  const fitStr =
    result.baselineFitErrorPct !== null
      ? `${result.baselineFitErrorPct >= 0 ? "+" : ""}${result.baselineFitErrorPct.toFixed(2)}%`
      : "n/a";
  const lines: string[] = [];

  lines.push(
    zh
      ? `# TrimTo 多日时序账单回放报告 — \`${result.feature}\``
      : `# TrimTo Multi-Day Chronological Cost Replay — \`${result.feature}\``,
  );
  lines.push("");
  lines.push(
    `> **Run**: \`${result.runId}\` · **${zh ? "覆盖周期" : "Span"}**: ${result.daysCovered}d · **${zh ? "事件/会话" : "Events/Sessions"}**: ${result.eventsReplayed.toLocaleString("en-US")} / ${result.sessionsReplayed.toLocaleString("en-US")} · **${zh ? "基线拟合误差" : "Baseline Fit Error"}**: ${fitStr} · **${zh ? "LLM 花费" : "LLM Spend"}**: $0.00`,
  );
  lines.push("");

  lines.push(
    zh
      ? "| 判定 | 策略 | 日均花费 | 较基线变化 | 月度变化 | Cache Write/天 | 辅助开销/天 | 热窗前缀失效 |"
      : "| Verdict | Policy | Replay $/day | Delta vs Base | Monthly Delta | Cache Write/d | Overhead/d | Warm Evictions |",
  );
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|");

  const baseCw = Math.round(result.baseline.bucketsMicroUsd.cacheWrite / days);
  const baseOv = Math.round(result.baseline.bucketsMicroUsd.overhead / days);
  lines.push(
    `| ${zh ? "基线" : "BASELINE"} | **${result.baseline.name}** | **${formatUsd(result.baseline.dailyCostMicroUsd)}** | — | — | ${formatUsd(baseCw)} | ${formatUsd(baseOv)} | ${result.baseline.warmPrefixEvictions} |`,
  );
  for (const { summary: c, verdict: v } of ranked) {
    const cw = Math.round(c.bucketsMicroUsd.cacheWrite / days);
    const ov = Math.round(c.bucketsMicroUsd.overhead / days);
    const sign = v.dailyDeltaMicroUsd >= 0 ? "+" : "-";
    const mSign = v.monthlyDeltaMicroUsd >= 0 ? "+" : "-";
    lines.push(
      `| **${replayVerdictLabel(v.verdict, lang)}** | **${c.description ?? c.name}** (\`${c.name}\`) | **${formatUsd(c.dailyCostMicroUsd)}** | ${sign}${formatUsd(Math.abs(v.dailyDeltaMicroUsd))} (${v.dailyDeltaPct >= 0 ? "+" : ""}${v.dailyDeltaPct.toFixed(1)}%) | ${mSign}${formatUsdCompact(Math.abs(v.monthlyDeltaMicroUsd))}/mo | ${formatUsd(cw)} | ${formatUsd(ov)} | ${c.warmPrefixEvictions} |`,
    );
  }
  lines.push("");

  for (const { summary: c, verdict: v } of ranked) {
    lines.push(`- **[${replayVerdictLabel(v.verdict, lang)}] ${c.name}**: ${v.reasons.map((r) => localizeReplayReason(r, lang)).join(zh ? "；" : "; ")}`);
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

export function renderReplayHtml(result: ReplayResult, lang: ReportLang = "en"): string {
  const zh = lang === "zh";
  const ranked = rankReplayCandidates(result);
  const days = Math.max(1 / 24, result.daysCovered);
  const fitStr =
    result.baselineFitErrorPct !== null
      ? `${result.baselineFitErrorPct >= 0 ? "+" : ""}${result.baselineFitErrorPct.toFixed(2)}%`
      : "—";

  const pill = (v: ReplayVariantVerdict["verdict"]) => {
    const cls =
      v === "COST_VERIFIED"
        ? "b-go"
        : v === "COST_REGRESSION"
          ? "b-high"
          : v === "ZERO_IMPACT"
            ? "b-low"
            : "b-med";
    return `<span class="badge ${cls}">${replayVerdictLabel(v, lang)}</span>`;
  };

  const baseCw = Math.round(result.baseline.bucketsMicroUsd.cacheWrite / days);
  const baseOv = Math.round(result.baseline.bucketsMicroUsd.overhead / days);

  const rowsHtml = [
    `<tr>
      <td class="nw"><span class="badge b-low">${zh ? "现网基线" : "BASELINE"}</span></td>
      <td><strong>${escapeHtml(result.baseline.description ?? result.baseline.name)}</strong><div class="muted-xs"><code>${escapeHtml(result.baseline.name)}</code></div></td>
      <td class="num"><strong>${escapeHtml(formatUsd(result.baseline.dailyCostMicroUsd))}</strong></td>
      <td class="num muted">—</td>
      <td class="num">${escapeHtml(formatUsd(baseCw))}</td>
      <td class="num">${escapeHtml(formatUsd(baseOv))}</td>
      <td class="num">${result.baseline.warmPrefixEvictions}</td>
    </tr>`,
    ...ranked.map(({ summary: c, verdict: v }) => {
      const cw = Math.round(c.bucketsMicroUsd.cacheWrite / days);
      const ov = Math.round(c.bucketsMicroUsd.overhead / days);
      const sign = v.dailyDeltaMicroUsd >= 0 ? "+" : "-";
      const cls = v.verdict === "COST_VERIFIED" ? "sav" : v.verdict === "COST_REGRESSION" ? "bad" : "muted";
      const reasonHtml = v.reasons.length
        ? `<div class="muted-xs ${cls}" style="margin-top:2px;">${escapeHtml(v.reasons.map((r) => localizeReplayReason(r, lang)).join(zh ? "；" : "; "))}</div>`
        : "";
      return `<tr class="${v.verdict === "COST_REGRESSION" ? "row-muted" : ""}">
        <td class="nw">${pill(v.verdict)}</td>
        <td><strong>${escapeHtml(c.description ?? c.name)}</strong><div class="muted-xs"><code>${escapeHtml(c.name)}</code></div>${reasonHtml}</td>
        <td class="num"><strong>${escapeHtml(formatUsd(c.dailyCostMicroUsd))}</strong></td>
        <td class="num"><strong class="${cls}">${sign}${escapeHtml(formatUsd(Math.abs(v.dailyDeltaMicroUsd)))}</strong><div class="muted-xs ${cls}">${v.dailyDeltaPct >= 0 ? "+" : ""}${v.dailyDeltaPct.toFixed(1)}%</div></td>
        <td class="num">${escapeHtml(formatUsd(cw))}</td>
        <td class="num">${escapeHtml(formatUsd(ov))}</td>
        <td class="num">${c.warmPrefixEvictions}</td>
      </tr>`;
    }),
  ].join("");

  return `<!DOCTYPE html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8" />
<title>TrimTo Replay — ${escapeHtml(result.feature)}</title>
<style>
  @page { size: A4; margin: 14mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; color: #18181b; font-size: 11px; line-height: 1.5; margin: 0; }
  h1 { font-size: 18px; margin: 4px 0 6px; }
  .brand { font-size: 9.5px; font-weight: 700; letter-spacing: 0.12em; color: #71717a; text-transform: uppercase; }
  .meta { font-size: 10.5px; color: #52525b; margin-bottom: 14px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th { text-align: left; font-size: 9.5px; color: #52525b; border-bottom: 1.5px solid #18181b; padding: 6px; }
  td { border-bottom: 1px solid #e4e4e7; padding: 7px 6px; vertical-align: top; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .nw { white-space: nowrap; }
  .muted { color: #71717a; }
  .muted-xs { font-size: 9.5px; color: #71717a; }
  .sav { color: #15803d; }
  .bad { color: #b91c1c; }
  .row-muted { opacity: 0.85; }
  .badge { display: inline-block; padding: 2px 6px; border-radius: 3px; font-size: 9px; font-weight: 700; }
  .b-go { background: #15803d; color: #fff; }
  .b-high { background: #dc2626; color: #fff; }
  .b-med { background: #d97706; color: #fff; }
  .b-low { background: #e4e4e7; color: #3f3f46; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9.5px; }
</style>
</head>
<body>
  <div class="brand">TRIMTO · ${zh ? "多日时序账单回放报告（$0 LLM 费用）" : "MULTI-DAY CHRONOLOGICAL COST REPLAY ($0 LLM COST)"}</div>
  <h1>${escapeHtml(result.title ?? result.feature)}</h1>
  <div class="meta">
    <code>${escapeHtml(result.feature)}</code> · ${result.daysCovered}d · ${result.eventsReplayed.toLocaleString("en-US")} ${zh ? "次调用" : "events"} / ${result.sessionsReplayed.toLocaleString("en-US")} ${zh ? "个会话" : "sessions"} ·
    ${zh ? "基线拟合误差" : "Baseline fit"}: <strong>${escapeHtml(fitStr)}</strong>
    ${result.actualDailySpendMicroUsd.kind === "known" ? ` (${zh ? "实际" : "actual"} ${escapeHtml(formatUsd(result.actualDailySpendMicroUsd.value))}/${zh ? "天" : "d"})` : ""}
  </div>
  <table>
    <thead>
      <tr>
        <th>${zh ? "判定" : "Decision"}</th>
        <th>${zh ? "策略说明" : "Policy"}</th>
        <th class="num">${zh ? "日均花费" : "Replay $/d"}</th>
        <th class="num">${zh ? "较基线变化" : "Delta"}</th>
        <th class="num">${zh ? "缓存写入/天" : "Cache Wr/d"}</th>
        <th class="num">${zh ? "辅助开销/天" : "Overhead/d"}</th>
        <th class="num">${zh ? "热窗失效" : "Warm Evict"}</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
</body>
</html>`;
}

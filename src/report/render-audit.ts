import { homedir } from "node:os";
import { totalTokensOf } from "../core/ledger.js";
import { formatUsd, formatUsdCompact } from "../core/pricing.js";
import type {
  AuditReport,
  BenchResult,
  BenchVariantSummary,
  BenchVariantVerdict,
  BucketBreakdown,
  Finding,
  ReplayResult,
  ReplayVariantVerdict,
  TokenTotals,
  Value,
} from "../core/types.js";
import {
  type GroupedRootCause,
  type ReportLang,
  evidenceBadgeText,
  getRootCauseCopy,
  groupFindingsByRootCause,
  localizeFindingTitle,
  splitEvidenceRef,
  uxLevelBadgeText,
} from "./explain.js";
import {
  type RankedCandidate,
  buildDecisionSummaryLine,
  formatCalibrationFlag,
  formatSavingsRangeCompact,
  localizeReason,
  rankCandidates,
  verdictLabel,
} from "./render-bench.js";
import {
  type RankedReplayCandidate,
  localizeReplayReason,
  rankReplayCandidates,
  replayVerdictLabel,
} from "./render-replay.js";

const HOME = homedir();

export interface RenderAuditOptions {
  readonly lang?: ReportLang;
  readonly share?: boolean;
  readonly elapsedMs?: number;
}

function fmtTok(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return `${sign}${Math.round(abs)}`;
}

function cacheHitPct(t: TokenTotals): string {
  const denom = t.uncachedInput + t.cacheRead + t.cacheWriteShort + t.cacheWriteLong;
  if (denom <= 0) return "—";
  return `${((t.cacheRead / denom) * 100).toFixed(1)}%`;
}

function fmtSpendVal(v: Value<number>, partial = false): string {
  if (v.kind === "unavailable") {
    return v.reason.startsWith("unpriced") ? "unpriced" : "—";
  }
  return partial ? `${formatUsd(v.value)}*` : formatUsd(v.value);
}

function fmtSpendCompactVal(v: Value<number>): string {
  if (v.kind === "unavailable") return "—";
  return formatUsdCompact(v.value);
}

function fmtSpendCompactNum(n: number | null): string {
  if (n === null) return "—";
  return formatUsdCompact(n);
}

function fmtRangeTuple(r: [number, number] | null): string {
  if (!r) return "—";
  if (r[0] === r[1]) return formatUsdCompact(r[0]);
  return `${formatUsdCompact(r[0])}–${formatUsdCompact(r[1])}`;
}

function fmtRangeVal(v: Value<[number, number]>): string {
  if (v.kind === "unavailable") return "—";
  return fmtRangeTuple(v.value);
}

function calcAfterFixTuple(
  spendMicroUsd: number | null,
  sav: [number, number] | null,
): [number, number] | null {
  if (spendMicroUsd === null || sav === null) return null;
  return [Math.max(0, spendMicroUsd - sav[1]), Math.max(0, spendMicroUsd - sav[0])];
}

function fmtAfterFixFromValues(
  spend: Value<number>,
  sav: Value<[number, number]>,
): string {
  if (spend.kind !== "known" || sav.kind !== "known") return "—";
  return fmtRangeTuple(calcAfterFixTuple(spend.value, sav.value));
}

function displayProject(projectPath: string): string {
  if (projectPath === "<project>") return "<project>";
  if (HOME && projectPath.startsWith(HOME)) return `~${projectPath.slice(HOME.length)}`;
  return projectPath;
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatBreakableCode(s: string): string {
  // Allow clean line breaks after `/`, `.`, `_`, `,`, or long hyphenated segments —
  // never split short suffixes like `feature-2` into `feature-` + `2`.
  return escapeHtml(s)
    .replace(/([/_.,])/g, "$1<wbr>")
    .replace(/([a-zA-Z0-9]{4,}-)(?=[a-zA-Z0-9]{4,})/g, "$1<wbr>");
}

function renderScopeItemsHtml(features: string[]): string {
  const shown = features.length <= 3 ? features : features.slice(0, 2);
  const extra = features.length > 3 ? features.length - 2 : 0;
  const items = shown.map((f) => {
    const cls = f.length <= 18 ? ' class="nw"' : "";
    const inner = f.length <= 18 ? escapeHtml(f) : formatBreakableCode(f);
    return `<div class="scope-item"><code${cls}>${inner}</code></div>`;
  });
  if (extra > 0) {
    items.push(`<div class="scope-item muted-xs">+${extra}</div>`);
  }
  return items.join("");
}

function formatFileLocHtml(loc: string): string {
  const slashIdx = loc.lastIndexOf("/");
  if (slashIdx < 0) {
    return `<span class="path-file">${escapeHtml(loc)}</span>`;
  }
  const dir = loc.slice(0, slashIdx + 1);
  const file = loc.slice(slashIdx + 1);
  return `<span class="path-dir">${escapeHtml(dir).replaceAll("/", "/<wbr>")}</span><span class="path-file">${escapeHtml(file)}</span>`;
}

function renderInlineHtml(s: string): string {
  return escapeHtml(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function escapeMd(s: string): string {
  return s.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function collectUniqueSteps(findings: Finding[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of findings) {
    for (const s of f.remediation.steps) {
      const t = s.trim();
      const key = t.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(t);
      if (out.length >= 4) return out;
    }
  }
  return out;
}

interface CostBucketRow {
  label: string;
  microUsd: number;
  pct: number;
  color: string;
}

interface CostBarModel {
  readonly title: string;
  readonly buckets: CostBucketRow[];
}

function familyRelativeWeights(modelName: string): {
  uncachedInput: number;
  cacheRead: number;
  cacheWriteShort: number;
  cacheWriteLong: number;
  output: number;
} {
  const m = modelName.toLowerCase();
  if (m.includes("claude") || m.includes("anthropic")) {
    return { uncachedInput: 1, cacheRead: 0.1, cacheWriteShort: 1.25, cacheWriteLong: 2.0, output: 5.0 };
  }
  if (m.includes("gpt") || m.includes("openai") || /\bo[134]\b/.test(m)) {
    return { uncachedInput: 1, cacheRead: 0.1, cacheWriteShort: 1.0, cacheWriteLong: 1.0, output: 4.0 };
  }
  if (m.includes("gemini") || m.includes("google")) {
    return { uncachedInput: 1, cacheRead: 0.1, cacheWriteShort: 1.0, cacheWriteLong: 1.0, output: 4.0 };
  }
  return { uncachedInput: 1, cacheRead: 0.1, cacheWriteShort: 1.25, cacheWriteLong: 2.0, output: 4.0 };
}

function buildCostBarModel(
  overall: BucketBreakdown,
  byModel: Record<string, BucketBreakdown>,
  byFeature: Record<string, BucketBreakdown>,
  lang: ReportLang,
): CostBarModel {
  const zh = lang === "zh";
  const total = overall.costMicroUsd.kind === "known" ? overall.costMicroUsd.value : 0;
  const cb = overall.costBucketsMicroUsd;
  const unalloc = cb.unallocated ?? 0;

  // When >=50% of reported spend came from custom/newer models absent from the static price catalog,
  // avoid rendering a useless 100% solid-gray bar: estimate bucket split proportionally from each
  // model's actual token buckets × provider-family weights, anchored strictly to reported spend.
  if (total > 0 && unalloc >= total * 0.5) {
    let estUncached = 0;
    let estCacheRead = 0;
    let estCwShort = 0;
    let estCwLong = 0;
    let estOutput = 0;
    let estCliff = 0;
    let estTier = 0;
    let estTool = 0;
    let estimatedTotal = 0;

    const modelEntries = Object.entries(byModel);
    const sources: Array<[string, BucketBreakdown]> =
      modelEntries.length > 0 ? modelEntries : [["generic", overall]];

    for (const [mName, b] of sources) {
      if (b.costMicroUsd.kind !== "known" || b.costMicroUsd.value <= 0) continue;
      const mCost = b.costMicroUsd.value;
      const mCb = b.costBucketsMicroUsd;
      const mUnalloc = mCb.unallocated ?? 0;
      if (mUnalloc < mCost * 0.5) {
        estUncached += mCb.uncachedInput;
        estCacheRead += mCb.cacheRead;
        estCwShort += mCb.cacheWriteShort;
        estCwLong += mCb.cacheWriteLong;
        estOutput += mCb.output;
        estCliff += mCb.longContextSurcharge;
        estTier += mCb.tierSurcharge;
        estTool += mCb.serverTool;
        estimatedTotal += mCost - mUnalloc;
        continue;
      }
      const w = familyRelativeWeights(mName);
      const t = b.tokens;
      const wIn = Math.max(0, t.uncachedInput) * w.uncachedInput;
      const wCr = Math.max(0, t.cacheRead) * w.cacheRead;
      const wCwS = Math.max(0, t.cacheWriteShort) * w.cacheWriteShort;
      const wCwL = Math.max(0, t.cacheWriteLong) * w.cacheWriteLong;
      const wOut = Math.max(0, t.output) * w.output;
      const wSum = wIn + wCr + wCwS + wCwL + wOut;
      if (wSum > 0) {
        estUncached += Math.round((mCost * wIn) / wSum);
        estCacheRead += Math.round((mCost * wCr) / wSum);
        estCwShort += Math.round((mCost * wCwS) / wSum);
        estCwLong += Math.round((mCost * wCwL) / wSum);
        estOutput += Math.round((mCost * wOut) / wSum);
        estimatedTotal += mCost;
      }
    }

    if (estimatedTotal >= total * 0.5) {
      const estRows = [
        { label: zh ? "缓存读取 (Cache Read)" : "Cache Read", microUsd: estCacheRead, color: "#2563eb" },
        { label: zh ? "未命中输入 (Uncached Input)" : "Uncached Input", microUsd: estUncached, color: "#0891b2" },
        { label: zh ? "输出与思考 (Output)" : "Output & Reasoning", microUsd: estOutput, color: "#7c3aed" },
        { label: zh ? "缓存写入 1h TTL" : "Cache Write (1h TTL)", microUsd: estCwLong, color: "#d97706" },
        { label: zh ? "缓存写入 5m TTL" : "Cache Write (5m TTL)", microUsd: estCwShort, color: "#eab308" },
        { label: zh ? "长上下文附加费" : "Long-Context Cliff", microUsd: estCliff, color: "#dc2626" },
        { label: zh ? "优先通道附加费" : "Priority Tier", microUsd: estTier, color: "#db2777" },
        { label: zh ? "服务端工具费" : "Server Tools", microUsd: estTool, color: "#059669" },
      ]
        .filter((b) => b.microUsd > 0)
        .sort((a, b) => b.microUsd - a.microUsd)
        .map((b) => ({ ...b, pct: total > 0 ? (b.microUsd / total) * 100 : 0 }));

      if (estRows.length > 0) {
        return {
          title: zh
            ? "费用构成（按厂商权重由实报账单估算分桶）"
            : "Cost Composition (Estimated Split From Reported Spend & Token Buckets)",
          buckets: estRows,
        };
      }
    }

    // Fallback when token buckets are also unavailable: show spend split by feature instead of solid gray
    const featPalette = ["#059669", "#2563eb", "#7c3aed", "#d97706", "#64748b"];
    const sortedFeats = Object.entries(byFeature)
      .filter(([, b]) => b.costMicroUsd.kind === "known" && b.costMicroUsd.value > 0)
      .sort((a, b) => {
        const ca = a[1].costMicroUsd.kind === "known" ? a[1].costMicroUsd.value : 0;
        const cbVal = b[1].costMicroUsd.kind === "known" ? b[1].costMicroUsd.value : 0;
        return cbVal - ca;
      });
    if (sortedFeats.length > 0) {
      const top = sortedFeats.slice(0, 4);
      const restMicro = sortedFeats
        .slice(4)
        .reduce((s, [, b]) => s + (b.costMicroUsd.kind === "known" ? b.costMicroUsd.value : 0), 0);
      const featRows: CostBucketRow[] = top.map(([name, b], idx) => {
        const val = b.costMicroUsd.kind === "known" ? b.costMicroUsd.value : 0;
        return {
          label: name,
          microUsd: val,
          pct: total > 0 ? (val / total) * 100 : 0,
          color: featPalette[idx % featPalette.length],
        };
      });
      if (restMicro > 0) {
        featRows.push({
          label: zh ? "其他模块" : "Other",
          microUsd: restMicro,
          pct: total > 0 ? (restMicro / total) * 100 : 0,
          color: "#94a3b8",
        });
      }
      return {
        title: zh ? "费用分布（按业务模块）" : "Spend Distribution by Feature",
        buckets: featRows,
      };
    }
  }

  const raw = [
    { label: zh ? "缓存读取 (Cache Read)" : "Cache Read", microUsd: cb.cacheRead, color: "#2563eb" },
    { label: zh ? "未命中输入 (Uncached Input)" : "Uncached Input", microUsd: cb.uncachedInput, color: "#0891b2" },
    { label: zh ? "输出与思考 (Output)" : "Output & Reasoning", microUsd: cb.output, color: "#7c3aed" },
    { label: zh ? "缓存写入 1h TTL" : "Cache Write (1h TTL)", microUsd: cb.cacheWriteLong, color: "#d97706" },
    { label: zh ? "缓存写入 5m TTL" : "Cache Write (5m TTL)", microUsd: cb.cacheWriteShort, color: "#eab308" },
    { label: zh ? "长上下文附加费" : "Long-Context Cliff", microUsd: cb.longContextSurcharge, color: "#dc2626" },
    { label: zh ? "优先通道附加费" : "Priority Tier", microUsd: cb.tierSurcharge, color: "#db2777" },
    { label: zh ? "服务端工具费" : "Server Tools", microUsd: cb.serverTool, color: "#059669" },
    { label: zh ? "未分桶账单（未知模型单价）" : "Unallocated Reported (Unknown Catalog Rate)", microUsd: unalloc, color: "#71717a" },
  ];
  return {
    title: zh ? "费用构成" : "Cost Composition",
    buckets: raw
      .filter((b) => b.microUsd > 0)
      .sort((a, b) => b.microUsd - a.microUsd)
      .map((b) => ({ ...b, pct: total > 0 ? (b.microUsd / total) * 100 : 0 })),
  };
}

function scopePreview(features: string[]): string {
  if (features.length <= 3) return features.join(", ");
  return `${features.slice(0, 2).join(", ")} +${features.length - 2}`;
}

function groupHitCount(g: GroupedRootCause, isFull: boolean): number {
  const hasTraceMoney = g.findings.some((f) => f.currentSpendMicroUsd.kind === "known");
  if (isFull && hasTraceMoney) return g.findings.length;
  return g.findings.reduce((sum, f) => {
    if (f.totalMatches !== undefined && f.totalMatches > 0) return sum + f.totalMatches;
    return sum + Math.max(1, f.codeRefs.length);
  }, 0);
}

type GroupVerifyStatus = "verified_ship" | "verified_blocked" | "verified_tradeoff" | "unverified" | "no_replay";

interface BoundVerificationSummary {
  readonly status: GroupVerifyStatus;
  readonly benches: BenchResult[];
  readonly replays: ReplayResult[];
  readonly approved: Array<{ bench: BenchResult; rc: RankedCandidate }>;
  readonly rejected: Array<{ bench: BenchResult; rc: RankedCandidate }>;
  readonly tradeoffs: Array<{ bench: BenchResult; rc: RankedCandidate }>;
  readonly replayApproved: Array<{ replay: ReplayResult; rc: RankedReplayCandidate }>;
  readonly replayRejected: Array<{ replay: ReplayResult; rc: RankedReplayCandidate }>;
}

function bindVerifications(
  allMajor: GroupedRootCause[],
  verifications: readonly BenchResult[],
  replays: readonly ReplayResult[] = [],
): Map<string, BoundVerificationSummary> {
  const bucketMap = new Map<string, BenchResult[]>();
  const replayBucketMap = new Map<string, ReplayResult[]>();
  for (const g of allMajor) {
    bucketMap.set(g.refNum, []);
    replayBucketMap.set(g.refNum, []);
  }

  for (const v of verifications) {
    let target = v.targetRootKey
      ? allMajor.find((g) => g.rootKey === v.targetRootKey)
      : undefined;
    if (!target && !v.targetRootKey) {
      target = allMajor.find(
        (g) =>
          g.features.includes(v.feature) &&
          (g.rootKey === "flagship_model_overprovisioning" || g.rootKey === "excessive_reasoning_budget"),
      );
    }
    if (target) {
      bucketMap.get(target.refNum)!.push(v);
    }
  }

  for (const r of replays) {
    let target = r.targetRootKey
      ? allMajor.find((g) => g.rootKey === r.targetRootKey)
      : undefined;
    if (!target) {
      target = allMajor.find((g) => g.features.includes(r.feature));
    }
    if (target) {
      replayBucketMap.get(target.refNum)!.push(r);
    }
  }

  const byRef = new Map<string, BoundVerificationSummary>();
  for (const g of allMajor) {
    const benches = bucketMap.get(g.refNum) ?? [];
    const boundReplays = replayBucketMap.get(g.refNum) ?? [];
    const approved: Array<{ bench: BenchResult; rc: RankedCandidate }> = [];
    const rejected: Array<{ bench: BenchResult; rc: RankedCandidate }> = [];
    const tradeoffs: Array<{ bench: BenchResult; rc: RankedCandidate }> = [];
    for (const bench of benches) {
      for (const rc of rankCandidates(bench)) {
        if (rc.verdict.verdict === "IMPROVED") approved.push({ bench, rc });
        else if (rc.verdict.verdict === "REGRESSED") rejected.push({ bench, rc });
        else tradeoffs.push({ bench, rc });
      }
    }
    approved.sort((a, b) => (a.rc.verdict.costPerPassedDeltaPct ?? 0) - (b.rc.verdict.costPerPassedDeltaPct ?? 0));

    const replayApproved: Array<{ replay: ReplayResult; rc: RankedReplayCandidate }> = [];
    const replayRejected: Array<{ replay: ReplayResult; rc: RankedReplayCandidate }> = [];
    for (const replay of boundReplays) {
      for (const rc of rankReplayCandidates(replay)) {
        if (rc.verdict.verdict === "COST_VERIFIED") replayApproved.push({ replay, rc });
        else if (rc.verdict.verdict === "COST_REGRESSION" || rc.verdict.verdict === "ZERO_IMPACT") {
          replayRejected.push({ replay, rc });
        }
      }
    }
    replayApproved.sort((a, b) => a.rc.verdict.dailyDeltaMicroUsd - b.rc.verdict.dailyDeltaMicroUsd);

    let status: GroupVerifyStatus;
    if (benches.length > 0 || boundReplays.length > 0) {
      const replayHasCostWin = boundReplays.length === 0 || replayApproved.length > 0;
      const benchHasQualityWin = benches.length === 0 || approved.length > 0;
      if (replayHasCostWin && benchHasQualityWin) {
        status = "verified_ship";
      } else if (boundReplays.length > 0 && replayApproved.length === 0 && replayRejected.length === 0) {
        status = "verified_tradeoff";
      } else if (benches.length > 0 && approved.length === 0 && tradeoffs.length > 0 && replayHasCostWin) {
        status = "verified_tradeoff";
      } else {
        status = "verified_blocked";
      }
    } else {
      status = g.verificationGate === "replay_required" ? "unverified" : "no_replay";
    }
    byRef.set(g.refNum, {
      status,
      benches,
      replays: boundReplays,
      approved,
      rejected,
      tradeoffs,
      replayApproved,
      replayRejected,
    });
  }
  return byRef;
}

function statusLabel(status: GroupVerifyStatus, lang: ReportLang): string {
  const zh = lang === "zh";
  switch (status) {
    case "verified_ship":
      return zh ? "已实测 · 可行" : "VERIFIED · SHIP";
    case "verified_blocked":
      return zh ? "已实测 · 拦截" : "VERIFIED · BLOCKED";
    case "verified_tradeoff":
      return zh ? "已实测 · 权衡" : "VERIFIED · TRADEOFF";
    case "unverified":
      return zh ? "待实测" : "UNVERIFIED";
    case "no_replay":
      return zh ? "无需回放" : "NO REPLAY";
  }
}

function statusBadgeHtml(status: GroupVerifyStatus, lang: ReportLang): string {
  const cls =
    status === "verified_ship"
      ? "b-go"
      : status === "verified_blocked"
        ? "b-high"
        : status === "verified_tradeoff"
          ? "b-med"
          : status === "unverified"
            ? "b-verify"
            : "b-infra";
  return `<span class="badge ${cls}">${statusLabel(status, lang)}</span>`;
}

function variantDisplayName(s: BenchVariantSummary): string {
  return s.description ? s.description : s.name;
}

interface EffectiveRowEconomics {
  readonly spendMicroUsd: number | null;
  readonly afterRangeMicroUsd: [number, number] | null;
  readonly savingsRangeMicroUsd: [number, number] | null;
  readonly basis:
    | "verified_calibrated"
    | "verified_sample"
    | "verified_blocked"
    | "verified_tradeoff"
    | "exact_or_sim"
    | "pool_only"
    | "none";
  readonly verificationSource?: "dual_gate" | "replay" | "bench" | "exact" | "sim";
  readonly basisLabel: string;
  readonly pctOnlyLabel?: string;
}

function resolveEffectiveRowEconomics(
  g: GroupedRootCause,
  bound: BoundVerificationSummary,
  lang: ReportLang,
  windowDays = 14,
): EffectiveRowEconomics {
  const zh = lang === "zh";
  const spend = g.totalSpendMicroUsd;

  if (bound.status === "verified_blocked") {
    return {
      spendMicroUsd: spend,
      afterRangeMicroUsd: spend !== null ? [spend, spend] : null,
      savingsRangeMicroUsd: spend !== null ? [0, 0] : null,
      basis: "verified_blocked",
      basisLabel: zh ? "实测拦截" : "Blocked",
    };
  }

  if (bound.status === "verified_tradeoff") {
    return {
      spendMicroUsd: spend,
      afterRangeMicroUsd: null,
      savingsRangeMicroUsd: null,
      basis: "verified_tradeoff",
      basisLabel: zh ? "待权衡 / 未闭环" : "Incomplete / Tradeoff",
    };
  }

  // Tier 1 (Highest Accuracy): Multi-Day Chronological Replay (`trimto replay`)
  if (bound.status === "verified_ship" && bound.replayApproved.length > 0) {
    const bestR = bound.replayApproved[0];
    const vd = bestR.rc.verdict;
    const pct = Math.abs(vd.dailyDeltaPct);
    const windowSavFromReplay = Math.round(Math.abs(vd.dailyDeltaMicroUsd) * Math.max(1, windowDays));
    if (spend !== null && spend > 0) {
      const sav = Math.min(spend, windowSavFromReplay);
      const after = Math.max(0, spend - sav);
      return {
        spendMicroUsd: spend,
        afterRangeMicroUsd: [after, after],
        savingsRangeMicroUsd: [sav, sav],
        basis: "verified_calibrated",
        verificationSource: bound.approved.length > 0 ? "dual_gate" : "replay",
        basisLabel: zh ? `多日回放 -${pct.toFixed(1)}%` : `Timeline -${pct.toFixed(1)}%`,
      };
    }
    return {
      spendMicroUsd: spend,
      afterRangeMicroUsd: null,
      savingsRangeMicroUsd: null,
      basis: "verified_sample",
      pctOnlyLabel: `-${pct.toFixed(1)}%`,
      basisLabel: zh ? `${bestR.replay.daysCovered}天全量回放` : `${bestR.replay.daysCovered}d timeline`,
    };
  }

  if (bound.status === "verified_ship" && bound.approved.length > 0) {
    // Sum verified savings strictly across distinct benchmarked features — NEVER extrapolate
    // one benchmarked feature's reduction % onto unbenchmarked sibling features in the same group!
    const bestByFeature = new Map<string, (typeof bound.approved)[number]>();
    for (const item of bound.approved) {
      if (!bestByFeature.has(item.bench.feature)) {
        bestByFeature.set(item.bench.feature, item);
      }
    }
    const windowScale = Math.max(1, windowDays) / 30;
    let totalSavLo = 0;
    let totalSavHi = 0;
    let totalBenchSliceWindow = 0;
    let hasCalibrated = false;

    for (const item of bestByFeature.values()) {
      const cal = item.rc.verdict.calibratedMonthly;
      if (!cal) continue;
      hasCalibrated = true;
      const sliceWin = Math.round(cal.affectedMonthlyBaselineMicroUsd * windowScale);
      const fLo = Math.max(0, Math.min(sliceWin, Math.round(cal.savingsRangeMicroUsd[0] * windowScale)));
      const fHi = Math.max(0, Math.min(sliceWin, Math.round(cal.savingsRangeMicroUsd[1] * windowScale)));
      totalBenchSliceWindow += sliceWin;
      totalSavLo += fLo;
      totalSavHi += fHi;
    }

    if (spend !== null && spend > 0 && hasCalibrated) {
      const savLo = Math.min(spend, totalSavLo);
      const savHi = Math.min(spend, totalSavHi);
      const afterLo = Math.max(0, spend - savHi);
      const afterHi = Math.max(0, spend - savLo);
      const isPartialGroup = bestByFeature.size < g.features.length && totalBenchSliceWindow < spend * 0.9;
      const redLo = (savLo / spend) * 100;
      const redHi = (savHi / spend) * 100;
      const redTxt =
        Math.abs(redHi - redLo) >= 1
          ? `-${redLo.toFixed(0)}%–${redHi.toFixed(0)}%`
          : `-${redHi.toFixed(0)}%`;
      const basisLabel = isPartialGroup
        ? zh
          ? `实测 ${bestByFeature.size}/${g.features.length} 模块 (${redTxt})`
          : `${bestByFeature.size}/${g.features.length} feat. verified (${redTxt})`
        : zh
          ? `实测校准 ${redTxt}`
          : `Verified ${redTxt}`;
      return {
        spendMicroUsd: spend,
        afterRangeMicroUsd: [afterLo, afterHi],
        savingsRangeMicroUsd: [savLo, savHi],
        basis: "verified_calibrated",
        verificationSource: "bench",
        basisLabel,
      };
    }
    const best = bound.approved[0];
    const vd = best.rc.verdict;
    if (vd.costPerPassedDeltaPct !== null) {
      return {
        spendMicroUsd: spend,
        afterRangeMicroUsd: null,
        savingsRangeMicroUsd: null,
        basis: "verified_sample",
        pctOnlyLabel: `${vd.costPerPassedDeltaPct.toFixed(1)}%`,
        basisLabel: zh ? "样本实测" : "Sample bench",
      };
    }
  }

  if (g.savingsRangeMicroUsd) {
    const after = calcAfterFixTuple(spend, g.savingsRangeMicroUsd);
    return {
      spendMicroUsd: spend,
      afterRangeMicroUsd: after,
      savingsRangeMicroUsd: g.savingsRangeMicroUsd,
      basis: "exact_or_sim",
      verificationSource: g.economicEvidence === "E" ? "exact" : "sim",
      basisLabel: evidenceBadgeText(g.economicEvidence, lang),
    };
  }

  if (spend !== null && spend > 0) {
    return {
      spendMicroUsd: spend,
      afterRangeMicroUsd: null,
      savingsRangeMicroUsd: null,
      basis: "pool_only",
      basisLabel: evidenceBadgeText("A", lang),
    };
  }

  return {
    spendMicroUsd: spend,
    afterRangeMicroUsd: null,
    savingsRangeMicroUsd: null,
    basis: "none",
    basisLabel: "",
  };
}

function buildRowVerificationLine(bound: BoundVerificationSummary, lang: ReportLang): {
  text: string;
  kind: "go" | "no" | "warn" | "none";
} {
  const zh = lang === "zh";
  if (bound.benches.length === 0 && bound.replays.length === 0) return { text: "", kind: "none" };

  if (bound.status === "verified_blocked" && bound.replays.length > 0 && bound.replayApproved.length === 0) {
    const topRej = bound.replayRejected[0];
    const why = topRej
      ? topRej.rc.verdict.reasons.map((r) => localizeReplayReason(r, lang)).join("；")
      : "";
    const text = zh
      ? `多日回放拦截（账单未降反贵或无收益）：${why}`
      : `Blocked by multi-day timeline replay: ${why}`;
    return { text, kind: "no" };
  }

  if (bound.status === "verified_ship") {
    const bits: string[] = [];
    if (bound.replayApproved.length > 0) {
      const br = bound.replayApproved[0];
      const v = br.rc.verdict;
      bits.push(
        zh
          ? `${br.replay.daysCovered}天回放：${br.rc.summary.description ?? br.rc.summary.name}（-${formatUsd(Math.abs(v.dailyDeltaMicroUsd))}/天，${v.dailyDeltaPct.toFixed(1)}%）`
          : `${br.replay.daysCovered}d replay: ${br.rc.summary.description ?? br.rc.summary.name} (-${formatUsd(Math.abs(v.dailyDeltaMicroUsd))}/d, ${v.dailyDeltaPct.toFixed(1)}%)`,
      );
    }
    if (bound.approved.length > 0) {
      const best = bound.approved[0];
      const s = best.rc.summary;
      const featPrefix = bound.benches.length > 1 ? `${best.bench.feature}: ` : "";
      bits.push(
        zh
          ? `${bound.replayApproved.length > 0 ? "质量回放" : "实测可行"}：${featPrefix}${variantDisplayName(s)}（${s.passed}/${s.total} 通过，核心 ${s.criticalPassed}/${s.criticalTotal}）`
          : `${bound.replayApproved.length > 0 ? "Quality" : "Verified"}: ${featPrefix}${variantDisplayName(s)} (${s.passed}/${s.total} pass, crit ${s.criticalPassed}/${s.criticalTotal})`,
      );
    }
    const rejTotal = bound.rejected.length + bound.replayRejected.length;
    if (rejTotal > 0) {
      bits.push(zh ? `另 ${rejTotal} 项已拦截` : `${rejTotal} rejected`);
    }
    return { text: bits.join(zh ? "；" : "; "), kind: "go" };
  }

  if (bound.tradeoffs.length > 0) {
    const top = bound.tradeoffs[0];
    const s = top.rc.summary;
    const text = zh
      ? `实测待权衡：${variantDisplayName(s)}（${s.passed}/${s.total} 通过，${top.rc.verdict.reasons.map((r) => localizeReason(r, lang)).join("；")}）`
      : `Tradeoff: ${variantDisplayName(s)} (${s.passed}/${s.total} pass; ${top.rc.verdict.reasons.join("; ")})`;
    return { text, kind: "warn" };
  }

  const firstRej = bound.rejected[0];
  const why = firstRej
    ? firstRej.rc.verdict.reasons.map((r) => localizeReason(r, lang)).join("；")
    : "";
  const text = zh
    ? `实测拦截（${bound.rejected.length} 个候选均未通过）：${why}`
    : `Blocked (${bound.rejected.length} candidate(s) rejected): ${why}`;
  return { text, kind: "no" };
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Markdown Renderer (EN & ZH)
// ═════════════════════════════════════════════════════════════════════════════

export function renderAuditMarkdown(report: AuditReport, opts: RenderAuditOptions = {}): string {
  const lang: ReportLang = opts.lang ?? "en";
  const zh = lang === "zh";
  const wDays = report.windowDays;
  const proj = displayProject(report.projectPath);
  const totalCost = report.overall.costMicroUsd.kind === "known" ? report.overall.costMicroUsd.value : 0;
  const { allMajor, minorDirect } = groupFindingsByRootCause(report.findings, totalCost, lang);
  const verifications = report.verifications ?? [];
  const replays = report.replays ?? [];
  const byRef = bindVerifications(allMajor, verifications, replays);
  const hasAnyVerified = Array.from(byRef.values()).some((b) => b.benches.length > 0 || b.replays.length > 0);
  const lines: string[] = [];

  lines.push(
    hasAnyVerified
      ? zh
        ? `# TrimTo AI 工程成本诊断与实测验收报告 — \`${proj}\``
        : `# TrimTo AI Engineering Cost Audit & Verification Report — \`${proj}\``
      : zh
        ? `# TrimTo AI 工程成本诊断报告 — \`${proj}\``
        : `# TrimTo AI Engineering Cost Report — \`${proj}\``,
  );
  lines.push("");
  lines.push(
    report.mode === "full"
      ? `> **${zh ? "周期" : "Window"}**: ${wDays}d · **${zh ? "LLM 调用点" : "Callsites"}**: ${report.scan.callsites.length} · **${zh ? "运行事件" : "Trace Events"}**: ${report.traceSource?.eventsLoaded.toLocaleString("en-US") ?? 0} · **${zh ? "生成" : "Generated"}**: ${report.generatedAt.slice(0, 19).replace("T", " ")} UTC`
      : `> **${zh ? "模式" : "Mode"}**: ${zh ? "静态源码扫描（未接入运行日志）" : "Static Code Scan (No Runtime Traces)"} · **${zh ? "扫描文件" : "Files"}**: ${report.scan.filesScanned} · **${zh ? "LLM 调用点" : "Callsites"}**: ${report.scan.callsites.length}`,
  );
  lines.push("");

  // Section 1
  lines.push(
    report.mode === "full"
      ? zh
        ? "## 1. 账单总览"
        : "## 1. Spend Overview"
      : zh
        ? "## 1. 扫描总览"
        : "## 1. Scan Overview",
  );
  lines.push("");

  if (report.mode === "full") {
    const daily = totalCost > 0 && wDays > 0 ? formatUsd(Math.round(totalCost / wDays)) : "—";
    const recentDailyStr =
      report.steadyState?.recentDailySpendMicroUsd.kind === "known"
        ? ` · ${zh ? `近 ${report.steadyState.recentDays}d 稳态` : `Recent ${report.steadyState.recentDays}d steady-state`} ~${formatUsd(report.steadyState.recentDailySpendMicroUsd.value)}/${zh ? "天" : "day"}`
        : "";
    const eligHitStr =
      report.steadyState?.eligibleCacheHitRate?.kind === "known"
        ? ` · EligibleHitRate **${(report.steadyState.eligibleCacheHitRate.value * 100).toFixed(1)}%**`
        : "";
    lines.push(
      `- **${zh ? `估算花费 (${wDays}d)` : `Est. Spend (${wDays}d)`}**: **${fmtSpendVal(report.overall.costMicroUsd, report.overall.unpricedModels.length > 0)}** (~${daily}/${zh ? "天" : "day"}${recentDailyStr})`,
    );
    lines.push(
      `- **Tokens**: **${fmtTok(totalTokensOf(report.overall.tokens))}** · ${zh ? "缓存命中率" : "Cache hit"} **${cacheHitPct(report.overall.tokens)}**${eligHitStr}`,
    );
    lines.push(
      `- **${zh ? "规模" : "Volume"}**: **${report.overall.calls.toLocaleString("en-US")}** ${zh ? "次调用" : "calls"} · **${report.overall.traces.toLocaleString("en-US")}** ${zh ? "条运行" : "runs"} · **${report.scan.callsites.length}** ${zh ? "个代码调用点" : "code callsites"}`,
    );
    lines.push("");

    lines.push(zh ? "### 1.1 按业务模块拆分" : "### 1.1 By Feature / Workflow");
    lines.push("");
    lines.push(
      zh
        ? "| 业务模块 / functionId | 调用数 | 运行数 | 缓存% | Input | Cache Read | Output | 估算花费 | 占比 |"
        : "| Feature / functionId | Calls | Runs | Cache% | Input | Cache Read | Output | Est. Cost | Share |",
    );
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    const feats = Object.entries(report.byFeature).sort((a, b) => {
      const ca = a[1].costMicroUsd.kind === "known" ? a[1].costMicroUsd.value : -1;
      const cb = b[1].costMicroUsd.kind === "known" ? b[1].costMicroUsd.value : -1;
      return cb - ca;
    });
    for (const [fKey, b] of feats) {
      const c = b.costMicroUsd.kind === "known" ? b.costMicroUsd.value : 0;
      const sh = totalCost > 0 ? `${((c / totalCost) * 100).toFixed(1)}%` : "—";
      lines.push(
        `| \`${escapeMd(fKey)}\` | ${b.calls.toLocaleString("en-US")} | ${b.traces.toLocaleString("en-US")} | ${cacheHitPct(b.tokens)} | ${fmtTok(b.tokens.uncachedInput)} | ${fmtTok(b.tokens.cacheRead)} | ${fmtTok(b.tokens.output)} | **${fmtSpendVal(b.costMicroUsd, b.unpricedModels.length > 0)}** | ${sh} |`,
      );
    }
    lines.push("");

    lines.push(zh ? "### 1.2 按模型拆分" : "### 1.2 By Model");
    lines.push("");
    lines.push(
      zh
        ? "| 模型 | 调用数 | Tokens | 缓存% | Input | Cache Read | Output | 估算花费 | 占比 |"
        : "| Model | Calls | Tokens | Cache% | Input | Cache Read | Output | Est. Cost | Share |",
    );
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    const models = Object.entries(report.byModel).sort((a, b) => {
      const ca = a[1].costMicroUsd.kind === "known" ? a[1].costMicroUsd.value : -1;
      const cb = b[1].costMicroUsd.kind === "known" ? b[1].costMicroUsd.value : -1;
      return cb - ca;
    });
    for (const [m, b] of models) {
      const c = b.costMicroUsd.kind === "known" ? b.costMicroUsd.value : 0;
      const sh = totalCost > 0 && b.costMicroUsd.kind === "known" ? `${((c / totalCost) * 100).toFixed(1)}%` : "—";
      lines.push(
        `| \`${escapeMd(m)}\` | ${b.calls.toLocaleString("en-US")} | ${fmtTok(totalTokensOf(b.tokens))} | ${cacheHitPct(b.tokens)} | ${fmtTok(b.tokens.uncachedInput)} | ${fmtTok(b.tokens.cacheRead)} | ${fmtTok(b.tokens.output)} | ${fmtSpendVal(b.costMicroUsd)} | ${sh} |`,
      );
    }
    lines.push("");
  } else {
    lines.push(
      zh
        ? `当前为静态扫描模式，共识别 **${report.scan.callsites.length}** 个 LLM 调用点与 **${report.scan.logSources.length}** 个可用日志/埋点源。接入运行日志后即可算出真实花费与可省金额。`
        : `Static scan discovered **${report.scan.callsites.length}** LLM callsite(s) and **${report.scan.logSources.length}** telemetry/log source(s). Supply \`--traces <file>\` for dollar-attributed spend & savings.`,
    );
    lines.push("");
  }

  // Ledger Health upfront section (separated from optimization savings!)
  const lhIssues = report.ledgerHealth?.issues ?? [];
  if (lhIssues.length > 0) {
    lines.push(zh ? "### 账本健康与数据完整度（不计入省钱额）" : "### Ledger Health & Attribution Integrity (Excluded From Savings)");
    lines.push("");
    for (const iss of lhIssues) {
      lines.push(`- **[${iss.ruleId ?? "LEDGER"}]** ${localizeFindingTitle(iss, lang)} — ${iss.remediation.summary}`);
    }
    lines.push("");
  }

  // Section 2 — ONE unified table strictly ordered L0 -> L1 -> L2
  lines.push(zh ? "## 2. 全部优化项与验证结论（按 L0 → L1 → L2 体验安全等级排序）" : "## 2. Optimization Summary (Ranked L0 → L1 → L2 by UX Safety)");
  lines.push("");

  if (allMajor.length > 0 || minorDirect.length > 0) {
    lines.push(
      zh
        ? `| 编号 | 安全等级 | 验证状态 | 根因与实测方案 | 涉及模块 | ${wDays}天支出池 | 优化后花费 | 可省 / 证据口径（${wDays}天） |`
        : `| Ref | UX Tier | Status | Root Cause & Verification | Scope | ${wDays}d Spend Pool | After Fix | Savings / Evidence (${wDays}d) |`,
    );
    lines.push("|---|---|---|---|---|---:|---:|---:|");
    for (const g of allMajor) {
      const bound = byRef.get(g.refNum)!;
      const vLine = buildRowVerificationLine(bound, lang);
      const eff = resolveEffectiveRowEconomics(g, bound, lang, wDays);
      const titleCell = vLine.text ? `**${escapeMd(g.title)}**<br/>${escapeMd(vLine.text)}` : `**${escapeMd(g.title)}**`;
      const savCell =
        eff.basis === "verified_blocked"
          ? `$0 (${eff.basisLabel})`
          : eff.savingsRangeMicroUsd
            ? `**${fmtRangeTuple(eff.savingsRangeMicroUsd)}** (${eff.basisLabel})`
            : eff.pctOnlyLabel
              ? `**${eff.pctOnlyLabel}** (${eff.basisLabel})`
              : eff.basis === "pool_only"
                ? `${zh ? "待实测" : "Pending"} (${eff.basisLabel})`
                : "—";
      lines.push(
        `| ${g.refNum} | ${uxLevelBadgeText(g.uxLevel, lang)} | ${statusLabel(bound.status, lang)} | ${titleCell} | \`${escapeMd(scopePreview(g.features))}\` | ${fmtSpendCompactNum(eff.spendMicroUsd)} | ${fmtRangeTuple(eff.afterRangeMicroUsd)} | ${savCell} |`,
      );
    }
    if (minorDirect.length > 0) {
      const mSpend = minorDirect.reduce((s, g) => s + (g.totalSpendMicroUsd ?? 0), 0);
      lines.push(
        `| ${zh ? "长尾" : "Minor"} | — | — | ${zh ? `${minorDirect.length} 项低影响支出池（合计 <1%）` : `${minorDirect.length} low-impact pools (<1% of spend)`} | — | ${formatUsdCompact(mSpend)} | — | ${zh ? "支出池待验 (A)" : "Spend Pool (A)"} |`,
      );
    }
    lines.push("");
  }

  // Section 3
  lines.push(zh ? "## 3. 根因与实测详单" : "## 3. Root-Cause & Verification Deep Dive");
  lines.push("");

  for (const g of allMajor) {
    const bound = byRef.get(g.refNum)!;
    const eff = resolveEffectiveRowEconomics(g, bound, lang, wDays);
    const spendStr = fmtSpendCompactNum(eff.spendMicroUsd);
    const afterStr = fmtRangeTuple(eff.afterRangeMicroUsd);
    const savStr = eff.savingsRangeMicroUsd
      ? fmtRangeTuple(eff.savingsRangeMicroUsd)
      : eff.pctOnlyLabel ?? "—";
    lines.push(`### ${g.refNum} [${uxLevelBadgeText(g.uxLevel, lang)}] ${g.title}`);
    lines.push("");
    lines.push(
      spendStr === "—"
        ? `- **${zh ? "验证状态" : "Status"}**: ${statusLabel(bound.status, lang)} · **${zh ? "证据口径" : "Evidence"}**: ${eff.basisLabel || evidenceBadgeText(g.economicEvidence, lang)}${eff.pctOnlyLabel ? ` · ${eff.pctOnlyLabel}` : ""}`
        : eff.basis === "pool_only"
          ? `- **${zh ? "验证状态" : "Status"}**: ${statusLabel(bound.status, lang)} · **${zh ? `${wDays}天可优化支出池` : `${wDays}d Addressable Spend Pool`}**: ${spendStr} · **${zh ? "预计可省" : "Savings"}**: ${zh ? "待回放/实测验证（不臆测折扣）" : "Pending Replay/Bench verification (no synthetic % guess)"}`
          : `- **${zh ? "验证状态" : "Status"}**: ${statusLabel(bound.status, lang)} · **${zh ? `${wDays}天花费` : `${wDays}d Spend`}**: ${spendStr} → **${zh ? "优化后花费" : "After Fix"}**: ${afterStr} · **${zh ? `可省（${wDays}天）` : `Savings (${wDays}d)`}**: **${savStr}** (${eff.basisLabel})`,
    );
    if (g.qualityRisks.length > 0) {
      lines.push(`- **${zh ? "体验/质量风险提示" : "UX & Quality Risk"}**: ${g.qualityRisks.join(zh ? "；" : "; ")}`);
    }
    lines.push(`**${zh ? "(1) 问题原因" : "(1) Root Cause"}**: ${g.mechanism}`);
    lines.push("");
    lines.push(`**${zh ? "(2) 修复方案与验证要求" : "(2) Proposed Fix & Verification"}**: ${g.actionSummary}`);
    for (const st of g.steps.length > 0 ? g.steps : collectUniqueSteps(g.findings)) lines.push(`- ${st}`);
    lines.push(`- **${zh ? "上线前需验证" : "Pre-rollout verification"}**: ${g.verifyNote}`);
    lines.push("");
    lines.push(`**${zh ? `(3) 命中明细（${groupHitCount(g, report.mode === "full")} 处）` : `(3) Affected Callsites (${groupHitCount(g, report.mode === "full")})`}**`);
    lines.push("");
    lines.push(
      zh
        ? `| 业务模块 / 代码位置 | 检出情况 | 典型样本（Top 3） | ${wDays}天花费 | 优化后 | 理论可省 |`
        : `| Feature / Callsite | Observed Pattern | Top Examples | ${wDays}d Spend | After Fix | Est. Savings |`,
    );
    lines.push("|---|---|---|---:|---:|---:|");
    for (const f of g.findings) {
      const loc = f.codeRefs[0] ? `\`${f.codeRefs[0].file}:${f.codeRefs[0].line}\`` : "";
      const scope = loc ? `\`${escapeMd(f.featureKey)}\`<br/>${loc}` : `\`${escapeMd(f.featureKey)}\``;
      const ev = f.traceEvidenceRefs.slice(0, 3).map((r) => `\`${escapeMd(r)}\``).join("<br/>") || "—";
      lines.push(
        `| ${scope} | ${escapeMd(localizeFindingTitle(f, lang))} | ${ev} | ${fmtSpendCompactVal(f.currentSpendMicroUsd)} | ${fmtAfterFixFromValues(f.currentSpendMicroUsd, f.estimatedSavings.microUsdRange)} | ${fmtRangeVal(f.estimatedSavings.microUsdRange)} |`,
      );
    }
    lines.push("");

    if (bound.benches.length > 0 || bound.replays.length > 0) {
      lines.push(`**${zh ? "(4) 实测回放验收（trimto replay / bench）" : "(4) Replay Verification Results (trimto replay / bench)"}**`);
      lines.push("");
      for (const r of bound.replays) {
        const fit = r.baselineFitErrorPct !== null ? `${r.baselineFitErrorPct >= 0 ? "+" : ""}${r.baselineFitErrorPct.toFixed(2)}%` : "n/a";
        lines.push(`- **[${zh ? "多日账单回放" : "Multi-Day Cost Replay"}] ${r.title ?? r.feature}** (${r.daysCovered}d, ${r.eventsReplayed.toLocaleString("en-US")} events, fit ${fit}, $0 LLM cost):`);
        for (const rc of rankReplayCandidates(r)) {
          const v = rc.verdict;
          const sign = v.dailyDeltaMicroUsd >= 0 ? "+" : "-";
          lines.push(`  - **[${replayVerdictLabel(v.verdict, lang)}] ${rc.summary.description ?? rc.summary.name}**: ${formatUsd(rc.summary.dailyCostMicroUsd)}/d (${sign}${formatUsd(Math.abs(v.dailyDeltaMicroUsd))}/d, ${v.dailyDeltaPct >= 0 ? "+" : ""}${v.dailyDeltaPct.toFixed(1)}%) — ${v.reasons.map((x) => localizeReplayReason(x, lang)).join(zh ? "；" : "; ")}`);
        }
      }
      for (const v of bound.benches) {
        lines.push(`- **${v.title ?? v.feature}** (Run \`${v.runId}\`, ${v.baseline.total} ${zh ? "条用例" : "cases"}, ${formatUsd(v.totalSpendMicroUsd)} ${zh ? "实测开销" : "bench spend"}):`);
        for (const rc of rankCandidates(v)) {
          lines.push(`  - **[${verdictLabel(rc.verdict.verdict, lang)}] ${variantDisplayName(rc.summary)}** (\`${rc.summary.name}\` · \`${rc.summary.modelLabel}\`): ${buildDecisionSummaryLine(rc, v.baseline, lang)}`);
        }
      }
      lines.push("");
    }
  }

  // Section 4
  lines.push(zh ? "## 4. 辅助明细" : "## 4. Reference");
  lines.push("");
  let mdS4 = 0;

  if (report.outlierRuns.length > 0) {
    lines.push(zh ? `### 4.${++mdS4} 高耗异常运行 Top 10` : `### 4.${++mdS4} Top Outlier Runs`);
    lines.push("");
    lines.push(
      zh
        ? "| # | 运行 ID | 业务模块 | 模型 | 步数 | 峰值输入 | 总 Tokens | 费用 | 标记 |"
        : "| # | Run ID | Feature | Model | Steps | Peak Input | Tokens | Cost | Flags |",
    );
    lines.push("|---:|---|---|---|---:|---:|---:|---:|---|");
    report.outlierRuns.slice(0, 10).forEach((r, idx) => {
      lines.push(
        `| ${idx + 1} | \`${escapeMd(r.traceId.slice(0, 14))}\` | \`${escapeMd(r.feature)}\` | \`${escapeMd(r.modelId)}\` | ${r.steps} | ${fmtTok(r.peakInputTokens)} | ${fmtTok(r.totalTokens)} | **${fmtSpendVal(r.costMicroUsd)}** | ${r.flags.join(", ") || "—"} |`,
      );
    });
    lines.push("");
  }

  if (report.scan.callsites.length > 0) {
    lines.push(zh ? `### 4.${++mdS4} 代码库 LLM 调用点地图` : `### 4.${++mdS4} Codebase LLM Callsite Map`);
    lines.push("");
    lines.push(
      zh
        ? "| 代码位置 | SDK / 操作 | 模型 | functionId / 模块 | 工具数 | 遥测 |"
        : "| Callsite | SDK / Op | Model | functionId / Surface | Tools | Telemetry |",
    );
    lines.push("|---|---|---|---|---:|---|");
    for (const cs of report.scan.callsites.slice(0, 40)) {
      const toolsStr =
        cs.boundToolCount > 0
          ? `${cs.boundToolCount}${cs.usesDeferredTools || cs.usesCodeMode ? " (deferred)" : ""}`
          : "0";
      lines.push(
        `| \`${cs.file}:${cs.line}\` | \`${cs.sdk}\` · ${cs.operation} | \`${cs.modelId ?? "dynamic"}\` | \`${cs.functionId ?? cs.surface ?? "—"}\` | ${toolsStr} | ${cs.hasTelemetry ? "yes" : "missing"} |`,
      );
    }
    lines.push("");
  }

  if (report.scan.logSources.length > 0) {
    lines.push(zh ? `### 4.${++mdS4} 发现的工程日志/埋点源` : `### 4.${++mdS4} Discovered Log & Telemetry Sources`);
    lines.push("");
    for (const ls of report.scan.logSources) {
      lines.push(`- **${ls.name}** (\`${ls.file}${ls.line ? `:${ls.line}` : ""}\`) — ${ls.notes}`);
      if (ls.queryEntrypoints && ls.queryEntrypoints.length > 0) {
        const qeList = ls.queryEntrypoints
          .slice(0, 3)
          .map((q) => `${q.label} (\`${q.file}${q.line ? `:${q.line}` : ""}\`)`)
          .join("; ");
        lines.push(`  - ${zh ? "查询入口" : "Query entrypoints"}: ${qeList}`);
      }
      lines.push(`  - ${zh ? "只读导出方式" : "Read-only export"}: \`${ls.exportRecipe}\``);
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

// ═════════════════════════════════════════════════════════════════════════════
// 2. Swiss Editorial Vector HTML/PDF Renderer (EN & ZH)
// ═════════════════════════════════════════════════════════════════════════════

function renderCostBarSvg(model: CostBarModel): string {
  const { buckets, title } = model;
  if (buckets.length === 0) return "";
  const W = 760;
  const H = 20;
  let x = 0;
  const rects = buckets
    .map((b) => {
      const w = Math.max(2, (b.pct / 100) * W);
      const r = `<rect x="${x.toFixed(1)}" y="0" width="${Math.min(w, W - x).toFixed(1)}" height="${H}" fill="${b.color}" />`;
      x += w;
      return r;
    })
    .join("");

  const legend = buckets
    .map(
      (b) =>
        `<span class="legend-item"><i class="swatch" style="background:${b.color}"></i><span>${escapeHtml(b.label)}</span> <strong>${escapeHtml(formatUsd(b.microUsd))}</strong> <span class="muted">(${b.pct.toFixed(1)}%)</span></span>`,
    )
    .join("");

  return `
  <div class="chart-block">
    <div class="chart-title">${escapeHtml(title)}</div>
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="stacked-svg" role="img" aria-label="${escapeHtml(title)}">
      <rect x="0" y="0" width="${W}" height="${H}" fill="#e4e4e7" />
      ${rects}
    </svg>
    <div class="legend">${legend}</div>
  </div>`;
}

function niceAxisCeilingUsd(maxUsd: number): number {
  if (maxUsd <= 0) return 10;
  const exp = Math.floor(Math.log10(maxUsd));
  const base = 10 ** exp;
  const frac = maxUsd / base;
  const step = frac <= 1.2 ? 1.2 : frac <= 1.5 ? 1.5 : frac <= 2 ? 2 : frac <= 3 ? 3 : frac <= 4 ? 4 : frac <= 5 ? 5 : frac <= 6 ? 6 : frac <= 8 ? 8 : 10;
  return step * base;
}

function fmtAxisTickUsd(usd: number): string {
  if (usd <= 0) return "$0";
  if (usd >= 1000) {
    const k = usd / 1000;
    return `$${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  if (usd >= 10) return `$${Math.round(usd)}`;
  return `$${usd.toFixed(1)}`;
}

function renderImpactSvg(
  allMajor: GroupedRootCause[],
  byRef: Map<string, BoundVerificationSummary>,
  windowDays: number,
  lang: ReportLang,
): string {
  const zh = lang === "zh";
  const allPriced = allMajor
    .filter((g) => g.totalSpendMicroUsd !== null && g.totalSpendMicroUsd > 0)
    .map((g) => {
      const bound = byRef.get(g.refNum)!;
      const eff = resolveEffectiveRowEconomics(g, bound, lang, windowDays);
      return { g, eff };
    });

  // Only plot rows with provable / verified before-vs-after numbers; pending spend pools stay cleanly in the table below
  const allChartable = allPriced.filter(
    ({ eff }) =>
      (eff.basis === "exact_or_sim" || eff.basis === "verified_calibrated") &&
      eff.afterRangeMicroUsd !== null &&
      eff.savingsRangeMicroUsd !== null &&
      eff.savingsRangeMicroUsd[1] > 0,
  );
  const verified = allChartable.slice(0, 6);

  if (verified.length === 0) return "";

  const overflowCount = allChartable.length - verified.length;
  const pendingPoolCount = allPriced.filter(
    ({ eff }) => eff.basis === "pool_only" || eff.basis === "verified_sample",
  ).length;
  const blockedCount = allPriced.filter(({ eff }) => eff.basis === "verified_blocked").length;
  const tradeoffCount = allPriced.filter(({ eff }) => eff.basis === "verified_tradeoff").length;

  const footnoteParts: string[] = [];
  if (overflowCount > 0) {
    footnoteParts.push(
      zh
        ? `另有 ${overflowCount} 项已实证/可证项见下表`
        : `+ ${overflowCount} more provable/verified item${overflowCount === 1 ? "" : "s"} in table below`,
    );
  }
  if (pendingPoolCount > 0) {
    footnoteParts.push(
      zh
        ? `${pendingPoolCount} 项未实测支出池见下表（经 replay / bench 验真后计入）`
        : `${pendingPoolCount} unverified spend pool${pendingPoolCount === 1 ? "" : "s"} in table below (excluded until replay/bench verified)`,
    );
  }
  if (blockedCount > 0) {
    footnoteParts.push(
      zh
        ? `${blockedCount} 项候选因验真未通过已拦截`
        : `${blockedCount} candidate${blockedCount === 1 ? "" : "s"} blocked by verification`,
    );
  }
  if (tradeoffCount > 0) {
    footnoteParts.push(
      zh
        ? `${tradeoffCount} 项候选验真未闭环或待权衡`
        : `${tradeoffCount} candidate${tradeoffCount === 1 ? "" : "s"} incomplete / tradeoff`,
    );
  }

  const hasRange = verified.some(
    ({ eff }) =>
      eff.afterRangeMicroUsd !== null && eff.afterRangeMicroUsd[1] > eff.afterRangeMicroUsd[0],
  );
  const allMeasuredVerified = verified.every(({ eff }) => eff.basis === "verified_calibrated");

  const maxSpendMicro = Math.max(...verified.map(({ g }) => g.totalSpendMicroUsd ?? 0), 1);
  const axisMaxUsd = niceAxisCeilingUsd(maxSpendMicro / 1e6);
  const axisMaxMicro = axisMaxUsd * 1e6;

  const labelW = 266;
  const barW = 250;
  const numW = 148;
  const deltaW = 196;
  const W = labelW + barW + numW + deltaW;
  const rowH = 44;
  const topPad = 32;
  const footH = footnoteParts.length > 0 ? 22 : 6;
  const H = topPad + verified.length * rowH + 16 + footH;

  const tierPalette: Record<GroupedRootCause["uxLevel"], { bg: string; fg: string; bd: string }> = {
    L0: { bg: "#ecfdf5", fg: "#047857", bd: "#a7f3d0" },
    L1: { bg: "#eff6ff", fg: "#1d4ed8", bd: "#bfdbfe" },
    L2: { bg: "#fff7ed", fg: "#c2410c", bd: "#fed7aa" },
  };

  const gridBottom = topPad + verified.length * rowH - 2;
  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((p) => {
      const x = (labelW + barW * p).toFixed(1);
      const tickLbl = fmtAxisTickUsd(axisMaxUsd * p);
      return `
        <line x1="${x}" y1="${topPad - 6}" x2="${x}" y2="${gridBottom}" stroke="#f1f5f9" stroke-width="1" />
        <text x="${x}" y="${gridBottom + 12}" text-anchor="middle" font-size="9" fill="#94a3b8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${escapeHtml(tickLbl)}</text>`;
    })
    .join("");

  const rows = verified
    .map(({ g, eff }, idx) => {
      const y = topPad + idx * rowH;
      const spend = g.totalSpendMicroUsd ?? 0;
      const afterTuple = eff.afterRangeMicroUsd!;
      const savTuple = eff.savingsRangeMicroUsd!;
      const afterLo = afterTuple[0];
      const afterHi = afterTuple[1];

      const beforeW = Math.max(4, Math.min(barW, (spend / axisMaxMicro) * barW));
      const afterLoW = Math.max(3, Math.min(barW, (afterLo / axisMaxMicro) * barW));
      const afterHiW = Math.max(afterLoW, Math.min(barW, (afterHi / axisMaxMicro) * barW));
      const rangeW = Math.max(0, afterHiW - afterLoW);

      const maxLen = zh ? 15 : 28;
      const short = g.title.length > maxLen ? `${g.title.slice(0, maxLen - 1)}…` : g.title;
      const tp = tierPalette[g.uxLevel];
      const clipId = `impact-after-clip-${idx}`;

      const pctLo = spend > 0 ? Math.round((savTuple[0] / spend) * 100) : 0;
      const pctHi = spend > 0 ? Math.round((savTuple[1] / spend) * 100) : 0;
      const pctStr = pctLo === pctHi ? `−${pctHi}%` : `−${pctLo}%–${pctHi}%`;
      const basisTag = (() => {
        switch (eff.verificationSource) {
          case "dual_gate":
            return zh ? "回放+质量实测" : "Replay + Bench";
          case "replay":
            return zh ? "多日回放验证" : "Replay verified";
          case "bench":
            return zh ? "质量实测校准" : "Bench verified";
          case "exact":
            return zh ? "算术可证" : "Exact math";
          case "sim":
          default:
            return zh ? "时序模拟" : "Timeline sim";
        }
      })();
      const savePrefix = zh ? "省 " : "Save ";
      const afterText = fmtRangeTuple(afterTuple);
      const saveText = `${savePrefix}${fmtRangeTuple(savTuple)}`;
      const numRightX = labelW + barW + numW - 10;

      return `
      <g transform="translate(0,${y})">
        ${idx > 0 ? `<line x1="0" y1="-4" x2="${W}" y2="-4" stroke="#f8fafc" stroke-width="1" />` : ""}
        <!-- Left label (centered vertically against paired bars) -->
        <text x="0" y="21" font-size="10.5" font-weight="600" fill="#64748b" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${escapeHtml(g.refNum)}</text>
        <rect x="27" y="9.5" width="23" height="15" rx="3.5" fill="${tp.bg}" stroke="${tp.bd}" stroke-width="0.8" />
        <text x="38.5" y="20.3" text-anchor="middle" font-size="9" font-weight="700" fill="${tp.fg}">${escapeHtml(g.uxLevel)}</text>
        <text x="57" y="21" class="svg-label">${escapeHtml(short)}</text>

        <!-- Upper bar: Current spend (Before) -->
        <rect x="${labelW}" y="5" width="${barW}" height="9" rx="3.5" fill="#f8fafc" />
        <rect x="${labelW}" y="5" width="${beforeW.toFixed(1)}" height="9" rx="3.5" fill="#cbd5e1" />
        <text x="${numRightX}" y="13" text-anchor="end" class="svg-val" fill="#64748b">${escapeHtml(formatUsdCompact(spend))}</text>

        <!-- Lower bar: After fix (solid emerald to optimistic floor + mint range band to conservative ceiling) -->
        <rect x="${labelW}" y="19" width="${barW}" height="9" rx="3.5" fill="#f8fafc" />
        <defs><clipPath id="${clipId}"><rect x="${labelW}" y="19" width="${afterHiW.toFixed(1)}" height="9" rx="3.5" /></clipPath></defs>
        <g clip-path="url(#${clipId})">
          <rect x="${labelW}" y="19" width="${afterLoW.toFixed(1)}" height="9" fill="#10b981" />
          ${rangeW > 0 ? `<rect x="${(labelW + afterLoW).toFixed(1)}" y="19" width="${rangeW.toFixed(1)}" height="9" fill="#86efac" />` : ""}
        </g>
        ${rangeW > 0 ? `<line x1="${(labelW + afterHiW - 0.5).toFixed(1)}" y1="18" x2="${(labelW + afterHiW - 0.5).toFixed(1)}" y2="29" stroke="#059669" stroke-width="1.2" />` : ""}
        <text x="${numRightX}" y="27.5" text-anchor="end" class="svg-val" fill="#0f172a" font-weight="700">${escapeHtml(afterText)}</text>

        <!-- Right column: Verified savings & pct -->
        <text x="${W - 2}" y="14" text-anchor="end" font-size="11" font-weight="700" fill="#059669" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${escapeHtml(saveText)}</text>
        <text x="${W - 2}" y="27.5" text-anchor="end" font-size="9.5" fill="#64748b">${escapeHtml(pctStr)} · ${escapeHtml(basisTag)}</text>
      </g>`;
    })
    .join("");

  const footnote =
    footnoteParts.length > 0
      ? `<text x="0" y="${H - 4}" font-size="9.5" fill="#64748b">${escapeHtml(
          footnoteParts.join(zh ? "；" : " · "),
        )}</text>`
      : "";

  const chartTitle = allMeasuredVerified
    ? zh
      ? `已实测优化项：${windowDays}天优化前 vs 优化后花费对比`
      : `Verified Cost Reductions — Current ${windowDays}d Spend vs. After Fix`
    : zh
      ? `可证及实测优化项：${windowDays}天优化前 vs 优化后花费对比`
      : `Provable & Verified Cost Reductions — Current ${windowDays}d Spend vs. After Fix`;

  return `
  <div class="chart-block">
    <div class="chart-title">${chartTitle}</div>
    <svg viewBox="0 0 ${W} ${H}" class="impact-svg" role="img" aria-label="Before and after spend comparison">
      <g transform="translate(${labelW}, 11)">
        <rect x="0" y="-7.5" width="9" height="9" rx="2" fill="#cbd5e1" />
        <text x="13" y="0.5" class="svg-sub">${zh ? "当前花费 (优化前)" : "Current spend"}</text>
        <rect x="${zh ? 128 : 108}" y="-7.5" width="9" height="9" rx="2" fill="#10b981" />
        <text x="${zh ? 141 : 121}" y="0.5" class="svg-sub">${zh ? "优化后花费" : "After fix"}</text>
        ${
          hasRange
            ? `<rect x="${zh ? 224 : 196}" y="-7.5" width="9" height="9" rx="2" fill="#86efac" stroke="#059669" stroke-width="0.6" />
               <text x="${zh ? 237 : 209}" y="0.5" class="svg-sub">${zh ? "优化后弹性区间" : "Post-fix range"}</text>`
            : ""
        }
      </g>
      ${gridLines}
      ${rows}
      ${footnote}
    </svg>
  </div>`;
}

function severityPill(sev: Finding["severity"]): string {
  const cls = sev === "high" ? "b-high" : sev === "medium" ? "b-med" : "b-low";
  const label = sev === "high" ? "HIGH" : sev === "medium" ? "MEDIUM" : "LOW";
  return `<span class="badge ${cls}">${label}</span>`;
}

function uxLevelPillHtml(ux: GroupedRootCause["uxLevel"], lang: ReportLang): string {
  const cls = ux === "L0" ? "b-go" : ux === "L1" ? "b-verify" : "b-med";
  return `<span class="badge ${cls}">${uxLevelBadgeText(ux, lang)}</span>`;
}

function verdictPill(v: BenchVariantVerdict["verdict"], lang: ReportLang): string {
  const cls =
    v === "IMPROVED"
      ? "b-go"
      : v === "REGRESSED"
        ? "b-high"
        : v === "NEUTRAL_OR_TRADEOFF"
          ? "b-med"
          : "b-low";
  return `<span class="badge ${cls}">${verdictLabel(v, lang)}</span>`;
}

function replayVerdictPill(v: ReplayVariantVerdict["verdict"], lang: ReportLang): string {
  const cls =
    v === "COST_VERIFIED"
      ? "b-go"
      : v === "COST_REGRESSION"
        ? "b-high"
        : v === "ZERO_IMPACT"
          ? "b-low"
          : "b-med";
  return `<span class="badge ${cls}">${replayVerdictLabel(v, lang)}</span>`;
}

function renderEmbeddedReplayBlockHtml(r: ReplayResult, lang: ReportLang): string {
  const zh = lang === "zh";
  const ranked = rankReplayCandidates(r);
  const days = Math.max(1 / 24, r.daysCovered);
  const fitStr =
    r.baselineFitErrorPct !== null
      ? `${r.baselineFitErrorPct >= 0 ? "+" : ""}${r.baselineFitErrorPct.toFixed(2)}%`
      : "—";
  const baseCw = Math.round(r.baseline.bucketsMicroUsd.cacheWrite / days);
  const baseOv = Math.round(r.baseline.bucketsMicroUsd.overhead / days);

  const rowsHtml = [
    `<tr>
      <td class="nw"><span class="badge b-low">${zh ? "现网基线" : "BASELINE"}</span></td>
      <td><div><strong>${escapeHtml(r.baseline.description ?? r.baseline.name)}</strong></div><div class="muted-xs"><code>${formatBreakableCode(r.baseline.name)}</code></div></td>
      <td class="num"><strong>${escapeHtml(formatUsd(r.baseline.dailyCostMicroUsd))}</strong></td>
      <td class="num muted">—</td>
      <td class="num">${escapeHtml(formatUsd(baseCw))}</td>
      <td class="num">${escapeHtml(formatUsd(baseOv))}</td>
      <td class="num">${r.baseline.warmPrefixEvictions}</td>
    </tr>`,
    ...ranked.map(({ summary: c, verdict: v }) => {
      const cw = Math.round(c.bucketsMicroUsd.cacheWrite / days);
      const ov = Math.round(c.bucketsMicroUsd.overhead / days);
      const sign = v.dailyDeltaMicroUsd >= 0 ? "+" : "-";
      const cls = v.verdict === "COST_VERIFIED" ? "sav" : v.verdict === "COST_REGRESSION" ? "bad" : "muted";
      const reasonHtml =
        v.verdict !== "COST_VERIFIED" && v.reasons.length > 0
          ? `<div class="muted-xs ${cls}" style="margin-top:2px;">${escapeHtml(v.reasons.map((x) => localizeReplayReason(x, lang)).join(zh ? "；" : "; "))}</div>`
          : "";
      return `<tr class="${v.verdict === "COST_REGRESSION" ? "row-muted" : ""}">
        <td class="nw">${replayVerdictPill(v.verdict, lang)}</td>
        <td><div><strong>${escapeHtml(c.description ?? c.name)}</strong></div><div class="muted-xs"><code>${formatBreakableCode(c.name)}</code></div>${reasonHtml}</td>
        <td class="num"><strong>${escapeHtml(formatUsd(c.dailyCostMicroUsd))}</strong></td>
        <td class="num"><strong class="${cls}">${sign}${escapeHtml(formatUsd(Math.abs(v.dailyDeltaMicroUsd)))}</strong><div class="muted-xs ${cls}">${v.dailyDeltaPct >= 0 ? "+" : ""}${v.dailyDeltaPct.toFixed(1)}%</div></td>
        <td class="num">${escapeHtml(formatUsd(cw))}</td>
        <td class="num">${escapeHtml(formatUsd(ov))}</td>
        <td class="num">${c.warmPrefixEvictions}</td>
      </tr>`;
    }),
  ].join("");

  return `
  <div class="bench-subblock">
    <div class="bench-subhead">
      <strong>${escapeHtml(r.title ?? `${r.feature} (${zh ? "多日账单回放" : "Multi-Day Cost Replay"})`)}</strong>
      <span class="muted-xs">
        <code>${escapeHtml(r.feature)}</code> · ${r.daysCovered}d · ${r.eventsReplayed.toLocaleString("en-US")} ${zh ? "次调用" : "events"} / ${r.sessionsReplayed.toLocaleString("en-US")} ${zh ? "个会话" : "sessions"} · ${zh ? "基线拟合" : "Baseline fit"} ${escapeHtml(fitStr)} · $0 LLM ${zh ? "费用" : "cost"}
      </span>
    </div>
    <table class="ev-table">
      <thead>
        <tr>
          <th>${zh ? "判定" : "Decision"}</th>
          <th>${zh ? "策略说明" : "Policy"}</th>
          <th class="num">${zh ? "日均花费" : "Replay $/d"}</th>
          <th class="num">${zh ? "较基线变化" : "Delta/d"}</th>
          <th class="num">${zh ? "缓存写入/天" : "Cache Wr/d"}</th>
          <th class="num">${zh ? "辅助开销/天" : "Overhead/d"}</th>
          <th class="num">${zh ? "热窗失效" : "Warm Evict"}</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>`;
}

function renderEmbeddedBenchBlockHtml(v: BenchResult, lang: ReportLang): string {
  const zh = lang === "zh";
  const ranked = rankCandidates(v);
  const orderedSummaries = [v.baseline, ...ranked.map((r) => r.summary)];

  const compareRowsHtml = orderedSummaries
    .map((s, idx) => {
      const isBase = idx === 0;
      const vd = isBase ? null : v.verdicts.find((x) => x.variantName === s.name);
      const monthlyHtml = (() => {
        if (isBase) {
          const baseCal = v.verdicts[0]?.calibratedMonthly;
          if (baseCal) {
            return `<div>${escapeHtml(formatUsdCompact(baseCal.affectedMonthlyBaselineMicroUsd))}</div><div class="muted-xs">${zh ? "受影响切片" : "affected slice"}</div>`;
          }
          const m = v.verdicts[0]?.projectedMonthlyBaselineMicroUsd;
          return m ? `<div>${escapeHtml(fmtSpendVal(m))}</div><div class="muted-xs">${zh ? "未锚定" : "unanchored"}</div>` : "—";
        }
        if (vd?.calibratedMonthly) {
          const cal = vd.calibratedMonthly;
          const afterStr = formatSavingsRangeCompact(cal.afterMonthlyRangeMicroUsd);
          const [sLo, sHi] = cal.savingsRangeMicroUsd;
          const sub =
            sHi < 0
              ? `<div class="muted-xs bad">+${escapeHtml(formatUsdCompact(Math.abs(sHi)))}/${zh ? "月" : "mo"}</div>`
              : vd.verdict === "IMPROVED"
                ? `<div class="muted-xs sav">${zh ? "省" : "save"} ${escapeHtml(formatSavingsRangeCompact([sLo, sHi]))}</div>`
                : `<div class="muted-xs">${zh ? "已拦截" : "blocked"}</div>`;
          return `<div>${escapeHtml(afterStr)}</div>${sub}`;
        }
        const m = vd?.projectedMonthlyCandidateMicroUsd;
        return m ? escapeHtml(fmtSpendVal(m)) : "—";
      })();
      const deltaStr =
        vd?.costPerPassedDeltaPct !== null && vd?.costPerPassedDeltaPct !== undefined
          ? ` <span class="${vd.verdict === "REGRESSED" && vd.costPerPassedDeltaPct < 0 ? "muted" : vd.costPerPassedDeltaPct < 0 ? "sav" : "bad"}">(${vd.costPerPassedDeltaPct >= 0 ? "+" : ""}${vd.costPerPassedDeltaPct.toFixed(1)}%)</span>`
          : "";
      const nonPassReasonHtml =
        vd && vd.verdict !== "IMPROVED" && vd.reasons.length > 0
          ? `<div class="muted-xs ${vd.verdict === "REGRESSED" ? "bad" : "vrow-warn"}" style="margin-top:2px;">${escapeHtml(vd.reasons.map((r) => localizeReason(r, lang)).join(zh ? "；" : "; "))}</div>`
          : "";
      return `
      <tr class="${vd?.verdict === "REGRESSED" ? "row-muted" : ""}">
        <td class="nw">${isBase ? `<span class="badge b-low">${zh ? "现网基线" : "BASELINE"}</span>` : verdictPill(vd?.verdict ?? "INCOMPLETE", lang)}</td>
        <td>
          <div><strong>${escapeHtml(variantDisplayName(s))}</strong></div>
          <div class="muted-xs"><code>${formatBreakableCode(s.name)}</code> · <code>${formatBreakableCode(s.modelLabel)}</code></div>
          ${nonPassReasonHtml}
        </td>
        <td class="num">
          <div>${s.passed}/${s.total}</div>
          <div class="muted-xs">${zh ? "核心" : "crit"} ${s.criticalPassed}/${s.criticalTotal}</div>
        </td>
        <td class="num">
          <div><strong>${escapeHtml(fmtSpendVal(s.costPerPassedMicroUsd))}</strong></div>
          ${deltaStr ? `<div class="muted-xs">${deltaStr}</div>` : ""}
        </td>
        <td class="num">${(s.p50Ms / 1000).toFixed(2)}s</td>
        <td class="num">${monthlyHtml}</td>
      </tr>`;
    })
    .join("");

  // Collect deduplicated calibration notes once for this bench block
  const calSourceVerdict =
    ranked.find((rc) => rc.verdict.verdict === "IMPROVED")?.verdict ?? ranked[0]?.verdict;
  const rawFlags = calSourceVerdict?.calibratedMonthly?.flags ?? calSourceVerdict?.calibrationFlags ?? [];
  const calFlags = rawFlags.filter((f) => !(f === "UNANCHORED" && calSourceVerdict?.verdict === "REGRESSED"));
  const calNoteHtml =
    calFlags.length > 0
      ? `<div class="muted-xs" style="margin:4px 0 8px;">${zh ? "校准说明：" : "Calibration: "}${escapeHtml(
          calFlags
            .map((f) => formatCalibrationFlag(f, calSourceVerdict?.calibratedMonthly?.sampleSkewRatio ?? null, lang))
            .join(" · "),
        )}</div>`
      : "";

  const baseByCase = new Map(v.baseline.outcomes.map((o) => [o.caseId, o]));
  const caseIds = v.baseline.outcomes.map((o) => ({ id: o.caseId, critical: o.critical }));
  const matrixHeadHtml = orderedSummaries
    .map((s, idx) => {
      const vd = idx === 0 ? null : v.verdicts.find((x) => x.variantName === s.name);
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
      return `<th class="num matrix-th">${formatBreakableCode(s.name)} <span class="th-tag nw">(${tag})</span></th>`;
    })
    .join("");

  const matrixRowsHtml = caseIds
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
          return `<td class="num">${statusHtml}<div class="muted-xs">${escapeHtml(costStr)}</div></td>`;
        })
        .join("");
      return `<tr><td class="matrix-case"><code>${formatBreakableCode(id)}</code>${critical ? ' <span class="crit-tag">CRIT</span>' : ""}</td>${cells}</tr>`;
    })
    .join("");

  const heading = v.title ? `${v.title}` : `${v.feature}`;
  const calMeta = v.calibration
    ? zh
      ? ` · 锚定受影响切片 ${formatUsdCompact(v.calibration.affectedMonthlySpendMicroUsd)}/月（占模块 ${(v.calibration.eligibleShare * 100).toFixed(0)}%，线上缓存 ${(v.calibration.prodCacheHitRate * 100).toFixed(0)}%）`
      : ` · Anchored slice ${formatUsdCompact(v.calibration.affectedMonthlySpendMicroUsd)}/mo (${(v.calibration.eligibleShare * 100).toFixed(0)}% of feature, ${(v.calibration.prodCacheHitRate * 100).toFixed(0)}% prod cache)`
    : v.monthlyCalls
      ? ` · ${zh ? "未锚定按月" : "Unanchored"} ${v.monthlyCalls.toLocaleString("en-US")} ${zh ? "次" : "calls"}`
      : "";
  return `
  <div class="bench-subblock">
    <div class="bench-keep-together">
      <div class="bench-subhead">
        <strong>${escapeHtml(heading)}</strong>
        <span class="muted-xs">
          <code>${escapeHtml(v.feature)}</code> · ${v.baseline.total} ${zh ? "条用例" : "cases"} (${v.baseline.criticalTotal} ${zh ? "核心" : "crit"}) · ${zh ? "本次实测开销" : "Bench spend"} ${escapeHtml(formatUsd(v.totalSpendMicroUsd))}${escapeHtml(calMeta)}
        </span>
      </div>
      <table class="ev-table">
        <thead>
          <tr>
            <th>${zh ? "判定" : "Decision"}</th><th>${zh ? "方案说明" : "Variant"}</th>
            <th class="num">${zh ? "通过 / 核心" : "Pass / Crit"}</th>
            <th class="num">${zh ? "样本单次成本" : "Sample / Pass"}</th><th class="num">p50</th>
            <th class="num">${v.calibration ? (zh ? "生产月费校准" : "Calibrated / Mo") : zh ? "月费折算" : "Est. Monthly"}</th>
          </tr>
        </thead>
        <tbody>${compareRowsHtml}</tbody>
      </table>
      ${calNoteHtml}
    </div>
    ${
      matrixRowsHtml
        ? `<table class="ev-table case-matrix-table">
      <thead><tr><th>${zh ? "逐用例验收矩阵" : "Per-Case Verification Matrix"}</th>${matrixHeadHtml}</tr></thead>
      <tbody>${matrixRowsHtml}</tbody>
    </table>`
        : ""
    }
  </div>`;
}

export function renderAuditHtml(report: AuditReport, opts: RenderAuditOptions = {}): string {
  const lang: ReportLang = opts.lang ?? "en";
  const zh = lang === "zh";
  const wDays = report.windowDays;
  const proj = displayProject(report.projectPath);
  const totalCost = report.overall.costMicroUsd.kind === "known" ? report.overall.costMicroUsd.value : 0;
  const hasUnpriced = report.overall.unpricedModels.length > 0;
  const dailyAvg = totalCost > 0 && wDays > 0 ? formatUsd(Math.round(totalCost / wDays)) : "—";
  const costBarModel = buildCostBarModel(report.overall, report.byModel, report.byFeature, lang);
  const { allMajor, minorDirect } = groupFindingsByRootCause(report.findings, totalCost, lang);
  const verifications = report.verifications ?? [];
  const replays = report.replays ?? [];
  const byRef = bindVerifications(allMajor, verifications, replays);
  const hasAnyVerified = Array.from(byRef.values()).some((b) => b.benches.length > 0 || b.replays.length > 0);

  const isFull = report.mode === "full";
  const hasAnyPricedMajor =
    isFull && allMajor.some((g) => g.totalSpendMicroUsd !== null && g.totalSpendMicroUsd > 0);
  const rawPrimaryGroups = hasAnyPricedMajor
    ? allMajor.filter((g) => {
        const b = byRef.get(g.refNum);
        const hasMoney = g.totalSpendMicroUsd !== null && g.totalSpendMicroUsd > 0;
        const hasVer = (b?.benches.length ?? 0) > 0 || (b?.replays.length ?? 0) > 0;
        return hasMoney || hasVer;
      })
    : allMajor;
  const unattributedStaticGroups = hasAnyPricedMajor
    ? allMajor.filter((g) => !rawPrimaryGroups.includes(g))
    : [];

  // Re-index primary groups cleanly (3.1, 3.2, ...) and mirror their bound verification lookup
  const primaryGroups: GroupedRootCause[] = rawPrimaryGroups.map((g, idx) => ({
    ...g,
    refNum: `3.${idx + 1}`,
  }));
  const primaryByRef = new Map<string, BoundVerificationSummary>();
  rawPrimaryGroups.forEach((orig, idx) => {
    primaryByRef.set(`3.${idx + 1}`, byRef.get(orig.refNum)!);
  });

  // Compute progress KPIs against primary findings (so unattributed static advisories don't dilute verification progress)
  const needReplayGroups = primaryGroups.filter((g) => g.verificationGate === "replay_required");
  const noReplayCount = primaryGroups.filter((g) => g.verificationGate === "infra").length;
  const verifiedBoundGroups = primaryGroups.filter(
    (g) => (primaryByRef.get(g.refNum)?.benches.length ?? 0) > 0 || (primaryByRef.get(g.refNum)?.replays.length ?? 0) > 0,
  );
  const feasibleGroupCount = verifiedBoundGroups.filter(
    (g) => primaryByRef.get(g.refNum)?.status === "verified_ship",
  ).length;
  const blockedGroupCount = verifiedBoundGroups.filter(
    (g) => primaryByRef.get(g.refNum)?.status === "verified_blocked",
  ).length;
  const tradeoffGroupCount = verifiedBoundGroups.filter(
    (g) => primaryByRef.get(g.refNum)?.status === "verified_tradeoff",
  ).length;

  // Build concise, jargon-free Page 1 Executive Takeaway (only in full trace mode)
  const executiveTakeawayHtml = (() => {
    if (!isFull || primaryGroups.length === 0) return "";
    let readyCount = 0;
    let readySavLo = 0;
    let readySavHi = 0;
    let pendingCount = 0;
    for (const g of primaryGroups) {
      const bound = primaryByRef.get(g.refNum)!;
      const eff = resolveEffectiveRowEconomics(g, bound, lang, wDays);
      if (
        (eff.basis === "verified_calibrated" || eff.basis === "exact_or_sim") &&
        eff.savingsRangeMicroUsd &&
        eff.savingsRangeMicroUsd[1] > 0
      ) {
        readyCount += 1;
        readySavLo += eff.savingsRangeMicroUsd[0];
        readySavHi += eff.savingsRangeMicroUsd[1];
      } else if (eff.basis === "pool_only" || eff.basis === "verified_sample") {
        pendingCount += 1;
      }
    }
    const accent =
      readyCount > 0 ? "#15803d" : hasAnyVerified && feasibleGroupCount === 0 ? "#b45309" : "#2563eb";
    let bodyText = "";
    if (readyCount > 0) {
      const savTxt = fmtRangeTuple([readySavLo, readySavHi]);
      const parts: string[] = [];
      parts.push(
        zh
          ? `<strong>${readyCount} 项</strong>可证或已实测可行的优化（${wDays}天合计可省 <strong>${escapeHtml(savTxt)}</strong>，各方案可能存在重叠）`
          : `<strong>${readyCount}</strong> provable or verified optimization${readyCount === 1 ? "" : "s"} ready (up to <strong>${escapeHtml(savTxt)}</strong> / ${wDays}d before overlap)`,
      );
      if (blockedGroupCount > 0) {
        parts.push(
          zh
            ? `<strong>${blockedGroupCount} 项</strong>候选未通过回放或质量检查已拦截`
            : `<strong>${blockedGroupCount}</strong> candidate${blockedGroupCount === 1 ? "" : "s"} blocked by replay/quality checks`,
        );
      }
      if (tradeoffGroupCount > 0) {
        parts.push(
          zh
            ? `<strong>${tradeoffGroupCount} 项</strong>待权衡或验真未闭环`
            : `<strong>${tradeoffGroupCount}</strong> incomplete/tradeoff`,
        );
      }
      if (pendingCount > 0) {
        parts.push(
          zh
            ? `<strong>${pendingCount} 项</strong>支出池待实测`
            : `<strong>${pendingCount}</strong> spend pool${pendingCount === 1 ? "" : "s"} pending verification`,
        );
      }
      bodyText = parts.join(zh ? "；" : "; ") + (zh ? "。" : ".");
    } else if (hasAnyVerified) {
      const statusBits: string[] = [];
      if (blockedGroupCount > 0) {
        statusBits.push(
          zh
            ? `${blockedGroupCount} 项被回放或质量检查拦截`
            : `${blockedGroupCount} blocked by replay/quality checks`,
        );
      }
      if (tradeoffGroupCount > 0) {
        statusBits.push(
          zh
            ? `${tradeoffGroupCount} 项待权衡或验真未闭环`
            : `${tradeoffGroupCount} incomplete/tradeoff`,
        );
      }
      bodyText = zh
        ? `当前暂无通过全部验证的可上线改动（${statusBits.join("，")}）。暂不建议直接上线，请结合下方拦截原因与待测支出池进一步定位。`
        : `No verified change is ready to ship yet (${statusBits.join(", ")}). Hold rollout and review the blocked root causes and remaining spend pools below.`;
    } else {
      bodyText = zh
        ? `在 ${wDays} 天日志中定位到 <strong>${pendingCount} 项</strong>可优化支出池；建议先用 <code>trimto replay</code>（$0）和 <code>trimto bench</code> 验真后再推进上线。`
        : `Identified <strong>${pendingCount}</strong> addressable spend pool${pendingCount === 1 ? "" : "s"} across ${wDays}d of traces; verify net savings with <code>trimto replay</code> ($0) and <code>trimto bench</code> before shipping.`;
    }
    return `<div class="static-note" style="border-left-color:${accent};margin:0 0 14px;"><strong>${
      zh ? "诊断结论：" : "Summary:"
    }</strong> ${bodyText}</div>`;
  })();

  // 1.1 By Feature rows — roll up tiny (<0.2% & <$1) long-tail rows when >8 features exist
  // so Section 1 stays cleanly on Page 1 without spilling 1 orphan row onto Page 2.
  const sortedFeatures = Object.entries(report.byFeature).sort((a, b) => {
    const ca = a[1].costMicroUsd.kind === "known" ? a[1].costMicroUsd.value : -1;
    const cb = b[1].costMicroUsd.kind === "known" ? b[1].costMicroUsd.value : -1;
    if (cb !== ca) return cb - ca;
    return b[1].calls - a[1].calls;
  });
  let visibleFeatures = sortedFeatures;
  let tailFeatures: Array<[string, BucketBreakdown]> = [];
  if (sortedFeatures.length > 8) {
    const significant = sortedFeatures.filter(([, b]) => {
      const c = b.costMicroUsd.kind === "known" ? b.costMicroUsd.value : 0;
      const share = totalCost > 0 ? (c / totalCost) * 100 : 0;
      return share >= 0.2 || c >= 1_000_000;
    });
    const keepCount = Math.max(4, Math.min(8, significant.length));
    if (sortedFeatures.length - keepCount >= 2) {
      visibleFeatures = sortedFeatures.slice(0, keepCount);
      tailFeatures = sortedFeatures.slice(keepCount);
    } else {
      visibleFeatures = sortedFeatures.slice(0, 10);
      tailFeatures = sortedFeatures.slice(10);
    }
  }
  const renderFeatureRow = (fKey: string, b: BucketBreakdown, isMuted = false) => {
    const c = b.costMicroUsd.kind === "known" ? b.costMicroUsd.value : 0;
    const share = totalCost > 0 ? (c / totalCost) * 100 : 0;
    const outStr =
      b.tokens.reasoning > 0
        ? `${fmtTok(b.tokens.output)} <span class="muted">(${fmtTok(b.tokens.reasoning)} rsn)</span>`
        : fmtTok(b.tokens.output);
    const labelHtml = isMuted
      ? `<span class="muted">${escapeHtml(fKey)}</span>`
      : `<code class="nw">${escapeHtml(fKey)}</code>`;
    return `
      <tr${isMuted ? ' class="row-muted"' : ""}>
        <td class="nw">${labelHtml}</td>
        <td class="num">${b.calls.toLocaleString("en-US")}</td>
        <td class="num">${b.traces.toLocaleString("en-US")}</td>
        <td class="num">${cacheHitPct(b.tokens)}</td>
        <td class="num">${fmtTok(b.tokens.uncachedInput)}</td>
        <td class="num">${fmtTok(b.tokens.cacheRead)}</td>
        <td class="num">${outStr}</td>
        <td class="num">${isMuted ? escapeHtml(fmtSpendVal(b.costMicroUsd, b.unpricedModels.length > 0)) : `<strong>${escapeHtml(fmtSpendVal(b.costMicroUsd, b.unpricedModels.length > 0))}</strong>`}</td>
        <td class="num"><div class="share-cell"><span class="mini-bar"><span style="width:${share.toFixed(1)}%"></span></span><span>${share.toFixed(1)}%</span></div></td>
      </tr>`;
  };
  const rollupBreakdown = (entries: Array<[string, BucketBreakdown]>): BucketBreakdown => {
    let calls = 0;
    let traces = 0;
    let errorCalls = 0;
    let knownCost = 0;
    let anyKnown = false;
    const unpricedSet = new Set<string>();
    const tokens = { uncachedInput: 0, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 0, reasoning: 0 };
    const buckets = {
      uncachedInput: 0,
      cacheRead: 0,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      output: 0,
      longContextSurcharge: 0,
      tierSurcharge: 0,
      serverTool: 0,
      unallocated: 0,
    };
    for (const [, b] of entries) {
      calls += b.calls;
      traces += b.traces;
      errorCalls += b.errorCalls;
      if (b.costMicroUsd.kind === "known") {
        knownCost += b.costMicroUsd.value;
        anyKnown = true;
      }
      for (const um of b.unpricedModels) unpricedSet.add(um);
      tokens.uncachedInput += b.tokens.uncachedInput;
      tokens.cacheRead += b.tokens.cacheRead;
      tokens.cacheWriteShort += b.tokens.cacheWriteShort;
      tokens.cacheWriteLong += b.tokens.cacheWriteLong;
      tokens.output += b.tokens.output;
      tokens.reasoning += b.tokens.reasoning;
      buckets.uncachedInput += b.costBucketsMicroUsd.uncachedInput;
      buckets.cacheRead += b.costBucketsMicroUsd.cacheRead;
      buckets.cacheWriteShort += b.costBucketsMicroUsd.cacheWriteShort;
      buckets.cacheWriteLong += b.costBucketsMicroUsd.cacheWriteLong;
      buckets.output += b.costBucketsMicroUsd.output;
      buckets.longContextSurcharge += b.costBucketsMicroUsd.longContextSurcharge;
      buckets.tierSurcharge += b.costBucketsMicroUsd.tierSurcharge;
      buckets.serverTool += b.costBucketsMicroUsd.serverTool;
      buckets.unallocated += b.costBucketsMicroUsd.unallocated ?? 0;
    }
    return {
      calls,
      traces,
      errorCalls,
      tokens,
      costMicroUsd: anyKnown ? { kind: "known", value: knownCost } : { kind: "unavailable", reason: "unpriced" },
      costBucketsMicroUsd: buckets,
      unpricedModels: Array.from(unpricedSet),
    };
  };
  const featureRowsHtml = [
    ...visibleFeatures.map(([fKey, b]) => renderFeatureRow(fKey, b, false)),
    ...(tailFeatures.length > 0
      ? [
          renderFeatureRow(
            zh ? `其他（${tailFeatures.length} 个低占比模块）` : `Other (${tailFeatures.length} low-spend features)`,
            rollupBreakdown(tailFeatures),
            true,
          ),
        ]
      : []),
  ].join("");

  // 1.2 By Model rows (roll up tiny long-tail models when >7 exist)
  const sortedModels = Object.entries(report.byModel).sort((a, b) => {
    const ca = a[1].costMicroUsd.kind === "known" ? a[1].costMicroUsd.value : -1;
    const cb = b[1].costMicroUsd.kind === "known" ? b[1].costMicroUsd.value : -1;
    if (cb !== ca) return cb - ca;
    return b[1].calls - a[1].calls;
  });
  let visibleModels = sortedModels;
  let tailModels: Array<[string, BucketBreakdown]> = [];
  if (sortedModels.length > 7) {
    const keepCount = Math.min(7, sortedModels.length);
    if (sortedModels.length - keepCount >= 2) {
      visibleModels = sortedModels.slice(0, keepCount);
      tailModels = sortedModels.slice(keepCount);
    }
  }
  const renderModelRow = (mName: string, b: BucketBreakdown, isMuted = false) => {
    const unpriced = b.costMicroUsd.kind === "unavailable";
    const c = b.costMicroUsd.kind === "known" ? b.costMicroUsd.value : 0;
    const share = !unpriced && totalCost > 0 ? `${((c / totalCost) * 100).toFixed(1)}%` : "—";
    const cw = b.tokens.cacheWriteShort + b.tokens.cacheWriteLong;
    const nameHtml = isMuted
      ? `<span class="muted">${escapeHtml(mName)}</span>`
      : `<code class="nw">${escapeHtml(mName)}</code>${unpriced ? ' <span class="pill pill-med">UNPRICED</span>' : ""}`;
    return `
      <tr${isMuted ? ' class="row-muted"' : ""}>
        <td>${nameHtml}</td>
        <td class="num">${b.calls.toLocaleString("en-US")}</td>
        <td class="num">${fmtTok(totalTokensOf(b.tokens))}</td>
        <td class="num">${cacheHitPct(b.tokens)}</td>
        <td class="num">${fmtTok(b.tokens.uncachedInput)}</td>
        <td class="num">${fmtTok(b.tokens.cacheRead)}</td>
        <td class="num">${fmtTok(cw)}</td>
        <td class="num">${fmtTok(b.tokens.output)}</td>
        <td class="num">${unpriced ? '<span class="muted">unpriced</span>' : isMuted ? escapeHtml(fmtSpendVal(b.costMicroUsd)) : `<strong>${escapeHtml(fmtSpendVal(b.costMicroUsd))}</strong>`}</td>
        <td class="num">${share}</td>
      </tr>`;
  };
  const modelRowsHtml = [
    ...visibleModels.map(([mName, b]) => renderModelRow(mName, b, false)),
    ...(tailModels.length > 0
      ? [
          renderModelRow(
            zh ? `其他（${tailModels.length} 个低占比模型）` : `Other (${tailModels.length} low-spend models)`,
            rollupBreakdown(tailModels),
            true,
          ),
        ]
      : []),
  ].join("");

  // 2. ONE Unified Optimization & Verification Summary Table (single consistent window + verified vs estimated provenance)
  const unifiedRowsHtml = [
    ...primaryGroups.map((g) => {
      const bound = primaryByRef.get(g.refNum)!;
      const vLine = buildRowVerificationLine(bound, lang);
      const eff = resolveEffectiveRowEconomics(g, bound, lang, wDays);
      const spendStr = fmtSpendCompactNum(eff.spendMicroUsd);
      const afterStr = fmtRangeTuple(eff.afterRangeMicroUsd);
      const vSubHtml = vLine.text
        ? `<div class="vrow-note ${vLine.kind === "go" ? "vrow-go" : vLine.kind === "no" ? "vrow-no" : "vrow-warn"}">${escapeHtml(vLine.text)}</div>`
        : "";
      const spendCellHtml =
        spendStr !== "—"
          ? `<span class="nw" style="color:#52525b;">${escapeHtml(spendStr)}</span>`
          : '<span class="muted">—</span>';
      const afterCellHtml =
        afterStr !== "—"
          ? `<strong class="nw" style="color:#18181b;">${escapeHtml(afterStr)}</strong>`
          : '<span class="muted">—</span>';
      const savingsCellHtml = (() => {
        if (eff.basis === "verified_calibrated" && eff.savingsRangeMicroUsd) {
          return `<div class="sav nw"><strong>${escapeHtml(fmtRangeTuple(eff.savingsRangeMicroUsd))}</strong></div><div class="muted-xs nw" style="color:#15803d;">${escapeHtml(eff.basisLabel)}</div>`;
        }
        if (eff.basis === "verified_sample" && eff.pctOnlyLabel) {
          return `<div class="sav nw"><strong>${escapeHtml(eff.pctOnlyLabel)}</strong></div><div class="muted-xs nw">${escapeHtml(eff.basisLabel)}</div>`;
        }
        if (eff.basis === "verified_blocked") {
          return `<div class="bad nw"><strong>$0</strong></div><div class="muted-xs nw">${escapeHtml(eff.basisLabel)}</div>`;
        }
        if (eff.basis === "verified_tradeoff") {
          return `<div class="nw" style="color:#b45309;font-weight:700;">${zh ? "待确认" : "Pending"}</div><div class="muted-xs nw">${escapeHtml(eff.basisLabel)}</div>`;
        }
        if (eff.basis === "exact_or_sim" && eff.savingsRangeMicroUsd) {
          return `<div class="sav nw"><strong>${escapeHtml(fmtRangeTuple(eff.savingsRangeMicroUsd))}</strong></div><div class="muted-xs nw">${escapeHtml(eff.basisLabel)}</div>`;
        }
        if (eff.basis === "pool_only") {
          return `<div class="muted nw">${zh ? "待实测" : "Pending"}</div><div class="muted-xs nw">${escapeHtml(eff.basisLabel)}</div>`;
        }
        return '<span class="muted">—</span>';
      })();

      return `
      <tr>
        <td class="nw" style="width:4.5%;"><strong>${escapeHtml(g.refNum)}</strong></td>
        <td class="nw" style="width:12.5%;"><div>${uxLevelPillHtml(g.uxLevel, lang)}</div><div style="margin-top:3px;">${statusBadgeHtml(bound.status, lang)}</div></td>
        <td style="width:${isFull ? "35%" : "49%"};">
          <div><strong>${renderInlineHtml(g.title)}</strong></div>
          ${vSubHtml}
        </td>
        <td class="scope-col" style="width:${isFull ? "15.5%" : "17%"};">${renderScopeItemsHtml(g.features)}</td>
        ${
          isFull
            ? `<td class="num nw" style="width:9%;">${spendCellHtml}</td>
        <td class="num nw" style="width:11%;">${afterCellHtml}</td>
        <td class="num" style="width:12.5%;">${savingsCellHtml}</td>`
            : `<td class="nw" style="width:9%;">${severityPill(g.severity)}</td><td class="num" style="width:8%;">${groupHitCount(g, isFull)}</td>`
        }
      </tr>`;
    }),
    ...(minorDirect.length > 0 && isFull
      ? (() => {
          const mSpend = minorDirect.reduce((s, g) => s + (g.totalSpendMicroUsd ?? 0), 0);
          const mSav: [number, number] = [
            minorDirect.reduce((s, g) => s + (g.savingsRangeMicroUsd?.[0] ?? 0), 0),
            minorDirect.reduce((s, g) => s + (g.savingsRangeMicroUsd?.[1] ?? 0), 0),
          ];
          return [
            `<tr>
              <td class="nw muted">${zh ? "长尾" : "Minor"}</td>
              <td class="nw muted">—</td>
              <td class="muted">${zh ? `${minorDirect.length} 项低影响问题（合计占总花费 <1%）` : `${minorDirect.length} low-impact items (<1% of total spend)`}</td>
              <td class="muted">—</td>
              <td class="num nw muted">${escapeHtml(formatUsdCompact(mSpend))}</td>
              <td class="num nw muted">${escapeHtml(fmtRangeTuple(calcAfterFixTuple(mSpend, mSav)))}</td>
              <td class="num nw muted"><div>${escapeHtml(fmtRangeTuple(mSav))}</div><div class="muted-xs">${zh ? "理论估算" : "Estimated"}</div></td>
            </tr>`,
          ];
        })()
      : []),
  ].join("");

  const statusLegendHtml = `<p class="static-note">${
    zh
      ? `<strong>排序与口径说明：</strong>全表严格按 <strong>L0（零体验风险）→ L1（架构待验）→ L2（质量敏感）</strong>字典序排序，统一 <strong>${wDays} 天</strong>窗口。<strong>E</strong>（确定性反事实）/ <strong>S</strong>（时间线模拟）展示可证明的净省钱额；<strong>A</strong>（支出池待验）在未通过 <code>trimto replay</code> / <code>trimto bench</code> 前仅展示可优化支出池，绝不虚构折扣区间。`
      : `<strong>Ranking & accounting note:</strong> Strictly ordered lexicographically by <strong>L0 (Zero UX Risk) → L1 (Arch Verify) → L2 (Quality Risk)</strong> over a uniform <strong>${wDays}-day</strong> window. <strong>E</strong> (Exact Counterfactual) and <strong>S</strong> (Timeline Sim) show provable savings; <strong>A</strong> (Addressable Spend Pool) never fabricates synthetic % savings before Dual-Gate <code>trimto replay</code> / <code>trimto bench</code> verification.`
  }</p>`;

  // 3. Root-Cause & Verification Deep Dive (with (4) embedded bench right inside each 3.X!)
  const renderTraceExamples = (f: Finding, primaryLoc?: string): string => {
    const filtered = f.traceEvidenceRefs.filter((r) => {
      if (!primaryLoc) return true;
      const { ref } = splitEvidenceRef(r);
      return ref !== primaryLoc || f.traceEvidenceRefs.length === 1;
    });
    const shown = filtered.slice(0, 3);
    if (shown.length === 0) return "";
    const itemsHtml = shown
      .map((r) => {
        const { ref, detail } = splitEvidenceRef(r);
        if (primaryLoc && ref === primaryLoc) {
          return detail ? `<div class="ev-item"><span class="ev-meta">${escapeHtml(detail)}</span></div>` : "";
        }
        const refHtml = ref.includes("/") ? formatFileLocHtml(ref) : `<span class="mono-id">${formatBreakableCode(ref)}</span>`;
        return detail
          ? `<div class="ev-item">${refHtml} <span class="ev-meta">· ${escapeHtml(detail)}</span></div>`
          : `<div class="ev-item">${refHtml}</div>`;
      })
      .filter(Boolean)
      .join("");
    if (!itemsHtml) return "";
    const total = f.totalMatches ?? 0;
    const more =
      total > shown.length && shown.length > 1
        ? `<div class="ev-more">${zh ? `以上为 Top ${shown.length}（共 ${total} 处）` : `Top ${shown.length} of ${total}`}</div>`
        : f.traceEvidenceRefs.length > shown.length && shown.length > 1
          ? `<div class="ev-more">${zh ? `仅列 Top ${shown.length}` : `Showing top ${shown.length}`}</div>`
          : "";
    return `<div class="ev-list">${itemsHtml}${more}</div>`;
  };

  const unattributedStaticHtml =
    unattributedStaticGroups.length > 0
      ? `<div style="margin-top:16px;">
    <h3 style="margin-top:0;">${
      zh
        ? `未匹配到账单花费的代码静态提醒（${unattributedStaticGroups.length} 项）`
        : `Unattributed Code-Only Advisories (${unattributedStaticGroups.length} — No Matched Ledger Spend)`
    }</h3>
    <table>
      <thead>
        <tr>
          <th>${zh ? "安全等级" : "UX Tier"}</th>
          <th>${zh ? "代码检出项与建议" : "Static Finding & Action"}</th>
          <th>${zh ? "涉及模块" : "Scope"}</th>
          <th>${zh ? "主要代码位置" : "Sample Callsite"}</th>
          <th class="num">${zh ? "命中处" : "Hits"}</th>
        </tr>
      </thead>
      <tbody>
        ${unattributedStaticGroups
          .map((g) => {
            const firstRef = g.findings.find((f) => f.codeRefs[0])?.codeRefs[0];
            const locHtml = firstRef
              ? `<span class="mono-path">${formatFileLocHtml(`${firstRef.file}:${firstRef.line}`)}</span>`
              : '<span class="muted">—</span>';
            return `
        <tr>
          <td class="nw" style="width:12%;">${uxLevelPillHtml(g.uxLevel, lang)}</td>
          <td style="width:41%;">
            <div><strong>${renderInlineHtml(g.title)}</strong></div>
            <div class="muted-xs" style="margin-top:2px;">${renderInlineHtml(g.actionSummary)}</div>
          </td>
          <td class="scope-col" style="width:16%;">${renderScopeItemsHtml(g.features)}</td>
          <td style="width:24%;">${locHtml}</td>
          <td class="num nw" style="width:7%;">${groupHitCount(g, false)}</td>
        </tr>`;
          })
          .join("")}
      </tbody>
    </table>
  </div>`
      : "";

  const dossiersHtml = primaryGroups
    .map((g, gIdx) => {
      const bound = primaryByRef.get(g.refNum)!;
      const eff = resolveEffectiveRowEconomics(g, bound, lang, wDays);
      const isVerify = g.verificationGate === "replay_required";
      const spendStr = fmtSpendCompactNum(eff.spendMicroUsd);
      const afterStr = fmtRangeTuple(eff.afterRangeMicroUsd);
      const savStr = eff.savingsRangeMicroUsd
        ? fmtRangeTuple(eff.savingsRangeMicroUsd)
        : eff.pctOnlyLabel ?? "—";
      const hasMoney = spendStr !== "—" || savStr !== "—";
      const steps = g.steps.length > 0 ? g.steps : collectUniqueSteps(g.findings);
      const codeHint = g.findings.find((f) => f.remediation.codeHint)?.remediation.codeHint;

      const rowsHtml = g.findings
        .map((f) => {
          const primaryLoc = f.codeRefs[0] ? `${f.codeRefs[0].file}:${f.codeRefs[0].line}` : undefined;
          const isAggregated = f.traceEvidenceRefs.length > 1 && f.codeRefs.length > 1;
          const hint =
            g.track === "bench" && f.remediation.benchHint
              ? `<div class="ev-hint">${renderInlineHtml(f.remediation.benchHint)}</div>`
              : "";

          if (!isFull) {
            const firstEv = f.traceEvidenceRefs[0] ? splitEvidenceRef(f.traceEvidenceRefs[0]) : null;
            const locCellHtml = isAggregated
              ? `<span class="muted">${zh ? `聚合检出（共 ${f.totalMatches ?? f.codeRefs.length} 处）` : `Aggregated (${f.totalMatches ?? f.codeRefs.length} callsites)`}</span>`
              : primaryLoc
                ? `<span class="mono-path">${formatFileLocHtml(primaryLoc)}</span>`
                : '<span class="muted">—</span>';
            const detailHtml = isAggregated
              ? `<div>${renderInlineHtml(localizeFindingTitle(f, lang))}</div>${renderTraceExamples(f)}`
              : firstEv && primaryLoc && firstEv.ref === primaryLoc && firstEv.detail
                ? `<div>${escapeHtml(firstEv.detail)}</div>`
                : `<div>${renderInlineHtml(localizeFindingTitle(f, lang))}</div>`;
            return `
            <tr>
              <td class="nw" style="width:17%;"><strong>${escapeHtml(f.featureKey)}</strong></td>
              <td style="width:41%;">${locCellHtml}</td>
              <td style="width:42%;">${detailHtml}${hint}</td>
            </tr>`;
          }

          return `
          <tr>
            <td style="width:23%;"><strong>${escapeHtml(f.featureKey)}</strong>${primaryLoc && !isAggregated ? `<div class="mono-path sub-path">${formatFileLocHtml(primaryLoc)}</div>` : ""}</td>
            <td>
              <div>${renderInlineHtml(localizeFindingTitle(f, lang))}</div>
              ${renderTraceExamples(f, isAggregated ? undefined : primaryLoc)}
              ${hint}
            </td>
            <td class="num">${escapeHtml(fmtSpendCompactVal(f.currentSpendMicroUsd))}</td>
            <td class="num">${escapeHtml(fmtAfterFixFromValues(f.currentSpendMicroUsd, f.estimatedSavings.microUsdRange))}</td>
            <td class="num"><strong class="sav">${escapeHtml(fmtRangeVal(f.estimatedSavings.microUsdRange))}</strong></td>
          </tr>`;
        })
        .join("");

      const statusRailCls =
        bound.status === "verified_ship"
          ? "sav"
          : bound.status === "verified_blocked"
            ? "bad"
            : bound.status === "unverified"
              ? "rv-verify"
              : "rv-infra";

      const savRailLabel =
        eff.basis === "verified_calibrated"
          ? zh
            ? `实测可省（${wDays}天）`
            : `Verified Save (${wDays}d)`
          : eff.basis === "verified_sample"
            ? zh
              ? "样本实测降幅"
              : "Sample Bench"
            : eff.basis === "verified_blocked"
              ? zh
                ? "实测结论"
                : "Bench Result"
              : eff.basis === "exact_or_sim"
                ? eff.basisLabel
                : zh
                  ? "预计可省"
                  : "Est. Savings";
      const railMetaHtml = hasMoney
        ? `<div class="rail-meta">
            <div><span class="rk">${zh ? "体验安全" : "UX Safety"}</span><span class="rv">${uxLevelPillHtml(g.uxLevel, lang)}</span></div>
            <div><span class="rk">${zh ? "验证状态" : "Status"}</span><span class="rv ${statusRailCls}">${statusLabel(bound.status, lang)}</span></div>
            ${spendStr !== "—" ? `<div><span class="rk">${zh ? `${wDays}天支出池` : `${wDays}d Spend Pool`}</span><span class="rv rail-num">${escapeHtml(spendStr)}</span></div>` : ""}
            ${afterStr !== "—" ? `<div><span class="rk">${zh ? "优化后花费" : "After Fix"}</span><span class="rv">${escapeHtml(afterStr)}</span></div>` : ""}
            <div><span class="rk">${escapeHtml(savRailLabel)}</span><span class="rv rail-num ${eff.basis === "verified_blocked" ? "bad" : eff.basis === "pool_only" ? "muted" : "sav"}">${escapeHtml(eff.basis === "verified_blocked" ? "$0" : eff.basis === "pool_only" ? (zh ? "待实测" : "Pending") : savStr)}</span></div>
          </div>`
        : `<div class="rail-meta">
            <div><span class="rk">${zh ? "体验安全" : "UX Safety"}</span><span class="rv">${uxLevelPillHtml(g.uxLevel, lang)}</span></div>
            <div><span class="rk">${zh ? "验证状态" : "Status"}</span><span class="rv ${statusRailCls}">${statusLabel(bound.status, lang)}</span></div>
            <div><span class="rk">${zh ? "命中数量" : "Matches"}</span><span class="rv">${groupHitCount(g, isFull)}${zh ? " 处" : ""}</span></div>
            <div><span class="rk">${zh ? "涉及模块" : "Scope"}</span><span class="rv mono-xs">${formatBreakableCode(scopePreview(g.features))}</span></div>
          </div>`;

      const embeddedBenchHtml =
        bound.benches.length > 0 || bound.replays.length > 0
          ? `<div class="dossier-ev bench-dossier-aligned">
              <div class="sub-part-lbl">${
                bound.replays.length > 0 && bound.benches.length > 0
                  ? zh
                    ? "(4) 双门禁回放验收（多日账单回放 trimto replay + 质量回放 trimto bench）"
                    : "(4) Dual-Gate Verification (Multi-Day Cost Replay + Quality Bench)"
                  : bound.replays.length > 0
                    ? zh
                      ? "(4) 多日时序账单回放验收（trimto replay · $0 LLM 费用）"
                      : "(4) Multi-Day Cost Replay Verification (trimto replay)"
                    : zh
                      ? "(4) 实测回放验收（trimto bench）"
                      : "(4) Replay Verification Results (trimto bench)"
              }</div>
              ${bound.replays.map((r) => renderEmbeddedReplayBlockHtml(r, lang)).join("")}
              ${bound.benches.map((b) => renderEmbeddedBenchBlockHtml(b, lang)).join("")}
            </div>`
          : "";

      return `
      <article class="finding-sec ${gIdx === 0 ? "finding-sec-first" : ""}">
        <div class="dossier-top">
          <aside class="d-rail">
            <div class="d-num">${escapeHtml(g.refNum)}</div>
            <div class="d-sev-wrap">${severityPill(g.severity)}</div>
            ${railMetaHtml}
          </aside>
          <div class="d-main">
            <h3 class="dossier-h3">${renderInlineHtml(g.title)}</h3>
            <div class="d-part">
              <div class="sub-part-lbl">${zh ? "(1) 问题原因" : "(1) Root Cause"}</div>
              <p class="mech-line">${renderInlineHtml(g.mechanism)}</p>
            </div>
            <div class="d-part">
              <div class="sub-part-lbl">${zh ? "(2) 修复方案与验证要求" : "(2) Proposed Fix & Verification"}</div>
              <p class="action-headline">${renderInlineHtml(g.actionSummary)}</p>
              ${steps.length > 0 ? `<ol class="action-steps">${steps.map((s) => `<li>${renderInlineHtml(s)}</li>`).join("")}</ol>` : ""}
              ${codeHint ? `<pre class="code-box">${escapeHtml(codeHint)}</pre>` : ""}
              ${
                g.qualityRisks.length > 0
                  ? `<p class="verify-line" style="border-left-color:#d97706;"><strong style="color:#b45309;">${zh ? "体验/质量风险：" : "UX / Quality Risk:"}</strong> ${escapeHtml(g.qualityRisks.join(zh ? "；" : "; "))}</p>`
                  : ""
              }
              ${
                bound.benches.length === 0
                  ? `<p class="verify-line"><strong class="${isVerify ? "vl-req" : "vl-inf"}">${zh ? "上线前需验证：" : "Pre-rollout verification:"}</strong> ${escapeHtml(g.verifyNote)}</p>`
                  : ""
              }
            </div>
          </div>
        </div>
        <div class="dossier-ev">
          <div class="sub-part-lbl">${zh ? `(3) 命中明细（${groupHitCount(g, isFull)} 处）` : `(3) Affected Callsites (${groupHitCount(g, isFull)})`}</div>
          <table class="ev-table">
            <thead>
              <tr>
                ${
                  isFull
                    ? `<th>${zh ? "业务模块与代码" : "Feature & Code"}</th>
                <th>${zh ? "检出情况与样本" : "Finding & Top Examples"}</th>
                <th class="num">${zh ? `${wDays}天支出池` : `${wDays}d Spend Pool`}</th>
                <th class="num">${zh ? "优化后" : "After Fix"}</th>
                <th class="num">${zh ? "可省" : "Savings"}</th>`
                    : `<th>${zh ? "业务模块" : "Feature"}</th>
                <th>${zh ? "代码位置" : "Code Location"}</th>
                <th>${zh ? "检出细节" : "Detail"}</th>`
                }
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
        ${embeddedBenchHtml}
      </article>`;
    })
    .join("");

  const minorRowsHtml = minorDirect
    .flatMap((g) => g.findings)
    .map((f) => {
      const ev = f.traceEvidenceRefs[0] ? splitEvidenceRef(f.traceEvidenceRefs[0]) : null;
      const evHtml = ev
        ? `<code class="ev-id">${escapeHtml(ev.ref)}</code>${ev.detail ? ` <span class="ev-meta">${escapeHtml(ev.detail)}</span>` : ""}`
        : '<span class="muted">—</span>';
      return `
      <tr>
        <td class="nw"><code class="nw">${escapeHtml(f.featureKey)}</code></td>
        <td>
          <div>${renderInlineHtml(localizeFindingTitle(f, lang))}</div>
          <div class="muted" style="font-size:10.2px;">→ ${renderInlineHtml(getRootCauseCopy(f.rootKey, lang, f.remediation.summary).actionSummary)}</div>
        </td>
        <td>${evHtml}</td>
        <td class="num">${escapeHtml(fmtSpendCompactVal(f.currentSpendMicroUsd))}</td>
        <td class="num">${escapeHtml(fmtAfterFixFromValues(f.currentSpendMicroUsd, f.estimatedSavings.microUsdRange))}</td>
        <td class="num"><strong class="sav">${escapeHtml(fmtRangeVal(f.estimatedSavings.microUsdRange))}</strong></td>
      </tr>`;
    })
    .join("");

  // 4.1 Outliers
  const outlierRowsHtml = report.outlierRuns
    .slice(0, 10)
    .map((r, idx) => {
      const ts = new Date(r.startedAtMs).toISOString().slice(0, 16).replace("T", " ");
      const flags =
        r.flags.length > 0
          ? r.flags.map((fl) => `<span class="pill pill-high">${escapeHtml(fl)}</span>`).join(" ")
          : '<span class="muted">—</span>';
      return `
      <tr>
        <td class="num muted">${idx + 1}</td>
        <td class="nw"><code class="nw">${escapeHtml(r.traceId.slice(0, 14))}</code></td>
        <td class="nw"><code class="nw">${escapeHtml(r.feature)}</code></td>
        <td class="nw"><code class="nw">${escapeHtml(r.modelId)}</code></td>
        <td class="muted nw">${ts}</td>
        <td class="num">${r.steps}</td>
        <td class="num">${fmtTok(r.peakInputTokens)}</td>
        <td class="num">${fmtTok(r.totalTokens)}</td>
        <td class="num"><strong>${escapeHtml(fmtSpendVal(r.costMicroUsd))}</strong></td>
        <td class="nw">${flags}</td>
      </tr>`;
    })
    .join("");

  // 4.2 Callsite Map
  const callsiteRowsHtml = report.scan.callsites
    .slice(0, 35)
    .map((cs) => {
      const toolsStr =
        cs.boundToolCount > 0
          ? `${cs.boundToolCount}${cs.usesDeferredTools || cs.usesCodeMode ? ' <span class="pill pill-p0">def</span>' : ""}`
          : "0";
      const telPill = cs.hasTelemetry
        ? '<span class="pill pill-p0">OK</span>'
        : '<span class="pill pill-med">MISSING</span>';
      return `
      <tr>
        <td style="width:40%;"><span class="mono-path">${formatFileLocHtml(`${cs.file}:${cs.line}`)}</span></td>
        <td style="width:16%;"><code>${formatBreakableCode(cs.operation)}</code><div class="muted" style="font-size:10px;">${escapeHtml(cs.sdk)}</div></td>
        <td style="width:19%;"><code>${formatBreakableCode(cs.modelId ?? "dynamic")}</code></td>
        <td style="width:15%;"><code>${formatBreakableCode(cs.functionId ?? cs.surface ?? "—")}</code></td>
        <td class="num nw" style="width:5%;">${toolsStr}</td>
        <td class="nw" style="width:5%;">${telPill}</td>
      </tr>`;
    })
    .join("");

  // 4.3 Discovered Log Sources
  const logSourceRowsHtml = report.scan.logSources
    .map((ls) => {
      const qeHtml =
        ls.queryEntrypoints && ls.queryEntrypoints.length > 0
          ? `<div class="muted" style="font-size:10px; margin-top:3px;">${zh ? "入口" : "Entry"}: ${ls.queryEntrypoints
              .slice(0, 2)
              .map((q) => `${escapeHtml(q.label)} (${formatFileLocHtml(`${q.file}${q.line ? `:${q.line}` : ""}`)})`)
              .join(" · ")}</div>`
          : "";
      return `
      <tr>
        <td style="width:24%;"><strong>${renderInlineHtml(ls.name)}</strong><div class="muted" style="font-size:10.4px; margin-top:2px;">${escapeHtml(ls.notes)}</div></td>
        <td style="width:26%;"><span class="mono-path">${formatFileLocHtml(`${ls.file}${ls.line ? `:${ls.line}` : ""}`)}</span>${qeHtml}</td>
        <td class="nw" style="width:10%;">${ls.requiresPermission ? `<span class="pill pill-med">${zh ? "需用户授权" : "Ask User"}</span>` : `<span class="pill pill-p0">${zh ? "本地可读" : "Local"}</span>`}</td>
        <td style="width:40%;"><code>${formatBreakableCode(ls.exportRecipe)}</code></td>
      </tr>`;
    })
    .join("");

  let htmlS1 = 0;
  let htmlS4 = 0;
  const distinctStaticModels = new Set(
    report.scan.callsites.map((c) => c.modelId).filter((m): m is string => Boolean(m)),
  );
  const dynamicModelCallsites = report.scan.callsites.filter((c) => !c.modelId).length;
  const distinctFeatures = new Set(
    report.scan.callsites.map((c) => c.functionId ?? c.surface ?? c.file),
  );
  const logSourcesSectionNum =
    (report.outlierRuns.length > 0 ? 1 : 0) + (report.scan.callsites.length > 0 ? 1 : 0) + 1;
  const staticNoticeHtml =
    report.mode !== "full"
      ? `<p class="static-note">${
          zh
            ? report.scan.logSources.length > 0
              ? `<strong>未接入账单数据：</strong>当前为纯静态代码扫描，仅展示代码级问题。已自动发现 ${report.scan.logSources.length} 个可用日志/埋点源（见 4.${logSourcesSectionNum}），接入后运行 <code>trimto audit --traces &lt;file&gt;</code> 即可生成真实花费与预计可省金额。`
              : `<strong>未接入账单数据：</strong>当前为纯静态代码扫描，仅展示代码级问题。传入运行日志或账单数据（<code>trimto audit --traces &lt;file&gt;</code>）后，即可生成真实花费与预计可省金额。`
            : report.scan.logSources.length > 0
              ? `<strong>No billing/trace data connected:</strong> Static code scan only. Discovered ${report.scan.logSources.length} telemetry/log source(s) (see 4.${logSourcesSectionNum}) — run <code>trimto audit --traces &lt;file&gt;</code> to unlock actual spend and dollar savings.`
              : `<strong>No billing/trace data connected:</strong> Static code scan only. Pass runtime usage logs via <code>trimto audit --traces &lt;file&gt;</code> to unlock actual spend and dollar savings.`
        }</p>`
      : "";

  // KPI #4 — directly tracks verification progress against audit findings!
  const kpi4Label =
    verifiedBoundGroups.length > 0
      ? zh
        ? "诊断项实测进度"
        : "Verification Progress"
      : zh
        ? "全仓诊断优化项"
        : "Optimization Items";
  const kpi4Val =
    verifiedBoundGroups.length > 0
      ? zh
        ? `${verifiedBoundGroups.length}/${Math.max(needReplayGroups.length, verifiedBoundGroups.length)} 已实测`
        : `${verifiedBoundGroups.length}/${Math.max(needReplayGroups.length, verifiedBoundGroups.length)} verified`
      : needReplayGroups.length > 0 && noReplayCount > 0
        ? zh
          ? `${needReplayGroups.length} 待实测 · ${noReplayCount} 无需回放`
          : `${needReplayGroups.length} unverified · ${noReplayCount} no-replay`
        : needReplayGroups.length > 0
          ? zh
            ? `${needReplayGroups.length} 项待实测`
            : `${needReplayGroups.length} unverified`
          : zh
            ? `${noReplayCount} 项无需回放`
            : `${noReplayCount} no-replay`;
  const l0Count = allMajor.filter((g) => g.uxLevel === "L0").length;
  const l1Count = allMajor.filter((g) => g.uxLevel === "L1").length;
  const l2Count = allMajor.filter((g) => g.uxLevel === "L2").length;
  const kpi4Sub =
    verifiedBoundGroups.length > 0
      ? zh
        ? `${feasibleGroupCount} 项可行 · ${blockedGroupCount} 项拦截 · ${noReplayCount} 项无需回放`
        : `${feasibleGroupCount} ship · ${blockedGroupCount} blocked · ${noReplayCount} no-replay`
      : `L0: ${l0Count} · L1: ${l1Count} · L2: ${l2Count} (${report.findings.length} ${zh ? "条检出" : "findings"})`;

  const modeLabel =
    report.mode === "full"
      ? hasAnyVerified
        ? zh
          ? `代码 × 运行日志 (${wDays}d) + 实测验收`
          : `Code × Traces (${wDays}d) + Replay Bench`
        : zh
          ? `代码 × 运行日志 (${wDays}d)`
          : `Code × Runtime Traces (${wDays}d)`
      : hasAnyVerified
        ? zh
          ? "静态代码扫描 + 实测验收"
          : "Static Scan + Replay Bench"
        : zh
          ? "纯静态代码扫描"
          : "Static Code Scan";

  return `<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>TrimTo · ${escapeHtml(proj)}</title>
<style>
  @page { size: A4; margin: 13mm 14mm 12mm 14mm; }
  :root {
    --bg: #ffffff;
    --surface: #fafafa;
    --surface-2: #f4f4f5;
    --border: #e4e4e7;
    --border-strong: #d4d4d8;
    --ink: #09090b;
    --ink-2: #3f3f46;
    --muted: #71717a;
    --blue: #2563eb;
    --green: #15803d;
    --red: #dc2626;
    --amber: #d97706;
    --purple: #6d28d9;
  }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;
    background: var(--bg); color: var(--ink); max-width: 960px; margin: 0 auto;
    padding: 24px 20px 40px; font-size: 11px; line-height: 1.56;
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  code {
    font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.88em; background: var(--surface-2); border: none;
    padding: 1px 4px; border-radius: 2px; color: var(--ink); overflow-wrap: break-word;
  }
  .muted-code { font-size: 9.4px; color: var(--muted); background: none; padding: 0; }
  td code { background: none; border: none; padding: 0; font-size: 10.1px; color: var(--ink-2); }
  .mono-path {
    font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 9.9px; line-height: 1.46; overflow-wrap: break-word;
  }
  .path-dir { color: var(--muted); }
  .path-file { color: var(--ink); font-weight: 500; white-space: nowrap; }
  .sub-path { font-size: 9.6px; margin-top: 2px; }
  .mono-id {
    font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 9.9px; color: var(--ink); font-weight: 500;
  }
  .mono-xs {
    font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 9.6px; color: var(--ink-2); overflow-wrap: break-word; line-height: 1.45;
  }
  .muted { color: var(--muted); }
  .muted-xs { font-size: 9.5px; color: var(--muted); line-height: 1.4; }
  .nw { white-space: nowrap; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .sav { color: var(--green); }
  .sav-xs { font-size: 9.5px; color: var(--green); font-weight: 700; }
  .bad { color: var(--red); font-weight: 700; }
  .bad-xs { font-size: 9.5px; color: var(--red); font-weight: 700; }
  .row-muted td { color: var(--muted); }

  .report-header {
    border-top: 3px solid var(--ink);
    border-bottom: 1px solid var(--border-strong);
    padding: 12px 0 11px; margin-bottom: 20px;
  }
  .brand-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 5px; }
  .brand { font-size: 9.5px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--muted); }
  .report-header h1 { margin: 0 0 5px; font-size: 24px; font-weight: 700; letter-spacing: -0.03em; line-height: 1.15; color: var(--ink); }
  .meta-line { font-size: 10.6px; color: var(--muted); }
  .meta-line strong { color: var(--ink-2); font-weight: 600; }

  h2 {
    font-size: 16px; font-weight: 700; letter-spacing: -0.01em;
    margin: 26px 0 12px; padding-bottom: 6px;
    border-bottom: 1.5px solid var(--ink); color: var(--ink);
    break-after: avoid; page-break-after: avoid;
  }
  .section-page-break { break-before: page; page-break-before: always; margin-top: 0; }
  h3 {
    font-size: 12px; font-weight: 600; margin: 15px 0 7px; color: #27272a;
    break-after: avoid; page-break-after: avoid;
  }

  .kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 0; margin: 12px 0 18px; break-inside: avoid; }
  .kpi { padding: 4px 14px 4px 0; }
  .kpi + .kpi { border-left: 1px solid var(--border); padding-left: 14px; }
  .kpi:last-child { padding-right: 0; }
  .kpi-lbl { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: #52525b; margin-bottom: 3px; }
  .kpi-val { font-size: 19.5px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: -0.025em; line-height: 1.25; color: var(--ink); }
  .kpi-sub { font-size: 10.1px; color: var(--muted); margin-top: 2px; }
  .static-note {
    margin: 4px 0 14px; padding: 2px 0 2px 10px;
    border-left: 2px solid #a1a1aa;
    font-size: 10.1px; color: #52525b; line-height: 1.55;
    break-inside: avoid;
  }
  .static-note strong { color: var(--ink); font-weight: 600; }

  .badge {
    display: inline-block; font-size: 9px; font-weight: 700; letter-spacing: 0.04em;
    padding: 2px 6.5px; border-radius: 2px; line-height: 1.3; vertical-align: middle; white-space: nowrap;
    color: #ffffff;
  }
  .b-high { background: #dc2626; }
  .b-med { background: #d97706; }
  .b-low { background: #71717a; }
  .b-go { background: #15803d; }
  .b-verify { background: #2563eb; }
  .b-infra { background: #52525b; }

  .pill { display: inline-block; font-size: 9px; font-weight: 700; letter-spacing: 0.04em; padding: 2px 6px; border-radius: 2px; vertical-align: middle; white-space: nowrap; color: #ffffff; }
  .pill-high { background: #dc2626; }
  .pill-med { background: #d97706; }
  .pill-low { background: #71717a; }
  .pill-p0 { background: #15803d; }
  .pill-share { background: var(--ink); }

  .vrow-note { font-size: 9.8px; margin-top: 2.5px; line-height: 1.44; }
  .vrow-go { color: #15803d; }
  .vrow-no { color: #dc2626; }
  .vrow-warn { color: #b45309; }

  .chart-block { border-top: 1px solid var(--border-strong); border-bottom: 1px solid var(--border-strong); padding: 11px 0; margin: 10px 0 14px; break-inside: avoid; }
  .chart-title { font-size: 10px; font-weight: 700; color: #52525b; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 8px; }
  .stacked-svg { width: 100%; height: 18px; display: block; border-radius: 3px; overflow: hidden; }
  .impact-svg { width: 100%; height: auto; display: block; }
  .svg-label { font-size: 10.5px; fill: #09090b; font-weight: 500; }
  .svg-val { font-size: 10px; fill: #3f3f46; font-variant-numeric: tabular-nums; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .svg-sub { font-size: 9.6px; fill: #71717a; }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 8px; font-size: 10.5px; }
  .legend-item { display: inline-flex; align-items: center; gap: 5px; }
  .swatch { width: 9px; height: 9px; border-radius: 2px; display: inline-block; }

  table { width: 100%; border-collapse: collapse; margin: 5px 0 12px; font-size: 10.6px; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  th {
    text-align: left; font-size: 9.8px; font-weight: 600; text-transform: uppercase;
    letter-spacing: 0.04em; color: #52525b; border-bottom: 1.5px solid var(--ink);
    padding: 5.5px 6px; background: transparent; white-space: nowrap;
  }
  .th-tag { font-weight: 500; color: var(--muted); text-transform: none; }
  td { border-bottom: 1px solid var(--border); padding: 6px 6px; vertical-align: top; }
  tbody tr:last-child td { border-bottom: none; }
  .share-cell { display: inline-flex; align-items: center; gap: 6px; justify-content: flex-end; }
  .mini-bar { display: inline-block; width: 38px; height: 5px; background: #e4e4e7; border-radius: 2px; overflow: hidden; }
  .mini-bar > span { display: block; height: 100%; background: var(--ink); }

  .finding-sec {
    margin: 24px 0 0; padding-top: 16px; border-top: 1px solid var(--border-strong);
  }
  .finding-sec-first { margin-top: 8px; padding-top: 4px; border-top: none; }
  .dossier-top {
    display: grid; grid-template-columns: 128px 1fr; gap: 20px;
    break-inside: avoid; page-break-inside: avoid;
    break-after: avoid; page-break-after: avoid;
  }
  .d-rail { border-right: 1px solid var(--border); padding-right: 14px; }
  .d-num { font-size: 15px; font-weight: 700; letter-spacing: -0.02em; color: var(--ink); line-height: 1.25; font-variant-numeric: tabular-nums; }
  .d-sev-wrap { margin: 5px 0 11px; }
  .rail-meta { display: flex; flex-direction: column; gap: 8px; }
  .rk { display: block; font-size: 9.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  .rv { display: block; font-size: 10.6px; font-weight: 600; color: #18181b; margin-top: 1.5px; line-height: 1.35; }
  .rv-verify { color: #2563eb; }
  .rv-infra { color: #52525b; }
  .rail-num { font-size: 12.6px; font-weight: 700; font-variant-numeric: tabular-nums; }

  .d-main { min-width: 0; }
  .dossier-h3 { margin: 0 0 10px; font-size: 13.5px; font-weight: 700; color: var(--ink); line-height: 1.38; letter-spacing: -0.015em; }
  .d-part { margin-bottom: 10px; }
  .sub-part-lbl { font-size: 11.3px; font-weight: 700; color: var(--ink); margin: 0 0 4px; break-after: avoid; page-break-after: avoid; }
  .mech-line { margin: 0; font-size: 10.7px; color: var(--ink-2); line-height: 1.58; }
  .action-headline { margin: 0 0 4px; font-size: 10.7px; font-weight: 500; color: var(--ink); line-height: 1.56; }
  .action-steps { margin: 0 0 2px 17px; padding: 0; font-size: 10.5px; color: var(--ink-2); line-height: 1.56; }
  .action-steps li { margin: 2.5px 0; }
  .verify-line {
    margin: 6px 0 0; padding-left: 9px; border-left: 2px solid var(--border-strong);
    font-size: 10.2px; color: #52525b; line-height: 1.52;
  }
  .vl-req { color: #1d4ed8; font-weight: 700; }
  .vl-inf { color: #3f3f46; font-weight: 700; }

  .dossier-ev { padding-left: 148px; margin-top: 2px; }
  .bench-dossier-aligned { margin-top: 12px; padding-top: 10px; }
  .bench-dossier-aligned > .sub-part-lbl { padding-top: 10px; border-top: 1px dashed var(--border-strong); }
  .bench-subblock { margin-top: 6px; }
  .bench-subblock + .bench-subblock { margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--border); }
  .bench-subhead { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 6px; margin-bottom: 5px; font-size: 10.6px; break-inside: avoid; page-break-inside: avoid; break-after: avoid; page-break-after: avoid; }
  .bench-keep-together { break-inside: avoid; page-break-inside: avoid; }
  .scope-col { overflow-wrap: break-word; line-height: 1.42; }
  .scope-item { line-height: 1.44; }
  .scope-item + .scope-item { margin-top: 2px; }
  .matrix-th { white-space: normal; font-size: 9px; line-height: 1.3; vertical-align: bottom; }
  .matrix-case { overflow-wrap: break-word; }
  .ev-table { margin: 4px 0 6px; font-size: 10.1px; }
  .ev-table th { font-size: 9.5px; border-bottom: 1px solid #a1a1aa; padding: 4.5px 5px; }
  .ev-table td { padding: 5px 5px; }
  .case-matrix-table { margin-top: 6px; }
  .ev-list { margin-top: 3px; }
  .ev-item { margin: 2px 0; line-height: 1.44; }
  .ev-meta { color: var(--muted); font-size: 9.8px; }
  .ev-more { color: var(--muted); font-size: 9.4px; margin-top: 2px; font-style: italic; }
  .ev-hint { font-size: 9.8px; color: var(--blue); margin-top: 3px; }
  .code-box {
    background: var(--surface); color: var(--ink); border: 1px solid var(--border);
    padding: 6px 10px; border-radius: 3px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9.9px;
    white-space: pre-wrap; margin: 6px 0 0;
  }

  .vdec-list { margin: 4px 0 8px; }
  .vdec-item { padding: 4px 0 4.5px 10px; margin: 4px 0; border-left: 2.5px solid var(--border-strong); break-inside: avoid; }
  .vdec-go { border-left-color: #15803d; }
  .vdec-no { border-left-color: #dc2626; }
  .vdec-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 10.5px; margin-bottom: 2px; }
  .vdec-body { font-size: 10.1px; color: var(--ink-2); line-height: 1.48; }
  .crit-tag { display: inline-block; font-size: 8px; font-weight: 700; letter-spacing: 0.04em; background: #09090b; color: #fff; padding: 1px 4px; border-radius: 2px; margin-left: 4px; vertical-align: middle; }
  .case-pass { color: #15803d; font-weight: 700; font-size: 9.4px; }
  .case-fix { color: #15803d; font-weight: 700; font-size: 9.4px; }
  .case-fail { color: #71717a; font-weight: 600; font-size: 9.4px; }
  .case-reg { color: #dc2626; font-weight: 700; font-size: 9.4px; }

  footer {
    margin-top: 14px; padding-top: 7px; border-top: 1px solid var(--border-strong);
    font-size: 9.8px; color: var(--muted); display: flex; justify-content: space-between;
    break-before: avoid; page-break-before: avoid;
    break-inside: avoid; page-break-inside: avoid;
  }

  @media print {
    body { padding: 0; max-width: none; }
    h2 { margin: 22px 0 10px; }
    h2.section-page-break { margin-top: 0; }
    table { margin: 4px 0 10px; }
    td { padding: 5.5px 6px; }
    .finding-sec { margin: 20px 0 0; padding-top: 14px; }
    .finding-sec-first { margin-top: 6px; padding-top: 2px; }
  }
</style>
</head>
<body>
  <header class="report-header">
    <div class="brand-row">
      <span class="brand">TRIMTO · ${
        hasAnyVerified
          ? zh
            ? "AI 工程 LLM 成本诊断与实测验收报告"
            : "AI ENGINEERING COST AUDIT & VERIFICATION REPORT"
          : zh
            ? "AI 工程 LLM 成本诊断报告"
            : "AI ENGINEERING LLM COST REPORT"
      }</span>
      ${opts.share ? `<span class="pill pill-share">${zh ? "公开脱敏版" : "SHARE-SAFE REDACTED"}</span>` : ""}
    </div>
    <h1>${escapeHtml(proj)}</h1>
    <div class="meta-line">
      <strong>${zh ? "模式：" : "Mode:"}</strong> ${escapeHtml(modeLabel)} &nbsp;·&nbsp;
      <strong>${zh ? "LLM 调用点：" : "Callsites:"}</strong> ${report.scan.callsites.length} &nbsp;·&nbsp;
      <strong>${zh ? "生成：" : "Generated:"}</strong> ${escapeHtml(report.generatedAt.slice(0, 19).replace("T", " "))} UTC
      ${opts.elapsedMs !== undefined ? ` &nbsp;·&nbsp; <strong>${zh ? "耗时：" : "Scan:"}</strong> ${(opts.elapsedMs / 1000).toFixed(2)}s` : ""}
    </div>
  </header>

  <h2 style="margin-top:8px;">${
    report.mode === "full"
      ? zh
        ? "1. 账单总览"
        : "1. Spend Overview"
      : zh
        ? "1. 扫描总览"
        : "1. Scan Overview"
  }</h2>
  <section class="kpi-grid">
    <div class="kpi">
      <div class="kpi-lbl">${report.mode === "full" ? (zh ? `估算花费 (${wDays}d)` : `Est. Spend (${wDays}d)`) : (zh ? "LLM 调用点" : "LLM Callsites")}</div>
      <div class="kpi-val">${report.mode === "full" ? escapeHtml(fmtSpendVal(report.overall.costMicroUsd, hasUnpriced)) : report.scan.callsites.length}</div>
      <div class="kpi-sub">${
        report.mode === "full"
          ? report.steadyState?.recentDailySpendMicroUsd.kind === "known" &&
            report.steadyState.recentDays > 0 &&
            report.steadyState.recentDays < wDays
            ? `~${escapeHtml(dailyAvg)}/${zh ? "天" : "d"} · ${zh ? `近${report.steadyState.recentDays}d` : `last ${report.steadyState.recentDays}d`} ${escapeHtml(formatUsd(report.steadyState.recentDailySpendMicroUsd.value))}/${zh ? "天" : "d"}`
            : `~${escapeHtml(dailyAvg)}/${zh ? "天" : "day"}`
          : zh
            ? `覆盖 ${distinctFeatures.size} 个业务模块`
            : `across ${distinctFeatures.size} feature(s)`
      }</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${report.mode === "full" ? (zh ? "总 Token 消耗" : "Total Tokens") : (zh ? "识别到的模型" : "Detected Models")}</div>
      <div class="kpi-val">${report.mode === "full" ? escapeHtml(fmtTok(totalTokensOf(report.overall.tokens))) : zh ? `${distinctStaticModels.size} 个模型` : `${distinctStaticModels.size} models`}</div>
      <div class="kpi-sub">${report.mode === "full" ? `${zh ? "缓存命中率" : "Cache hit"}: ${escapeHtml(cacheHitPct(report.overall.tokens))}` : dynamicModelCallsites > 0 ? (zh ? `另有 ${dynamicModelCallsites} 处动态路由` : `+ ${dynamicModelCallsites} dynamic`) : zh ? "均为显式静态模型" : "all statically pinned"}</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${report.mode === "full" ? (zh ? "业务调用规模" : "Traffic Scale") : (zh ? "已接遥测覆盖" : "Telemetry Coverage")}</div>
      <div class="kpi-val">${report.mode === "full" ? `${report.overall.calls.toLocaleString("en-US")} ${zh ? "次" : "calls"}` : `${report.scan.callsites.filter((c) => c.hasTelemetry).length}/${report.scan.callsites.length}`}</div>
      <div class="kpi-sub">${report.mode === "full" ? `${report.overall.traces.toLocaleString("en-US")} ${zh ? "条运行" : "runs"} · ${report.scan.callsites.length} ${zh ? "个调用点" : "callsites"}` : zh ? `发现 ${report.scan.logSources.length} 个日志/埋点源` : `${report.scan.logSources.length} log source(s) found`}</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${escapeHtml(kpi4Label)}</div>
      <div class="kpi-val">${escapeHtml(kpi4Val)}</div>
      <div class="kpi-sub">${escapeHtml(kpi4Sub)}</div>
    </div>
  </section>

  ${executiveTakeawayHtml}

  ${report.mode === "full" ? renderCostBarSvg(costBarModel) : staticNoticeHtml}

  ${
    (report.ledgerHealth?.issues.length ?? 0) > 0
      ? `<div class="static-note" style="border-left-color:#2563eb;">
    <strong>${zh ? "埋点与账单数据提醒（不计入省钱额）：" : "Telemetry & Billing Data Notes (Excluded From Savings):"}</strong>
    ${report.ledgerHealth!.issues
      .map((iss) => {
        const tag = (() => {
          switch (iss.ruleId) {
            case "D7.1":
              return zh ? "埋点缺失" : "Telemetry";
            case "D7.2":
              return zh ? "未知单价" : "Pricing";
            case "L0-01":
              return zh ? "日志去重" : "Dedup";
            case "L0-02":
              return zh ? "订阅剔除" : "Subscription";
            case "L0-03":
              return zh ? "用量缺失" : "Usage";
            case "L0-04":
              return zh ? "分桶校验" : "Buckets";
            default:
              return zh ? "数据提示" : "Data";
          }
        })();
        return `<div style="margin-top:3px;"><code>${escapeHtml(tag)}</code> ${renderInlineHtml(localizeFindingTitle(iss, lang))}</div>`;
      })
      .join("")}
  </div>`
      : ""
  }

  ${
    featureRowsHtml
      ? `<h3>${zh ? `1.${++htmlS1} 按业务模块拆分` : `1.${++htmlS1} By Feature / Workflow`}</h3>
  <table>
    <thead>
      <tr>
        <th>${zh ? "业务模块 / functionId" : "Feature / functionId"}</th><th class="num">${zh ? "调用数" : "Calls"}</th><th class="num">${zh ? "运行数" : "Runs"}</th>
        <th class="num">${zh ? "缓存%" : "Cache%"}</th><th class="num">Input</th><th class="num">Cache Read</th>
        <th class="num">Output</th><th class="num">${zh ? "估算花费" : "Est. Cost"}</th><th class="num">${zh ? "占比" : "Share"}</th>
      </tr>
    </thead>
    <tbody>${featureRowsHtml}</tbody>
  </table>`
      : ""
  }

  ${
    modelRowsHtml
      ? `<h3>${zh ? `1.${++htmlS1} 按模型拆分` : `1.${++htmlS1} By Model`}</h3>
  <table>
    <thead>
      <tr>
        <th>${zh ? "模型" : "Model"}</th><th class="num">${zh ? "调用数" : "Calls"}</th><th class="num">Tokens</th><th class="num">${zh ? "缓存%" : "Cache%"}</th>
        <th class="num">Input</th><th class="num">Cache Read</th><th class="num">Cache Wr</th><th class="num">Output</th>
        <th class="num">${zh ? "估算花费" : "Est. Cost"}</th><th class="num">${zh ? "占比" : "Share"}</th>
      </tr>
    </thead>
    <tbody>${modelRowsHtml}</tbody>
  </table>`
      : ""
  }

  <h2 class="${report.mode === "full" ? "section-page-break" : ""}">${
    zh ? "2. 全部优化项与验证结论" : "2. Optimization & Verification Summary"
  }</h2>
  ${renderImpactSvg(primaryGroups, primaryByRef, wDays, lang)}

  ${
    unifiedRowsHtml
      ? `<table>
    <thead>
      <tr>
        <th>${zh ? "编号" : "Ref"}</th>
        <th>${zh ? "安全等级 / 状态" : "UX Tier / Status"}</th>
        <th>${zh ? "根因与实测方案结论" : "Root Cause & Verified Decision"}</th>
        <th>${zh ? "涉及模块" : "Scope"}</th>
        ${
          isFull
            ? `<th class="num nw">${zh ? `${wDays}天支出池` : `${wDays}d Spend`}</th><th class="num nw">${zh ? "优化后花费" : "After Fix"}</th><th class="num nw">${zh ? `可省 / 口径（${wDays}天）` : `Savings / Basis (${wDays}d)`}</th>`
            : `<th>${zh ? "等级" : "Sev."}</th><th class="num">${zh ? "命中处" : "Hits"}</th>`
        }
      </tr>
    </thead>
    <tbody>${unifiedRowsHtml}</tbody>
  </table>
  ${statusLegendHtml}
  ${unattributedStaticHtml}`
      : ""
  }

  <h2>${zh ? "3. 根因与实测详单" : "3. Root-Cause & Verification Deep Dive"}</h2>
  ${dossiersHtml || `<p class="muted">${zh ? "未检出超阈值的浪费模式。" : "No waste patterns exceeded thresholds."}</p>`}

  ${
    minorRowsHtml
      ? `<div class="finding-sec"><h3 style="margin-top:0;">${zh ? "长尾低影响项（单项 <1% 且 <$15）" : "Minor Findings (<1% of Spend & <$15)"}</h3>
  <table>
    <thead>
      <tr>
        <th>${zh ? "业务模块" : "Feature"}</th><th>${zh ? "问题与建议" : "Issue & Fix"}</th><th>${zh ? "样本" : "Example"}</th>
        <th class="num">${zh ? `${wDays}天花费` : `${wDays}d Spend`}</th><th class="num">${zh ? "优化后" : "After Fix"}</th><th class="num">${zh ? "理论可省" : "Est. Savings"}</th>
      </tr>
    </thead>
    <tbody>${minorRowsHtml}</tbody>
  </table></div>`
      : ""
  }

  <h2>${zh ? "4. 辅助明细" : "4. Reference"}</h2>

  ${
    outlierRowsHtml
      ? `<h3>${zh ? `4.${++htmlS4} 高耗异常运行 Top 10` : `4.${++htmlS4} Top Outlier Runs`}</h3>
  <table>
    <thead>
      <tr>
        <th class="num">#</th><th>${zh ? "运行 ID" : "Run ID"}</th><th>${zh ? "业务模块" : "Feature"}</th><th>${zh ? "模型" : "Model"}</th>
        <th>UTC</th><th class="num">${zh ? "步数" : "Steps"}</th><th class="num">${zh ? "峰值输入" : "Peak In"}</th>
        <th class="num">Tokens</th><th class="num">${zh ? "费用" : "Cost"}</th><th>${zh ? "标记" : "Flags"}</th>
      </tr>
    </thead>
    <tbody>${outlierRowsHtml}</tbody>
  </table>`
      : ""
  }

  ${
    callsiteRowsHtml
      ? `<h3>${zh ? `4.${++htmlS4} 代码库 LLM 调用点地图` : `4.${++htmlS4} Codebase LLM Callsite Map`}</h3>
  <table>
    <thead>
      <tr>
        <th>${zh ? "代码位置" : "Callsite"}</th><th>SDK</th><th>${zh ? "模型" : "Model"}</th>
        <th>functionId</th><th class="num">${zh ? "工具" : "Tools"}</th><th>${zh ? "遥测" : "Telemetry"}</th>
      </tr>
    </thead>
    <tbody>${callsiteRowsHtml}</tbody>
  </table>`
      : ""
  }

  ${
    logSourceRowsHtml
      ? `<h3>${zh ? `4.${++htmlS4} 自动发现的工程日志/埋点源` : `4.${++htmlS4} Discovered Log & Telemetry Sources`}</h3>
  <table>
    <thead>
      <tr>
        <th>${zh ? "日志源" : "Source"}</th><th>${zh ? "定义位置" : "Defined At"}</th><th>${zh ? "权限" : "Access"}</th><th>${zh ? "只读导出方式" : "Read-Only Export"}</th>
      </tr>
    </thead>
    <tbody>${logSourceRowsHtml}</tbody>
  </table>`
      : ""
  }

  <footer>
    <span>Generated by <strong>TrimTo</strong></span>
    <span>Local-only analysis · zero telemetry uploaded</span>
  </footer>
</body>
</html>`;
}

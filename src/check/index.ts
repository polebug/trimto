import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { emptyLedgerAggregation } from "../app/audit.js";
import { type PriceCatalog, loadPriceCatalog, resolveModelPrice } from "../core/pricing.js";
import type {
  CodeCallsite,
  CodeCheckFindingDelta,
  CodeCheckModelShift,
  CodeCheckResult,
  CodeCheckVerdict,
  Finding,
} from "../core/types.js";
import { runDetectorsDetailed } from "../detectors/index.js";
import type { ReportLang } from "../report/explain.js";
import { localizeFindingTitle } from "../report/explain.js";
import { scanRepository } from "../scanner/index.js";

const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|py)$/i;
const TEST_OR_FIXTURE_RE =
  /(?:^|\/)(?:__tests__|__mocks__|fixtures?|stories|e2e|test-utils)\/|\.(?:test|spec|stories|d)\.[cm]?[jt]sx?$|_test\.py$|^test_.*\.py$/i;

export type CodeCheckFailLevel = "none" | "high" | "medium" | "any";

export interface RunCodeCheckOptions {
  readonly projectPath: string;
  readonly baseRef?: string;
  readonly includeTests?: boolean;
  readonly priceCatalogPath?: string;
}

interface TouchedFile {
  readonly relPath: string;
  readonly status: string; // M, A, D, R, ??
  readonly oldPath?: string;
}

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function runGitBuffer(cwd: string, args: string[]): Buffer | null {
  try {
    return execFileSync("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function discoverChangedCodeFiles(
  projectRoot: string,
  baseRef: string,
  includeTests: boolean,
): { gitRoot: string; prefix: string; touched: TouchedFile[] } {
  const topRaw = runGit(projectRoot, ["rev-parse", "--show-toplevel"]);
  if (!topRaw) {
    throw new Error(`Not a git repository: ${projectRoot}. Run \`trimto check\` inside a git repo.`);
  }
  const gitRoot = realpathSync(resolve(topRaw.trim()));
  const realProject = realpathSync(projectRoot);
  const relPrefix = relative(gitRoot, realProject).replaceAll("\\", "/");
  const pathFilter = relPrefix && !relPrefix.startsWith("..") ? ["--", relPrefix] : [];

  const diffOut = runGit(gitRoot, ["diff", "--name-status", "--find-renames", baseRef, ...pathFilter]);
  if (diffOut === null) {
    throw new Error(`Unable to diff against git ref "${baseRef}". Verify the ref exists (e.g. HEAD or origin/main).`);
  }

  const byRel = new Map<string, TouchedFile>();
  for (const rawLine of diffOut.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    const status = parts[0] ?? "";
    if (status.startsWith("R") && parts.length >= 3) {
      const oldP = parts[1];
      const newP = parts[2];
      byRel.set(newP, { relPath: newP, status: "R", oldPath: oldP });
    } else if (parts.length >= 2) {
      const p = parts[1];
      byRel.set(p, { relPath: p, status: status.slice(0, 1) });
    }
  }

  // Also include untracked code files in the working tree
  const untrackedOut = runGit(gitRoot, ["ls-files", "--others", "--exclude-standard", ...pathFilter]) ?? "";
  for (const rawLine of untrackedOut.split(/\r?\n/)) {
    const p = rawLine.trim();
    if (p && !byRel.has(p)) {
      byRel.set(p, { relPath: p, status: "??" });
    }
  }

  const touched = Array.from(byRel.values()).filter((t) => {
    const candidate = t.relPath;
    if (!CODE_FILE_RE.test(candidate)) return false;
    if (!includeTests && TEST_OR_FIXTURE_RE.test(candidate)) return false;
    return true;
  });

  touched.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { gitRoot, prefix: relPrefix, touched };
}

function findingFingerprint(f: Finding): string {
  const primaryFile = f.codeRefs[0]?.file ?? "";
  return `${f.rootKey}::${primaryFile}::${f.featureKey}`;
}

function toDelta(f: Finding, status: CodeCheckFindingDelta["status"]): CodeCheckFindingDelta {
  return {
    status,
    rootKey: f.rootKey,
    severity: f.severity,
    featureKey: f.featureKey,
    title: f.title,
    file: f.codeRefs[0]?.file,
    line: f.codeRefs[0]?.line,
    summary: f.remediation.summary,
  };
}

function blendedModelRate(modelId: string, catalog: PriceCatalog): number | null {
  const rule = resolveModelPrice(catalog, modelId);
  if (!rule) return null;
  return rule.inputPerMTok + 0.2 * rule.outputPerMTok;
}

function detectModelShifts(
  beforeCalls: readonly CodeCallsite[],
  afterCalls: readonly CodeCallsite[],
  catalog: PriceCatalog,
): CodeCheckModelShift[] {
  const groupKey = (cs: CodeCallsite) =>
    `${cs.file}::${cs.functionId ?? cs.surface ?? cs.enclosingFunction ?? cs.operation}`;

  const beforeMap = new Map<string, CodeCallsite[]>();
  for (const cs of beforeCalls) {
    const k = groupKey(cs);
    const list = beforeMap.get(k) ?? [];
    list.push(cs);
    beforeMap.set(k, list);
  }
  const afterMap = new Map<string, CodeCallsite[]>();
  for (const cs of afterCalls) {
    const k = groupKey(cs);
    const list = afterMap.get(k) ?? [];
    list.push(cs);
    afterMap.set(k, list);
  }

  const shifts: CodeCheckModelShift[] = [];
  for (const [k, afterList] of afterMap) {
    const beforeList = beforeMap.get(k);
    if (!beforeList) continue;
    const n = Math.min(beforeList.length, afterList.length);
    for (let i = 0; i < n; i++) {
      const b = beforeList[i];
      const a = afterList[i];
      if (!b.modelId || !a.modelId || b.modelId === a.modelId) continue;
      const bRate = blendedModelRate(b.modelId, catalog);
      const aRate = blendedModelRate(a.modelId, catalog);
      let direction: CodeCheckModelShift["direction"] = "changed";
      let costMultiplier: number | null = null;
      if (bRate && aRate && bRate > 0) {
        costMultiplier = Math.round((aRate / bRate) * 100) / 100;
        if (costMultiplier >= 1.15) direction = "pricier";
        else if (costMultiplier <= 0.85) direction = "cheaper";
      }
      shifts.push({
        file: a.file,
        line: a.line,
        featureKey: a.functionId ?? a.surface ?? a.enclosingFunction ?? a.file,
        beforeModel: b.modelId,
        afterModel: a.modelId,
        direction,
        costMultiplier,
      });
    }
  }
  return shifts;
}

export function runCodeCheck(opts: RunCodeCheckOptions): CodeCheckResult {
  const started = performance.now();
  const root = resolve(opts.projectPath);
  const baseRef = opts.baseRef?.trim() || "HEAD";
  const catalog = loadPriceCatalog(opts.priceCatalogPath);

  const { gitRoot, touched } = discoverChangedCodeFiles(root, baseRef, Boolean(opts.includeTests));
  if (touched.length === 0) {
    return {
      schemaVersion: "trimto.check.v1",
      generatedAt: new Date().toISOString(),
      projectPath: root,
      baseRef,
      changedCodeFiles: [],
      verdict: "PASS",
      resolved: [],
      regressions: [],
      unchanged: [],
      modelShifts: [],
      reasons: [`No TS/JS/Python code changes relative to ${baseRef}.`],
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  const tmpBase = mkdtempSync(join(tmpdir(), "trimto-check-"));
  const beforeDir = join(tmpBase, "before");
  const afterDir = join(tmpBase, "after");
  mkdirSync(beforeDir, { recursive: true });
  mkdirSync(afterDir, { recursive: true });

  try {
    for (const t of touched) {
      // Materialize BEFORE blob (if file existed at baseRef)
      if (t.status !== "A" && t.status !== "??") {
        const srcPath = t.oldPath ?? t.relPath;
        const blob = runGitBuffer(gitRoot, ["show", `${baseRef}:${srcPath}`]);
        if (blob !== null) {
          // Place renamed file under its new relPath so before/after fingerprints align cleanly
          const dest = join(beforeDir, t.relPath);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, blob);
        }
      }
      // Materialize AFTER working-tree file (if not deleted)
      if (t.status !== "D") {
        const abs = join(gitRoot, t.relPath);
        if (existsSync(abs)) {
          const dest = join(afterDir, t.relPath);
          mkdirSync(dirname(dest), { recursive: true });
          copyFileSync(abs, dest);
        }
      }
    }

    const emptyLedger = emptyLedgerAggregation();

    const scanBefore = scanRepository(beforeDir, { includeTests: true });
    const scanAfter = scanRepository(afterDir, { includeTests: true });
    const beforeOut = runDetectorsDetailed(scanBefore, emptyLedger, [], catalog, 14);
    const afterOut = runDetectorsDetailed(scanAfter, emptyLedger, [], catalog, 14);
    const beforeFindings = [...beforeOut.findings, ...beforeOut.ledgerHealthIssues];
    const afterFindings = [...afterOut.findings, ...afterOut.ledgerHealthIssues];

    // Group findings by line-insensitive fingerprint
    const beforeBuckets = new Map<string, Finding[]>();
    for (const f of beforeFindings) {
      const fp = findingFingerprint(f);
      const list = beforeBuckets.get(fp) ?? [];
      list.push(f);
      beforeBuckets.set(fp, list);
    }

    const afterBuckets = new Map<string, Finding[]>();
    for (const f of afterFindings) {
      const fp = findingFingerprint(f);
      const list = afterBuckets.get(fp) ?? [];
      list.push(f);
      afterBuckets.set(fp, list);
    }

    const resolved: CodeCheckFindingDelta[] = [];
    const regressions: CodeCheckFindingDelta[] = [];
    const unchanged: CodeCheckFindingDelta[] = [];

    const allKeys = new Set([...beforeBuckets.keys(), ...afterBuckets.keys()]);
    for (const fp of allKeys) {
      const bList = beforeBuckets.get(fp) ?? [];
      const aList = afterBuckets.get(fp) ?? [];
      const common = Math.min(bList.length, aList.length);
      for (let i = 0; i < common; i++) unchanged.push(toDelta(aList[i], "unchanged"));
      for (let i = common; i < bList.length; i++) resolved.push(toDelta(bList[i], "resolved"));
      for (let i = common; i < aList.length; i++) regressions.push(toDelta(aList[i], "new"));
    }

    const sevRank: Record<Finding["severity"], number> = { high: 3, medium: 2, low: 1 };
    const sortDeltas = (arr: CodeCheckFindingDelta[]) =>
      arr.sort((a, b) => sevRank[b.severity] - sevRank[a.severity] || a.rootKey.localeCompare(b.rootKey));
    sortDeltas(resolved);
    sortDeltas(regressions);
    sortDeltas(unchanged);

    const modelShifts = detectModelShifts(scanBefore.callsites, scanAfter.callsites, catalog);

    const highRegs = regressions.filter((r) => r.severity === "high");
    const majorPricier = modelShifts.filter((m) => m.direction === "pricier" && (m.costMultiplier ?? 0) >= 2.0);
    const minorPricier = modelShifts.filter((m) => m.direction === "pricier" && (m.costMultiplier ?? 0) < 2.0);

    let verdict: CodeCheckVerdict = "PASS";
    const reasons: string[] = [];

    if (highRegs.length > 0 || majorPricier.length > 0) {
      verdict = "REGRESSION";
      if (highRegs.length > 0) {
        reasons.push(`Introduced ${highRegs.length} new HIGH-severity LLM cost anti-pattern(s).`);
      }
      if (majorPricier.length > 0) {
        reasons.push(
          `Upgraded ${majorPricier.length} callsite(s) to a >=2x pricier model (${majorPricier.map((m) => `${m.beforeModel} -> ${m.afterModel}`).join(", ")}).`,
        );
      }
    } else if (regressions.length > 0 || minorPricier.length > 0) {
      verdict = "WARN";
      if (regressions.length > 0) {
        reasons.push(`Introduced ${regressions.length} new medium/low LLM cost warning(s).`);
      }
      if (minorPricier.length > 0) {
        reasons.push(`Shifted ${minorPricier.length} callsite(s) to a pricier model.`);
      }
    } else {
      if (resolved.length > 0) {
        reasons.push(`Resolved ${resolved.length} existing LLM cost issue(s) with zero new regressions.`);
      } else {
        reasons.push("No new LLM cost regressions detected across modified files.");
      }
    }

    return {
      schemaVersion: "trimto.check.v1",
      generatedAt: new Date().toISOString(),
      projectPath: root,
      baseRef,
      changedCodeFiles: touched.map((t) => t.relPath),
      verdict,
      resolved,
      regressions,
      unchanged,
      modelShifts,
      reasons,
      elapsedMs: Math.round(performance.now() - started),
    };
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

export function shouldFailCodeCheck(result: CodeCheckResult, failOn: CodeCheckFailLevel): boolean {
  if (failOn === "none") return false;
  const hasPricierMajor = result.modelShifts.some(
    (m) => m.direction === "pricier" && (m.costMultiplier ?? 0) >= 2.0,
  );
  const hasAnyPricier = result.modelShifts.some((m) => m.direction === "pricier");
  if (failOn === "high") {
    return result.regressions.some((r) => r.severity === "high") || hasPricierMajor;
  }
  if (failOn === "medium") {
    return result.regressions.some((r) => r.severity === "high" || r.severity === "medium") || hasAnyPricier;
  }
  return result.regressions.length > 0 || hasAnyPricier;
}

function localizedDeltaTitle(d: CodeCheckFindingDelta, lang: ReportLang): string {
  if (lang !== "zh") return d.title;
  return localizeFindingTitle({ rootKey: d.rootKey, title: d.title } as Finding, lang);
}

export function renderCodeCheckTerminal(res: CodeCheckResult, lang: ReportLang = "en"): string {
  const zh = lang === "zh";
  const lines: string[] = [];
  const badge =
    res.verdict === "PASS"
      ? zh
        ? "通过 PASS"
        : "PASS"
      : res.verdict === "WARN"
        ? zh
          ? "警告 WARN"
          : "WARN"
        : zh
          ? "回归拦截 REGRESSION"
          : "REGRESSION";

  lines.push(`TrimTo Check · [${badge}] vs ${res.baseRef}`);
  lines.push(
    zh
      ? `改动代码文件: ${res.changedCodeFiles.length} · 已消除: ${res.resolved.length} · 新引入: ${res.regressions.length} · 模型变更: ${res.modelShifts.length} · 耗时: ${res.elapsedMs}ms`
      : `Changed files: ${res.changedCodeFiles.length} · Resolved: ${res.resolved.length} · New regressions: ${res.regressions.length} · Model shifts: ${res.modelShifts.length} · ${res.elapsedMs}ms`,
  );

  if (res.regressions.length > 0) {
    lines.push("");
    lines.push(zh ? "NEW REGRESSIONS (新引入成本风险)" : "NEW REGRESSIONS");
    for (const r of res.regressions) {
      const loc = r.file ? `${r.file}${r.line ? `:${r.line}` : ""}` : r.featureKey;
      lines.push(`  ✗ [${r.severity.toUpperCase()}] ${localizedDeltaTitle(r, lang)} (${loc})`);
      lines.push(`    ↳ ${r.summary}`);
    }
  }

  if (res.modelShifts.length > 0) {
    lines.push("");
    lines.push(zh ? "MODEL CHANGES (模型费用变动)" : "MODEL CHANGES");
    for (const m of res.modelShifts) {
      const icon = m.direction === "pricier" ? "▲" : m.direction === "cheaper" ? "▼" : "⇄";
      const mult = m.costMultiplier !== null ? ` (${m.costMultiplier.toFixed(2)}x)` : "";
      lines.push(`  ${icon} ${m.file}:${m.line} · ${m.beforeModel} -> ${m.afterModel}${mult}`);
    }
  }

  if (res.resolved.length > 0) {
    lines.push("");
    lines.push(zh ? "RESOLVED (本次已修复)" : "RESOLVED");
    for (const r of res.resolved) {
      const loc = r.file ? `${r.file}${r.line ? `:${r.line}` : ""}` : r.featureKey;
      lines.push(`  ✔ [${r.severity.toUpperCase()}] ${localizedDeltaTitle(r, lang)} (${loc})`);
    }
  }

  if (res.unchanged.length > 0) {
    lines.push("");
    lines.push(zh ? `UNCHANGED IN TOUCHED FILES (${res.unchanged.length} 项仍存在)` : `UNCHANGED IN TOUCHED FILES (${res.unchanged.length})`);
    for (const u of res.unchanged.slice(0, 8)) {
      const loc = u.file ? `${u.file}${u.line ? `:${u.line}` : ""}` : u.featureKey;
      lines.push(`  · [${u.severity.toUpperCase()}] ${localizedDeltaTitle(u, lang)} (${loc})`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function renderCodeCheckMarkdown(res: CodeCheckResult, lang: ReportLang = "en"): string {
  const zh = lang === "zh";
  const lines: string[] = [];
  const icon = res.verdict === "PASS" ? "✅" : res.verdict === "WARN" ? "⚠️" : "❌";
  lines.push(
    zh
      ? `## ${icon} TrimTo 代码改动成本守卫（对比 \`${res.baseRef}\`）`
      : `## ${icon} TrimTo Code Diff Cost Check (vs \`${res.baseRef}\`)`,
  );
  lines.push("");
  lines.push(
    zh
      ? `- **判定**：\`${res.verdict}\` · 改动文件 **${res.changedCodeFiles.length}** · 已消除 **${res.resolved.length}** · 新引入 **${res.regressions.length}** · 模型变更 **${res.modelShifts.length}**`
      : `- **Verdict**: \`${res.verdict}\` · Changed files: **${res.changedCodeFiles.length}** · Resolved: **${res.resolved.length}** · New regressions: **${res.regressions.length}** · Model shifts: **${res.modelShifts.length}**`,
  );

  if (res.regressions.length > 0) {
    lines.push("");
    lines.push(zh ? "### ❌ 新引入的成本风险" : "### ❌ New Cost Regressions");
    lines.push(zh ? "| 等级 | 问题 | 代码位置 | 修复建议 |" : "| Severity | Finding | Location | Fix |");
    lines.push("|---|---|---|---|");
    for (const r of res.regressions) {
      const loc = r.file ? `\`${r.file}${r.line ? `:${r.line}` : ""}\`` : `\`${r.featureKey}\``;
      lines.push(`| **${r.severity.toUpperCase()}** | ${localizedDeltaTitle(r, lang)} | ${loc} | ${r.summary} |`);
    }
  }

  if (res.modelShifts.length > 0) {
    lines.push("");
    lines.push(zh ? "### ⇄ 模型切换" : "### ⇄ Model Shifts");
    lines.push(zh ? "| 位置 | 改前模型 | 改后模型 | 费率倍数 |" : "| Location | Before | After | Cost Multiplier |");
    lines.push("|---|---|---|---:|");
    for (const m of res.modelShifts) {
      const mult = m.costMultiplier !== null ? `${m.costMultiplier.toFixed(2)}x` : "—";
      lines.push(`| \`${m.file}:${m.line}\` | \`${m.beforeModel}\` | \`${m.afterModel}\` | ${mult} |`);
    }
  }

  if (res.resolved.length > 0) {
    lines.push("");
    lines.push(zh ? "### ✅ 本次已消除的问题" : "### ✅ Resolved Findings");
    for (const r of res.resolved) {
      const loc = r.file ? `\`${r.file}${r.line ? `:${r.line}` : ""}\`` : `\`${r.featureKey}\``;
      lines.push(`- **[${r.severity.toUpperCase()}]** ${localizedDeltaTitle(r, lang)} (${loc})`);
    }
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}

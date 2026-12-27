import { basename } from "node:path";
import type { AuditReport, BenchResult, BucketBreakdown, CompareResult, ReplayResult } from "./types.js";

class RedactionMap {
  private readonly files = new Map<string, string>();
  private readonly features = new Map<string, string>();
  private readonly traces = new Map<string, string>();
  private readonly tools = new Map<string, string>();
  private readonly repoStems: string[];

  constructor(projectPath: string) {
    const base = basename(projectPath.replace(/[\\/]+$/, ""));
    const stems = new Set<string>();
    if (base && base !== "." && base !== "<project>") {
      stems.add(base);
      const clean = base.replace(/[_-]+(s|app|repo|monorepo|prod|dev)$/i, "");
      if (clean.length >= 3) stems.add(clean);
    }
    this.repoStems = Array.from(stems).sort((a, b) => b.length - a.length);
  }

  file(p: string): string {
    const ext = /\.[a-z0-9]+$/i.exec(p)?.[0] ?? "";
    const key = p.replaceAll("\\", "/");
    let v = this.files.get(key);
    if (!v) {
      v = `src/module-${this.files.size + 1}${ext}`;
      this.files.set(key, v);
    }
    return v;
  }

  feature(f: string): string {
    if (!f || f === "unattributed" || f === "all") return f;
    let v = this.features.get(f);
    if (!v) {
      v = `feature-${this.features.size + 1}`;
      this.features.set(f, v);
    }
    return v;
  }

  trace(id: string): string {
    if (!id) return id;
    let v = this.traces.get(id);
    if (!v) {
      v = `run-${this.traces.size + 1}`;
      this.traces.set(id, v);
    }
    return v;
  }

  tool(name: string): string {
    if (!name) return name;
    let v = this.tools.get(name);
    if (!v) {
      v = `tool_${this.tools.size + 1}`;
      this.tools.set(name, v);
    }
    return v;
  }

  scrubText(input: string): string {
    let out = input;
    // Scrub user home paths
    out = out.replace(/\/Users\/[^/\s"'`]+/g, "/Users/<user>");
    out = out.replace(/\/home\/[^/\s"'`]+/g, "/home/<user>");
    out = out.replace(/[A-Z]:\\Users\\[^\\\s"'`]+/g, "C:\\Users\\<user>");
    // Scrub known file paths
    for (const [orig, repl] of this.files) {
      if (orig.length >= 4) out = out.replaceAll(orig, repl);
    }
    // Scrub known feature/function IDs
    for (const [orig, repl] of this.features) {
      if (orig.length >= 3) out = out.replaceAll(orig, repl);
    }
    // Scrub known trace IDs (full first, then 8-char prefix)
    for (const [orig, repl] of this.traces) {
      if (orig.length >= 6) out = out.replaceAll(orig, repl);
    }
    for (const [orig, repl] of this.traces) {
      const short = orig.slice(0, 8);
      if (short.length === 8) out = out.replaceAll(short, repl);
    }
    // Scrub any remaining opaque trace/call/session/UUID identifiers not in Top-10 outlierRuns
    out = out.replace(
      /\b(?:call|trace|sess|session|req|span|tr)[-_][A-Za-z0-9_-]{6,}\b/g,
      (m) => this.trace(m),
    );
    out = out.replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      (m) => this.trace(m),
    );
    // Scrub known tool names
    for (const [orig, repl] of this.tools) {
      if (orig.length >= 4) out = out.replaceAll(orig, repl);
    }
    // Scrub repo stems (case-insensitive)
    for (const stem of this.repoStems) {
      const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`\\b${escaped}\\b`, "gi"), "<project>");
    }
    return out;
  }
}

export function redactAuditReport(report: AuditReport): AuditReport {
  const map = new RedactionMap(report.projectPath);

  // Pre-seed maps so cross-references in prose/evidence scrub identically
  for (const cs of report.scan.callsites) {
    map.file(cs.file);
    if (cs.functionId) map.feature(cs.functionId);
    if (cs.surface) map.feature(cs.surface);
    for (const t of cs.boundToolNames) map.tool(t);
  }
  for (const fKey of Object.keys(report.byFeature)) map.feature(fKey);
  for (const r of report.outlierRuns) {
    map.trace(r.traceId);
    map.feature(r.feature);
    if (r.functionId) map.feature(r.functionId);
  }
  for (const ls of report.scan.logSources) {
    map.file(ls.file);
    for (const qe of ls.queryEntrypoints ?? []) map.file(qe.file);
  }

  const byFeature: Record<string, BucketBreakdown> = {};
  for (const [k, v] of Object.entries(report.byFeature)) {
    byFeature[map.feature(k)] = v;
  }

  const redactFinding = (f: AuditReport["findings"][number]) => ({
    ...f,
    id: map.scrubText(f.id),
    featureKey: map.feature(f.featureKey),
    title: map.scrubText(f.title),
    codeRefs: f.codeRefs.map((ref) => ({
      file: map.file(ref.file),
      line: ref.line,
      symbol: ref.symbol ? map.scrubText(ref.symbol) : undefined,
    })),
    traceEvidenceRefs: f.traceEvidenceRefs.map((r) => map.scrubText(r)),
    remediation: {
      summary: map.scrubText(f.remediation.summary),
      steps: f.remediation.steps.map((s) => map.scrubText(s)),
      codeHint: f.remediation.codeHint ? map.scrubText(f.remediation.codeHint) : undefined,
      benchHint: f.remediation.benchHint ? map.scrubText(f.remediation.benchHint) : undefined,
    },
  });

  return {
    ...report,
    projectPath: "<project>",
    traceSource: report.traceSource
      ? { ...report.traceSource, path: "<traces>" }
      : undefined,
    scan: {
      ...report.scan,
      projectPath: "<project>",
      callsites: report.scan.callsites.map((cs) => ({
        ...cs,
        id: `${map.file(cs.file)}:${cs.line}`,
        file: map.file(cs.file),
        modelRawExpr: undefined,
        enclosingFunction: cs.enclosingFunction ? map.scrubText(cs.enclosingFunction) : undefined,
        surface: cs.surface ? map.feature(cs.surface) : undefined,
        functionId: cs.functionId ? map.feature(cs.functionId) : undefined,
        boundToolNames: cs.boundToolNames.map((t) => map.tool(t)),
        rawSnippet: map.scrubText(cs.rawSnippet),
        prompt: cs.prompt
          ? {
              ...cs.prompt,
              sourceFile: cs.prompt.sourceFile ? map.file(cs.prompt.sourceFile) : undefined,
              volatilePrefixHits: cs.prompt.volatilePrefixHits.map((h) => ({
                ...h,
                snippet: map.scrubText(h.snippet),
              })),
              largeSections: cs.prompt.largeSections.map((s, idx) => ({
                ...s,
                heading: `Section ${idx + 1}`,
              })),
            }
          : undefined,
      })),
      logSources: report.scan.logSources.map((ls) => ({
        ...ls,
        name: map.scrubText(ls.name),
        file: map.file(ls.file),
        queryEntrypoints: ls.queryEntrypoints?.map((qe) => ({
          ...qe,
          file: map.file(qe.file),
          label: map.scrubText(qe.label),
        })),
        exportRecipe: map.scrubText(ls.exportRecipe),
        notes: map.scrubText(ls.notes),
      })),
      toolHandlersWithUnboundedOutput: report.scan.toolHandlersWithUnboundedOutput.map((t) => ({
        ...t,
        file: map.file(t.file),
        toolName: map.tool(t.toolName),
        reason: map.scrubText(t.reason),
      })),
    },
    byFeature,
    outlierRuns: report.outlierRuns.map((r) => ({
      ...r,
      traceId: map.trace(r.traceId),
      feature: map.feature(r.feature),
      functionId: r.functionId ? map.feature(r.functionId) : undefined,
    })),
    ledgerHealth: report.ledgerHealth
      ? {
          ...report.ledgerHealth,
          issues: report.ledgerHealth.issues.map(redactFinding),
        }
      : undefined,
    findings: report.findings.map(redactFinding),
    verifications: report.verifications?.map((v) => redactBenchWithMap(v, map)),
    replays: report.replays?.map((r) => redactReplayWithMap(r, map)),
  };
}

function redactBenchWithMap(result: BenchResult, map: RedactionMap): BenchResult {
  const feat = map.feature(result.feature);
  const fnId = result.functionId ? map.feature(result.functionId) : undefined;
  const caseMap = new Map<string, string>();
  const mapCase = (id: string) => {
    let v = caseMap.get(id);
    if (!v) {
      v = `case-${caseMap.size + 1}`;
      caseMap.set(id, v);
    }
    return v;
  };
  for (const o of result.baseline.outcomes) mapCase(o.caseId);

  const redactSummary = (s: BenchResult["baseline"]): BenchResult["baseline"] => ({
    ...s,
    description: s.description ? map.scrubText(s.description) : undefined,
    outcomes: s.outcomes.map((o) => ({
      ...o,
      caseId: mapCase(o.caseId),
      failedAssertions: o.failedAssertions.map((a) => map.scrubText(a)),
      error: o.error ? map.scrubText(o.error) : undefined,
      outputPreview: undefined,
    })),
  });

  return {
    ...result,
    projectPath: "<project>",
    feature: feat,
    functionId: fnId,
    title: result.title ? map.scrubText(result.title) : undefined,
    calibration: result.calibration
      ? {
          ...result.calibration,
          anchorBasis: result.calibration.anchorBasis
            ? map.scrubText(result.calibration.anchorBasis)
            : undefined,
        }
      : undefined,
    baseline: redactSummary(result.baseline),
    candidates: result.candidates.map(redactSummary),
    verdicts: result.verdicts.map((v) => ({
      ...v,
      reasons: v.reasons.map((r) => {
        let out = map.scrubText(r);
        for (const [orig, repl] of caseMap) out = out.replaceAll(orig, repl);
        return out;
      }),
    })),
  };
}

export function redactBenchResult(result: BenchResult): BenchResult {
  return redactBenchWithMap(result, new RedactionMap(result.projectPath));
}

function redactReplayWithMap(result: ReplayResult, map: RedactionMap): ReplayResult {
  const feat = map.feature(result.feature);
  const fnId = result.functionId ? map.feature(result.functionId) : undefined;
  return {
    ...result,
    projectPath: "<project>",
    traceSourcePath: "<traces>",
    feature: feat,
    functionId: fnId,
    title: result.title ? map.scrubText(result.title) : undefined,
    baseline: {
      ...result.baseline,
      description: result.baseline.description ? map.scrubText(result.baseline.description) : undefined,
    },
    candidates: result.candidates.map((c) => ({
      ...c,
      description: c.description ? map.scrubText(c.description) : undefined,
    })),
    verdicts: result.verdicts.map((v) => ({
      ...v,
      reasons: v.reasons.map((r) => map.scrubText(r)),
    })),
  };
}

export function redactReplayResult(result: ReplayResult): ReplayResult {
  return redactReplayWithMap(result, new RedactionMap(result.projectPath));
}

export function redactCompareResult(result: CompareResult): CompareResult {
  const map = new RedactionMap("<project>");
  for (const row of result.byFeature) map.feature(row.feature);
  if (result.featureFilter) map.feature(result.featureFilter);
  return {
    ...result,
    beforeSource: "<before-traces>",
    afterSource: "<after-traces>",
    featureFilter: result.featureFilter ? map.feature(result.featureFilter) : undefined,
    expectedSourceLabel: result.expectedSourceLabel ? map.scrubText(result.expectedSourceLabel) : undefined,
    byFeature: result.byFeature.map((row) => ({
      ...row,
      feature: map.feature(row.feature),
    })),
    reasons: result.reasons.map((r) => map.scrubText(r)),
  };
}

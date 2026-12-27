import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildLedger, emptyBreakdown } from "../core/ledger.js";
import { recalibrateBenchResultWithLedger } from "../core/calibration.js";
import { loadPriceCatalog } from "../core/pricing.js";
import { redactAuditReport } from "../core/redact.js";
import type { AuditReport, BenchResult, ReplayResult, RepoScanResult } from "../core/types.js";
import { runDetectors } from "../detectors/index.js";
import { scanRepository } from "../scanner/index.js";
import { loadTraces, loadTracesFromText } from "../traces/index.js";

export interface RunAuditOptions {
  readonly projectPath: string;
  readonly scan?: RepoScanResult;
  readonly tracesPath?: string;
  readonly tracesText?: string;
  readonly benchPaths?: string[];
  readonly replayPaths?: string[];
  readonly windowDays?: number;
  readonly priceCatalogPath?: string;
  readonly share?: boolean;
  readonly includeTests?: boolean;
}

export function loadBenchResults(paths: string[]): BenchResult[] {
  const results: BenchResult[] = [];
  const seenRunIds = new Set<string>();
  const tryLoadFile = (filePath: string) => {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<BenchResult>;
      if (parsed && parsed.schemaVersion === "trimto.bench.v2" && parsed.runId && !seenRunIds.has(parsed.runId)) {
        seenRunIds.add(parsed.runId);
        results.push(parsed as BenchResult);
      }
    } catch {
      // Ignore malformed/non-bench JSON files
    }
  };

  for (const raw of paths) {
    const abs = resolve(raw);
    if (!existsSync(abs)) continue;
    const st = statSync(abs);
    if (st.isFile()) {
      tryLoadFile(abs);
    } else if (st.isDirectory()) {
      const direct = join(abs, "result.json");
      if (existsSync(direct)) {
        tryLoadFile(direct);
      } else {
        for (const ent of readdirSync(abs, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            const nested = join(abs, ent.name, "result.json");
            if (existsSync(nested)) tryLoadFile(nested);
          } else if (ent.isFile() && ent.name.endsWith(".json")) {
            tryLoadFile(join(abs, ent.name));
          }
        }
      }
    }
  }
  return results.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
}

export function loadReplayResults(paths: string[]): ReplayResult[] {
  const results: ReplayResult[] = [];
  const seenRunIds = new Set<string>();
  const tryLoadFile = (filePath: string) => {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ReplayResult>;
      if (parsed && parsed.schemaVersion === "trimto.replay.v1" && parsed.runId && !seenRunIds.has(parsed.runId)) {
        seenRunIds.add(parsed.runId);
        results.push(parsed as ReplayResult);
      }
    } catch {
      // Ignore malformed/non-replay JSON files
    }
  };

  for (const raw of paths) {
    const abs = resolve(raw);
    if (!existsSync(abs)) continue;
    const st = statSync(abs);
    if (st.isFile()) {
      tryLoadFile(abs);
    } else if (st.isDirectory()) {
      const direct = join(abs, "result.json");
      if (existsSync(direct)) {
        tryLoadFile(direct);
      } else {
        for (const ent of readdirSync(abs, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            const nested = join(abs, ent.name, "result.json");
            if (existsSync(nested)) tryLoadFile(nested);
          } else if (ent.isFile() && ent.name.endsWith(".json")) {
            tryLoadFile(join(abs, ent.name));
          }
        }
      }
    }
  }
  return results.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
}

export function runAudit(opts: RunAuditOptions): AuditReport {
  const root = resolve(opts.projectPath);
  const catalog = loadPriceCatalog(opts.priceCatalogPath);
  const scan = opts.scan ?? scanRepository(root, { includeTests: opts.includeTests });
  const verifications = opts.benchPaths && opts.benchPaths.length > 0 ? loadBenchResults(opts.benchPaths) : undefined;
  const replays = opts.replayPaths && opts.replayPaths.length > 0 ? loadReplayResults(opts.replayPaths) : undefined;

  let report: AuditReport;
  const hasTracesText = typeof opts.tracesText === "string" && opts.tracesText.trim().length > 0;
  if (opts.tracesPath || hasTracesText) {
    const traces = opts.tracesPath
      ? loadTraces(opts.tracesPath, catalog, { windowDays: opts.windowDays })
      : loadTracesFromText(opts.tracesText!, catalog, {
          windowDays: opts.windowDays,
          sourceLabel: "<pasted-logs>",
        });
    const ledger = buildLedger(traces.llmEvents, catalog);
    const findings = runDetectors(scan, ledger, traces.toolEvents, catalog, traces.windowDays);
    const calibratedVerifications = verifications?.map((v) =>
      recalibrateBenchResultWithLedger(v, ledger, traces.toolEvents, findings, traces.windowDays),
    );

    report = {
      schemaVersion: "trimto.audit.v2",
      generatedAt: new Date().toISOString(),
      projectPath: root,
      mode: "full",
      windowDays: traces.windowDays,
      traceSource: {
        path: traces.sourcePath,
        format: traces.format,
        eventsLoaded: traces.llmEvents.length,
        toolEventsLoaded: traces.toolEvents.length,
        skippedRows: traces.skippedRows,
      },
      scan,
      overall: ledger.overall,
      byFeature: ledger.byFeature,
      byModel: ledger.byModel,
      outlierRuns: ledger.outlierRuns,
      findings,
      ...(calibratedVerifications && calibratedVerifications.length > 0
        ? { verifications: calibratedVerifications }
        : {}),
      ...(replays && replays.length > 0 ? { replays } : {}),
    };
  } else {
    const emptyLedger = {
      pricedEvents: [],
      overall: emptyBreakdown(),
      byFeature: {},
      byModel: {},
      outlierRuns: [],
    };
    const windowDays = opts.windowDays ?? 14;
    const findings = runDetectors(scan, emptyLedger, [], catalog, windowDays);

    report = {
      schemaVersion: "trimto.audit.v2",
      generatedAt: new Date().toISOString(),
      projectPath: root,
      mode: "static_only",
      windowDays,
      scan,
      overall: emptyLedger.overall,
      byFeature: {},
      byModel: {},
      outlierRuns: [],
      findings,
      ...(verifications && verifications.length > 0 ? { verifications } : {}),
      ...(replays && replays.length > 0 ? { replays } : {}),
    };
  }

  return opts.share ? redactAuditReport(report) : report;
}

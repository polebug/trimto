import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadPriceCatalog } from "../core/pricing.js";
import { redactReplayResult } from "../core/redact.js";
import type { ReplayConfig, ReplayResult } from "../core/types.js";
import type { ReportLang } from "../report/explain.js";
import { exportHtmlToPdf } from "../report/pdf.js";
import { renderReplayHtml, renderReplayMarkdown } from "../report/render-replay.js";
import { loadTraces, loadTracesFromText } from "../traces/index.js";
import { simulateMultiDayReplay } from "./simulator.js";

export interface RunReplayOptions {
  readonly projectPath: string;
  readonly tracesPath?: string;
  readonly tracesText?: string;
  readonly config: ReplayConfig;
  readonly windowDays?: number;
  readonly priceCatalogPath?: string;
  readonly outDir?: string;
  readonly lang?: ReportLang;
  readonly noPdf?: boolean;
  readonly share?: boolean;
}

export interface RunReplayArtifacts {
  readonly result: ReplayResult;
  readonly runDir?: string;
  readonly pdfPath?: string;
  readonly mdPath?: string;
}

export function runReplay(opts: RunReplayOptions): RunReplayArtifacts {
  const catalog = loadPriceCatalog(opts.priceCatalogPath);
  const loaded = opts.tracesPath
    ? loadTraces(opts.tracesPath, catalog, { windowDays: opts.windowDays })
    : opts.tracesText
      ? loadTracesFromText(opts.tracesText, catalog, {
          windowDays: opts.windowDays,
          sourceLabel: "<pasted-logs>",
        })
      : null;

  if (!loaded || loaded.llmEvents.length === 0) {
    throw new Error("trimto replay requires runtime traces with at least one LLM event (--traces <file>).");
  }

  const ts = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
  const runId = `replay-${ts}-${randomBytes(2).toString("hex")}`;

  let result = simulateMultiDayReplay({
    events: loaded.llmEvents,
    config: opts.config,
    catalog,
    projectPath: opts.projectPath,
    traceSourcePath: loaded.sourcePath,
    runId,
  });

  if (opts.share) result = redactReplayResult(result);

  if (!opts.outDir) return { result };

  const lang = opts.lang ?? "en";
  const runDir = join(resolve(opts.outDir), runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "result.json"), JSON.stringify(result, null, 2), "utf8");
  const mdPath = join(runDir, "report.md");
  writeFileSync(mdPath, renderReplayMarkdown(result, lang), "utf8");
  const html = renderReplayHtml(result, lang);
  writeFileSync(join(runDir, "report.html"), html, "utf8");

  let pdfPath: string | undefined;
  if (!opts.noPdf) {
    pdfPath = exportHtmlToPdf(html, join(runDir, "report.pdf")).outPath;
  }

  return { result, runDir, pdfPath, mdPath };
}

export { loadReplayConfig, scaffoldReplayConfig } from "./config.js";
export { simulateMultiDayReplay } from "./simulator.js";

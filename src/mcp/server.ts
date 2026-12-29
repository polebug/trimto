import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as readline from "node:readline";
import { runAudit } from "../app/audit.js";
import { loadBenchConfig } from "../bench/config.js";
import { runBench } from "../bench/orchestrator.js";
import { runCodeCheck } from "../check/index.js";
import { runCompare } from "../compare/index.js";
import { buildProductionCalibrationFromLedger } from "../core/calibration.js";
import { buildLedger } from "../core/ledger.js";
import { loadPriceCatalog } from "../core/pricing.js";
import { ensureTrimtoDir } from "../core/trimto-dir.js";
import { loadReplayConfig, runReplay } from "../replay/index.js";
import { exportHtmlToPdf } from "../report/pdf.js";
import { renderAuditHtml, renderAuditMarkdown } from "../report/render-audit.js";
import { renderCompareHtml, renderCompareMarkdown } from "../report/render-compare.js";
import { loadProjectRuleConfig } from "../rules/loader.js";
import { scanRepository } from "../scanner/index.js";
import { loadTraces } from "../traces/index.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "scan_repo",
    description:
      "Steps 1-3 of every TrimTo audit: statically scan an AI engineering repository (TypeScript/JS & Python) to (1) inventory LLM SDK callsites, (2) detect existing runtime log/telemetry sinks, and (3) locate query/access entrypoints (DB clients, SDK init files, query scripts, env var names in .env.example — never reading .env secrets). Always call this FIRST, then ask the user for authorization before running audit_with_traces.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative path to the target repository (defaults to cwd)." },
      },
    },
  },
  {
    name: "discover_log_sources",
    description:
      "List all detected LLM telemetry/log sources in a repository (database usage tables, OpenTelemetry, Langfuse, PostHog, Helicone, local trace files) along with their located query entrypoints and read-only, prompt-free export recipes. Always ask the user for explicit authorization before executing any remote/database export.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the target repository." },
      },
    },
  },
  {
    name: "audit_with_traces",
    description:
      "Step 4b of a TrimTo audit (call AFTER scan_repo and the user log-authorization handshake): run a full Code × Runtime Log audit using either tracesPath (file exported after user approval or supplied by user) or tracesText (raw CSV/JSONL/OTel log text pasted by user), OR omit both for code-only static analysis when the user declined log access and provided no logs.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the target repository." },
        tracesPath: { type: "string", description: "Optional path to exported JSONL, CSV, OTel, Langfuse, or PostHog trace file." },
        tracesText: { type: "string", description: "Optional raw log text (CSV, JSONL, OTel JSON) pasted directly by the user when declining direct DB/API access." },
        benchPaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional paths to completed trimto bench result.json files or runs directories to merge into one unified final report.",
        },
        replayPaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional paths to completed trimto replay result.json files or replays directories (multi-day chronological cost replay) to merge into one unified final report.",
        },
        windowDays: { type: "number", description: "Rolling lookback window in days (default: inferred from traces or 14)." },
        lang: { type: "string", enum: ["en", "zh"], description: "Report language (default: en)." },
        outPath: { type: "string", description: "Optional output path (.pdf, .md, .html, or .json). Defaults to <path>/.trimto/reports/audit-<ts>.pdf (or final-<ts>.pdf when replay/bench attached)." },
        noPdf: { type: "boolean", description: "Skip automatic PDF export (default: false — PDF is written automatically)." },
        share: { type: "boolean", description: "Redact private repo/file/feature identifiers for public sharing." },
      },
      required: ["path"],
    },
  },
  {
    name: "inspect_callsite",
    description:
      "Inspect a specific LLM callsite (`file` and `line`) with surrounding source context, resolved model/prompt/tool/telemetry metadata, and matched findings to guide deep semantic code optimization.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the target repository." },
        file: { type: "string", description: "Repo-relative path to the source file." },
        line: { type: "number", description: "1-indexed line number of the LLM callsite." },
      },
      required: ["path", "file", "line"],
    },
  },
  {
    name: "run_replay",
    description:
      "Gate 1 verification ($0 LLM cost): replay 3-7 days of timestamped session traces through TrimTo's stateful Prefix-Cache + TTL simulator to prove whether a cache/compaction/window/TTL/step-cap/routing policy actually reduces $/day or causes a warm-prefix eviction regression. Self-calibrates Baseline against actual cost_usd.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the target repository." },
        tracesPath: { type: "string", description: "Path to 3-7 day timestamped runtime traces (CSV/JSONL/OTel/Langfuse/PostHog)." },
        tracesText: { type: "string", description: "Optional raw trace text instead of tracesPath." },
        configPath: { type: "string", description: "Path to trimto-replay.yaml (defaults to <path>/trimto-replay.yaml)." },
        outDir: { type: "string", description: "Optional output directory (defaults to <path>/.trimto/replays)." },
      },
      required: ["path"],
    },
  },
  {
    name: "run_bench",
    description:
      "Execute an isolated Replay A/B cost-vs-quality benchmark defined in trimto.yaml and return a 4-tier verdict (IMPROVED, NEUTRAL_OR_TRADEOFF, REGRESSED, INCOMPLETE) with critical-case hard veto and optional trace-anchored monthly savings calibration.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the target repository." },
        configPath: { type: "string", description: "Path to trimto.yaml (defaults to <path>/trimto.yaml)." },
        tracesPath: { type: "string", description: "Optional runtime trace file to anchor monthly savings to real production spend, eligible share & cache hit rate." },
        outDir: { type: "string", description: "Optional output directory for bench artifacts." },
      },
      required: ["path"],
    },
  },
  {
    name: "check_code_diff",
    description:
      "Fast pre-merge AST regression guard (~2s, $0): compare modified TS/JS/Python files against a git base ref (default HEAD, or origin/main) to verify that target LLM cost issues were resolved and no new cache killers, pricier model upgrades, unbounded loops, or telemetry blind spots were introduced.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the target git repository." },
        baseRef: { type: "string", description: "Git base ref to diff against (default: HEAD; use origin/main for PR diffs)." },
        includeTests: { type: "boolean", description: "Include test/spec files in check (default: false)." },
      },
      required: ["path"],
    },
  },
  {
    name: "compare_traces",
    description:
      "Post-deploy Before vs After production bill verification ($0 LLM cost): normalize for traffic volume & feature mix-shift (Laspeyres $/1k calls), monitor cache hit rate, steps/run, error rate, and p95 latency, compare against pre-deploy replay/bench expectations, and return SAVINGS_REALIZED, BELOW_EXPECTATION, NO_CHANGE, PROD_REGRESSION, or INSUFFICIENT_DATA.",
    inputSchema: {
      type: "object",
      properties: {
        beforePath: { type: "string", description: "Path to pre-deploy runtime trace file." },
        afterPath: { type: "string", description: "Path to post-deploy runtime trace file." },
        tracesPath: { type: "string", description: "Alternative: path to one continuous trace file split at splitAt." },
        splitAt: { type: "string", description: "ISO-8601 deploy timestamp (or epoch ms) used with tracesPath." },
        featureFilter: { type: "string", description: "Optional functionId / feature filter." },
        expectPath: { type: "string", description: "Optional pre-deploy replay or bench result.json path for expected vs actual comparison." },
        expectedDeltaPct: { type: "number", description: "Optional explicit expected unit-cost delta % (negative = savings)." },
        minCalls: { type: "number", description: "Minimum calls per window for confidence gate (default: 200)." },
        minHours: { type: "number", description: "Minimum hours per window for confidence gate (default: 6)." },
        path: { type: "string", description: "Optional target repository path for default .trimto/reports PDF output." },
        lang: { type: "string", enum: ["en", "zh"], description: "Output report language (default: en)." },
        outPath: { type: "string", description: "Optional output path (.pdf, .md, .html, or .json). Defaults to .trimto/reports/compare-<ts>.pdf." },
        noPdf: { type: "boolean", description: "Skip automatic PDF export (default: false)." },
        share: { type: "boolean", description: "Redact private feature names and source paths." },
      },
    },
  },
];

export async function handleMcpRequest(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
  if (req.method === "notifications/initialized") return null;

  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id ?? null, result });
  const err = (code: number, message: string) => ({
    jsonrpc: "2.0",
    id: req.id ?? null,
    error: { code, message },
  });

  if (req.method === "ping") return ok({});

  if (req.method === "initialize") {
    return ok({
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "trimto", version: "0.1.3" },
    });
  }

  if (req.method === "tools/list") {
    return ok({ tools: TOOLS });
  }

  if (req.method === "tools/call") {
    const params = req.params ?? {};
    const toolName = String(params.name ?? "");
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    try {
      const payload = await executeMcpTool(toolName, args);
      return ok({
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      });
    } catch (e) {
      return ok({
        isError: true,
        content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
      });
    }
  }

  return err(-32601, `Method not found: ${req.method}`);
}

async function executeMcpTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
  const repoPath = resolve(typeof args.path === "string" && args.path ? args.path : process.cwd());

  if (toolName === "scan_repo") {
    const scan = scanRepository(repoPath);
    const hasLogSources = scan.logSources.length > 0;
    return {
      projectPath: scan.projectPath,
      filesScanned: scan.filesScanned,
      callsiteCount: scan.callsites.length,
      telemetryCoverage: {
        instrumented: scan.callsites.filter((c) => c.hasTelemetry).length,
        total: scan.callsites.length,
      },
      nextAction: hasLogSources
        ? "ASK_USER_FOR_LOG_ACCESS"
        : "ASK_USER_FOR_TRACES_OR_STATIC_FALLBACK",
      guidance: hasLogSources
        ? `Discovered ${scan.logSources.length} runtime log/telemetry source(s) and their query entrypoints. STOP and ask the user for explicit authorization to query read-only numeric usage data via those entrypoints. If approved, export and call audit_with_traces(tracesPath). If declined, ask whether the user prefers to (a) provide a local log file or paste raw log text (pass tracesPath or tracesText for combined Code + Log analysis) or (b) run code-only static analysis (call audit_with_traces without traces).`
        : "No built-in log/telemetry sinks detected in code. Ask the user if they want to provide an exported usage file or paste raw log text (CSV/JSONL/OTel) for combined Code + Log analysis; if not, proceed with code-only static analysis (audit_with_traces without traces).",
      logSources: scan.logSources,
      callsites: scan.callsites.map((c) => ({
        file: c.file,
        line: c.line,
        sdk: c.sdk,
        operation: c.operation,
        modelId: c.modelId,
        functionId: c.functionId,
        surface: c.surface,
        boundToolCount: c.boundToolCount,
        usesDeferredTools: c.usesDeferredTools || c.usesCodeMode,
        hasTelemetry: c.hasTelemetry,
        hasCacheControl: c.hasCacheControl,
        reasoningEffort: c.reasoningEffort,
        maxSteps: c.maxSteps,
      })),
    };
  }

  if (toolName === "discover_log_sources") {
    const scan = scanRepository(repoPath);
    return {
      projectPath: scan.projectPath,
      permissionReminder:
        "Never read .env secrets or query remote databases without explicit user approval. Show the user the exact read-only export recipe below and ask permission first.",
      logSources: scan.logSources,
    };
  }

  if (toolName === "audit_with_traces") {
    const lang = args.lang === "zh" ? "zh" : "en";
    const benchPaths = Array.isArray(args.benchPaths)
      ? args.benchPaths.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : undefined;
    const replayPaths = Array.isArray(args.replayPaths)
      ? args.replayPaths.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : undefined;
    const ruleConfig = await loadProjectRuleConfig(repoPath);
    const report = runAudit({
      projectPath: repoPath,
      tracesPath: typeof args.tracesPath === "string" ? args.tracesPath : undefined,
      tracesText: typeof args.tracesText === "string" ? args.tracesText : undefined,
      benchPaths,
      replayPaths,
      windowDays: typeof args.windowDays === "number" ? args.windowDays : undefined,
      share: Boolean(args.share),
      customRules: ruleConfig.customRules,
      disabledRuleIds: ruleConfig.disabledRuleIds,
    });

    let exportedPath: string | undefined;
    const explicitOut = typeof args.outPath === "string" && args.outPath.trim() ? resolve(args.outPath.trim()) : undefined;
    const shouldWriteDefaultPdf = !explicitOut && !args.noPdf;
    const stamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
    const hasMerged = (replayPaths?.length ?? 0) > 0 || (benchPaths?.length ?? 0) > 0;
    const targetOut =
      explicitOut ??
      (shouldWriteDefaultPdf
        ? join(ensureTrimtoDir(repoPath, "reports"), `${hasMerged ? "final" : "audit"}-${stamp}.pdf`)
        : undefined);

    if (targetOut) {
      if (targetOut.endsWith(".pdf")) {
        exportedPath = exportHtmlToPdf(renderAuditHtml(report, { lang, share: Boolean(args.share) }), targetOut).outPath;
      } else if (targetOut.endsWith(".md")) {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        const { dirname } = await import("node:path");
        mkdirSync(dirname(targetOut), { recursive: true });
        writeFileSync(targetOut, renderAuditMarkdown(report, { lang, share: Boolean(args.share) }), "utf8");
        exportedPath = targetOut;
      } else if (targetOut.endsWith(".html")) {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        const { dirname } = await import("node:path");
        mkdirSync(dirname(targetOut), { recursive: true });
        writeFileSync(targetOut, renderAuditHtml(report, { lang, share: Boolean(args.share) }), "utf8");
        exportedPath = targetOut;
      }
    }

    return {
      mode: report.mode,
      windowDays: report.windowDays,
      overall: report.overall,
      topFeatures: Object.entries(report.byFeature).slice(0, 15),
      findings: report.findings,
      logSources: report.scan.logSources,
      exportedPath,
    };
  }

  if (toolName === "inspect_callsite") {
    const relFile = String(args.file ?? "");
    const targetLine = Number(args.line ?? 1);
    const report = runAudit({ projectPath: repoPath });
    const matched = report.scan.callsites.find(
      (c) => c.file === relFile && Math.abs(c.line - targetLine) <= 3,
    );
    const absFile = resolve(repoPath, relFile);
    let excerpt = "";
    try {
      const lines = readFileSync(absFile, "utf8").split(/\r?\n/);
      const start = Math.max(0, targetLine - 16);
      const end = Math.min(lines.length, targetLine + 20);
      excerpt = lines
        .slice(start, end)
        .map((l, idx) => `${String(start + idx + 1).padStart(4, " ")} | ${l}`)
        .join("\n");
    } catch {
      excerpt = "(file unreadable)";
    }
    const relatedFindings = report.findings.filter((f) =>
      f.codeRefs.some((r) => r.file === relFile && Math.abs(r.line - targetLine) <= 10),
    );
    return {
      callsite: matched ?? null,
      sourceExcerpt: excerpt,
      relatedFindings,
    };
  }

  if (toolName === "run_replay") {
    const configPath = resolve(
      typeof args.configPath === "string" && args.configPath
        ? args.configPath
        : resolve(repoPath, "trimto-replay.yaml"),
    );
    const config = loadReplayConfig(configPath);
    const outDir =
      typeof args.outDir === "string" && args.outDir
        ? resolve(args.outDir)
        : ensureTrimtoDir(repoPath, "replays");
    const artifacts = runReplay({
      projectPath: repoPath,
      tracesPath: typeof args.tracesPath === "string" ? args.tracesPath : undefined,
      tracesText: typeof args.tracesText === "string" ? args.tracesText : undefined,
      config,
      outDir,
    });
    return {
      runId: artifacts.result.runId,
      capability: artifacts.result.capability,
      daysCovered: artifacts.result.daysCovered,
      eventsReplayed: artifacts.result.eventsReplayed,
      sessionsReplayed: artifacts.result.sessionsReplayed,
      baselineFitErrorPct: artifacts.result.baselineFitErrorPct,
      baselineDailyUsd: artifacts.result.baseline.dailyCostMicroUsd / 1e6,
      verdicts: artifacts.result.verdicts,
      pdfPath: artifacts.pdfPath,
      mdPath: artifacts.mdPath,
    };
  }

  if (toolName === "run_bench") {
    const configPath = resolve(
      typeof args.configPath === "string" && args.configPath ? args.configPath : resolve(repoPath, "trimto.yaml"),
    );
    const { config, cases } = loadBenchConfig(configPath);
    let calibrationOverride = config.calibration;
    if (typeof args.tracesPath === "string" && args.tracesPath.trim()) {
      const catalog = loadPriceCatalog();
      const loaded = loadTraces(args.tracesPath.trim(), catalog);
      const ledger = buildLedger(loaded.llmEvents, catalog);
      calibrationOverride =
        buildProductionCalibrationFromLedger({
          feature: config.feature,
          functionId: config.functionId,
          targetRootKey: config.targetRootKey,
          ledger,
          toolEvents: loaded.toolEvents,
          windowDays: loaded.windowDays,
          volumeUnit: config.volumeUnit,
        }) ?? calibrationOverride;
    }
    const outDir =
      typeof args.outDir === "string" && args.outDir
        ? resolve(args.outDir)
        : ensureTrimtoDir(repoPath, "runs");
    const artifacts = await runBench({ projectPath: repoPath, config, cases, calibrationOverride, outDir });
    return {
      runId: artifacts.result.runId,
      budgetTripped: artifacts.result.budgetTripped,
      calibration: artifacts.result.calibration,
      verdicts: artifacts.result.verdicts,
      pdfPath: artifacts.pdfPath,
      mdPath: artifacts.mdPath,
    };
  }

  if (toolName === "check_code_diff") {
    return runCodeCheck({
      projectPath: repoPath,
      baseRef: typeof args.baseRef === "string" && args.baseRef ? args.baseRef : "HEAD",
      includeTests: Boolean(args.includeTests),
    });
  }

  if (toolName === "compare_traces") {
    const lang = args.lang === "zh" ? "zh" : "en";
    const share = Boolean(args.share);
    const res = runCompare({
      beforePath: typeof args.beforePath === "string" ? args.beforePath : undefined,
      afterPath: typeof args.afterPath === "string" ? args.afterPath : undefined,
      tracesPath: typeof args.tracesPath === "string" ? args.tracesPath : undefined,
      splitAt: typeof args.splitAt === "string" || typeof args.splitAt === "number" ? args.splitAt : undefined,
      featureFilter: typeof args.featureFilter === "string" ? args.featureFilter : undefined,
      expectPath: typeof args.expectPath === "string" ? args.expectPath : undefined,
      expectedDeltaPct: typeof args.expectedDeltaPct === "number" ? args.expectedDeltaPct : undefined,
      minCalls: typeof args.minCalls === "number" ? args.minCalls : undefined,
      minHours: typeof args.minHours === "number" ? args.minHours : undefined,
      share,
    });
    let exportedPath: string | undefined;
    const explicitOut = typeof args.outPath === "string" && args.outPath.trim() ? resolve(args.outPath.trim()) : undefined;
    const shouldWriteDefaultPdf = !explicitOut && !args.noPdf;
    const stamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
    const targetOut =
      explicitOut ??
      (shouldWriteDefaultPdf
        ? join(ensureTrimtoDir(repoPath, "reports"), `compare-${stamp}.pdf`)
        : undefined);
    if (targetOut) {
      if (targetOut.endsWith(".pdf")) {
        exportedPath = exportHtmlToPdf(renderCompareHtml(res, { lang, share }), targetOut).outPath;
      } else if (targetOut.endsWith(".md")) {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        const { dirname } = await import("node:path");
        mkdirSync(dirname(targetOut), { recursive: true });
        writeFileSync(targetOut, renderCompareMarkdown(res, lang), "utf8");
        exportedPath = targetOut;
      } else if (targetOut.endsWith(".html")) {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        const { dirname } = await import("node:path");
        mkdirSync(dirname(targetOut), { recursive: true });
        writeFileSync(targetOut, renderCompareHtml(res, { lang, share }), "utf8");
        exportedPath = targetOut;
      }
    }
    return { ...res, exportedPath };
  }

  throw new Error(`Unknown tool: ${toolName}`);
}

export function startMcpServer(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const resp = await handleMcpRequest(req);
      if (resp) {
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
    } catch (e) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: e instanceof Error ? e.message : "Parse error" },
        })}\n`,
      );
    }
  });
}

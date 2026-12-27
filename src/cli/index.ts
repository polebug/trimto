#!/usr/bin/env node
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { runAudit } from "../app/audit.js";
import {
  type CodeCheckFailLevel,
  renderCodeCheckMarkdown,
  renderCodeCheckTerminal,
  runCodeCheck,
  shouldFailCodeCheck,
} from "../check/index.js";
import { runCompare } from "../compare/index.js";
import { buildProductionCalibrationFromLedger } from "../core/calibration.js";
import { buildLedger } from "../core/ledger.js";
import { loadPriceCatalog } from "../core/pricing.js";
import type { RepoScanResult } from "../core/types.js";
import { loadTraces } from "../traces/index.js";
import { loadBenchConfig, scaffoldBenchConfig } from "../bench/config.js";
import { runBench } from "../bench/orchestrator.js";
import { runBuiltInDemo } from "../demo/index.js";
import { startMcpServer } from "../mcp/server.js";
import { loadReplayConfig, runReplay, scaffoldReplayConfig } from "../replay/index.js";
import type { ReportLang } from "../report/explain.js";
import { exportHtmlToPdf } from "../report/pdf.js";
import { renderAuditHtml, renderAuditMarkdown } from "../report/render-audit.js";
import { renderBenchHtml, renderBenchMarkdown } from "../report/render-bench.js";
import {
  renderCompareHtml,
  renderCompareMarkdown,
  renderCompareTerminal,
} from "../report/render-compare.js";
import { renderReplayHtml, renderReplayMarkdown } from "../report/render-replay.js";
import {
  renderAuditTerminal,
  renderBenchTerminal,
  renderReplayTerminal,
  renderScanTerminal,
} from "../report/render-terminal.js";
import { scanRepository } from "../scanner/index.js";
import { type HostClient, setupHostIntegrations } from "./setup-host.js";

const REPEATABLE_FLAGS = new Set(["bench", "replay"]);

function assignFlag(
  flags: Record<string, string | boolean | string[]>,
  key: string,
  value: string | boolean,
): void {
  if (REPEATABLE_FLAGS.has(key) && typeof value === "string") {
    const cur = flags[key];
    if (Array.isArray(cur)) cur.push(value);
    else if (typeof cur === "string") flags[key] = [cur, value];
    else flags[key] = [value];
    return;
  }
  flags[key] = value;
}

function getFlagList(flags: Record<string, string | boolean | string[]>, key: string): string[] | undefined {
  const v = flags[key];
  const raw = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  const items = raw
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parseArgs(argv: string[]): {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
} {
  const flags: Record<string, string | boolean | string[]> = {};
  const positionals: string[] = [];
  let command = "audit";
  const knownCommands = new Set([
    "scan",
    "audit",
    "check",
    "init",
    "replay",
    "bench",
    "compare",
    "mcp",
    "setup-host",
    "demo",
    "help",
  ]);

  let i = 0;
  if (argv[0] && !argv[0].startsWith("-") && knownCommands.has(argv[0])) {
    command = argv[0];
    i = 1;
  }

  for (; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "-h" || tok === "--help") {
      flags.help = true;
    } else if (tok === "-o" || tok === "--out" || tok === "--output") {
      flags.out = argv[++i] ?? "";
    } else if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq >= 0) {
        assignFlag(flags, tok.slice(2, eq), tok.slice(eq + 1));
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("-") && !["no-pdf", "share", "json", "static", "claude", "codex", "agy", "all", "include-tests"].includes(key)) {
          assignFlag(flags, key, next);
          i += 1;
        } else {
          assignFlag(flags, key, true);
        }
      }
    } else {
      positionals.push(tok);
    }
  }
  return { command, positionals, flags };
}

function printHelp(): void {
  process.stdout.write(`TrimTo v0.1.0 — AI Engineering LLM Cost Diagnosis & Replay Verification

Usage:
  trimto scan [path]                     Scan TS/JS & Python codebase for LLM callsites & log sources
  trimto audit [path] [--traces <file>]  Audit Code × Runtime Traces & export Vector A4 PDF (default: en)
  trimto check [path] [--base <ref>]     Fast git-diff AST cost regression guard (~2s, $0; CI-ready)
  trimto init [path]                     Scaffold trimto.yaml (quality bench) & trimto-replay.yaml (multi-day replay)
  trimto replay [path] --traces <file>   Multi-day chronological cost & prefix-cache TTL replay ($0 LLM cost)
  trimto bench [path] [--config <file>]  Run isolated quality Replay A/B verification with critical-case hard veto
  trimto compare --before/--after        Post-deploy Before vs After production bill verification ($0 LLM cost)
  trimto mcp                             Start read-only MCP stdio server for Claude Code / Codex / agy
  trimto setup-host [--all|--claude|--codex|--agy]  Install host Skill & print MCP snippet
  trimto demo [--out <path>]             Run offline multi-language fixture showcase

Common flags:
  --traces <file>       Runtime LLM trace export (JSONL, CSV, OTel gen_ai.*, Langfuse, PostHog, Helicone)
  --replay <path>       Merge completed trimto replay result.json (or runs dir) into unified final report
  --bench <path>        Merge completed trimto bench result.json (or runs dir) into unified final report
  --base <ref>          Base git ref for trimto check (default: HEAD; use origin/main in CI)
  --fail-on <lvl>       CI exit-code gate for trimto check: high | medium | any | none (default: none)
  --before / --after    Before & After trace files for trimto compare (or --traces + --split-at <ISO>)
  --split-at <ISO>      Deploy timestamp to split one continuous trace file in trimto compare
  --expect <file>       Pre-deploy replay/bench result.json to compare expected vs realized savings
  --feature <fn>        Filter trimto compare to a single functionId / feature
  --static              Skip interactive log-access prompt and run static-only code analysis
  --window <days>       Lookback window in days (default: inferred from traces or 14)
  --lang <en|zh>        Report language (default: en)
  -o, --out <path>      Output file (.pdf, .md, .html, .json)
  --no-pdf              Skip automatic PDF generation
  --share               Redact repo/paths/feature/run identifiers for public sharing
  --json                Emit machine-readable JSON to stdout
`);
}

/**
 * Interactive permission handshake following the exact 4-step workflow:
 * 1. Scan codebase -> 2. Detect log sources -> 3. Locate query entrypoints
 * -> 4. Ask user authorization:
 *    - Approved: query/export via located entrypoint -> Code + Logs analysis
 *    - Declined: either supply a local log file / paste raw log text (Code + Logs),
 *      or fall back to code-only static analysis.
 * Never reads `.env` secrets or queries remote services silently.
 */
async function promptForTracesIfInteractive(
  scan: RepoScanResult,
  targetPath: string,
  lang: ReportLang,
): Promise<{ tracesPath?: string; tracesText?: string }> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return {};
  const zh = lang === "zh";
  const localFiles = scan.logSources.filter((s) => s.kind === "local_file");

  process.stdout.write(
    zh
      ? `\n[1/4 扫描代码] 发现 ${scan.callsites.length} 个 LLM 调用点。\n`
      : `\n[1/4 Scan Code] Found ${scan.callsites.length} LLM callsite(s).\n`,
  );

  if (scan.logSources.length > 0) {
    process.stdout.write(
      zh
        ? `[2-3/4 日志源与查询入口] 识别到 ${scan.logSources.length} 个运行日志/埋点源：\n`
        : `[2-3/4 Log Sources & Query Entrypoints] Discovered ${scan.logSources.length} runtime telemetry/log source(s):\n`,
    );
    scan.logSources.forEach((ls, idx) => {
      const loc = `${ls.file}${ls.line ? `:${ls.line}` : ""}`;
      const perm = ls.requiresPermission
        ? zh
          ? "需授权访问"
          : "requires authorization"
        : zh
          ? "本地可读"
          : "local file";
      process.stdout.write(`  [${idx + 1}] ${ls.name} (${loc}) — ${perm}\n`);
      for (const qe of (ls.queryEntrypoints ?? []).slice(0, 2)) {
        const qeLoc = `${qe.file}${qe.line ? `:${qe.line}` : ""}`;
        process.stdout.write(
          zh
            ? `      查询入口：${qe.label} (${qeLoc})\n`
            : `      query entrypoint: ${qe.label} (${qeLoc})\n`,
        );
      }
    });
  } else {
    process.stdout.write(
      zh
        ? "[2-3/4 日志源与查询入口] 未在代码中自动发现内置日志源；你仍可提供平台导出的账单/调用日志（文件或粘贴文本）。\n"
        : "[2-3/4 Log Sources & Query Entrypoints] No built-in telemetry sinks detected in code; you can still supply exported usage logs (file or pasted text).\n",
    );
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write(
      zh
        ? `\n[4/4 请求日志授权] 仅读取数值指标（token/费用/模型/functionId），绝不读取 Prompt 原文或 .env 密钥：\n` +
          `  [1] 同意授权 — ${localFiles.length > 0 ? `直接使用本地日志 "${localFiles[0].file}" 或` : ""}查看基于上述入口生成的只读导出命令，完成后做【日志 + 代码联合分析】\n` +
          `  [2] 不同意直连 — 我自己提供日志文件路径，或直接粘贴日志文本（CSV / JSONL / OTel）做【日志 + 代码联合分析】\n` +
          `  [3] 不同意 / 暂无日志 — 仅做【纯静态代码分析】\n`
        : `\n[4/4 Log Access Authorization] Read-only numeric metrics only (tokens/cost/model/functionId; zero prompt text or .env secrets):\n` +
          `  [1] Approve — ${localFiles.length > 0 ? `use local "${localFiles[0].file}" or ` : ""}show read-only export command(s) for discovered query entrypoints → Code + Logs analysis\n` +
          `  [2] Decline direct access — provide a local log file path or paste raw log text (CSV / JSONL / OTel) → Code + Logs analysis\n` +
          `  [3] Decline / no logs — run code-only static analysis\n`,
    );

    const readPastedLogs = async (): Promise<string | undefined> => {
      process.stdout.write(
        zh
          ? "\n请粘贴日志文本（CSV / JSONL / OTel JSON），最后单独输入一行 END 回车结束：\n"
          : "\nPaste raw log text (CSV / JSONL / OTel JSON), then enter END on its own line to finish:\n",
      );
      const buf: string[] = [];
      while (true) {
        let line: string;
        try {
          line = await rl.question("");
        } catch {
          break;
        }
        if (line.trim() === "END") break;
        buf.push(line);
      }
      const joined = buf.join("\n").trim();
      return joined.length > 0 ? joined : undefined;
    };

    while (true) {
      const choice = (
        await rl.question(
          zh
            ? "\n请选择 [1/2/3]（也可直接粘贴日志文件路径，回车默认 3 仅静态分析）: "
            : "\nChoose [1/2/3] (or enter a trace file path directly; Enter = 3 static-only): ",
        )
      ).trim();
      const lower = choice.toLowerCase();

      if (!choice || lower === "3" || lower === "s" || lower === "skip" || lower === "n" || lower === "no") {
        return {};
      }

      if (lower === "1" || lower === "y" || lower === "yes") {
        if (localFiles.length > 0) {
          return { tracesPath: resolve(targetPath, localFiles[0].file) };
        }
        if (scan.logSources.length > 0) {
          process.stdout.write(
            zh
              ? "\n基于已发现查询入口生成的只读导出命令（不含 Prompt 原文）：\n"
              : "\nRead-only, prompt-free export recipes for discovered query entrypoints:\n",
          );
          for (const ls of scan.logSources) {
            process.stdout.write(`  • ${ls.name}\n    ${ls.exportRecipe}\n`);
          }
          const exported = (
            await rl.question(
              zh
                ? "\n请在另一终端执行导出后输入生成的文件路径（输入 paste 改为粘贴文本，直接回车降级为纯静态分析）: "
                : "\nRun the export in another terminal and enter the exported file path (type 'paste' for raw text, Enter for static-only): ",
            )
          ).trim();
          if (!exported) return {};
          if (exported.toLowerCase() === "paste") {
            const pasted = await readPastedLogs();
            return pasted ? { tracesText: pasted } : {};
          }
          const candidate = resolve(exported.replace(/^['"]|['"]$/g, ""));
          if (existsSync(candidate)) return { tracesPath: candidate };
          process.stdout.write(
            zh
              ? `  找不到文件：${candidate}（请重试，或选 3 降级为静态分析）\n`
              : `  File not found: ${candidate} (try again, or choose 3 for static-only)\n`,
          );
          continue;
        }
        process.stdout.write(
          zh
            ? "  未检测到内置查询入口，请选 [2] 提供文件/粘贴文本或 [3] 仅静态分析。\n"
            : "  No built-in query entrypoint detected; choose [2] to supply a file/text or [3] for static-only.\n",
        );
        continue;
      }

      if (lower === "2" || lower === "paste") {
        if (lower === "paste") {
          const pasted = await readPastedLogs();
          return pasted ? { tracesText: pasted } : {};
        }
        const provided = (
          await rl.question(
            zh
              ? "请输入本地日志文件路径，或输入 paste 直接粘贴日志文本（回车降级为静态分析）: "
              : "Enter local trace file path, or type 'paste' to paste raw log text (Enter = static-only): ",
          )
        ).trim();
        if (!provided) return {};
        if (provided.toLowerCase() === "paste") {
          const pasted = await readPastedLogs();
          return pasted ? { tracesText: pasted } : {};
        }
        const candidate = resolve(provided.replace(/^['"]|['"]$/g, ""));
        if (existsSync(candidate)) return { tracesPath: candidate };
        process.stdout.write(
          zh
            ? `  找不到文件：${candidate}（请重试，或选 3 降级为静态分析）\n`
            : `  File not found: ${candidate} (try again, or choose 3 for static-only)\n`,
        );
        continue;
      }

      // Direct file path shortcut
      const candidate = resolve(choice.replace(/^['"]|['"]$/g, ""));
      if (existsSync(candidate)) {
        return { tracesPath: candidate };
      }
      process.stdout.write(
        zh
          ? `  无效选项或找不到文件：${choice}（请输入 1 / 2 / 3 或有效文件路径）\n`
          : `  Invalid option or file not found: ${choice} (enter 1, 2, 3, or a valid trace path)\n`,
      );
    }
  } finally {
    rl.close();
  }
}

function writeReportOutput(
  outPath: string,
  content: { html: string; md: string; json: string },
  formatOverride?: string,
): { finalPath: string; format: string; note?: string } {
  const abs = resolve(outPath);
  const lower = abs.toLowerCase();
  const fmt =
    formatOverride ??
    (lower.endsWith(".md")
      ? "md"
      : lower.endsWith(".html")
        ? "html"
        : lower.endsWith(".json")
          ? "json"
          : "pdf");

  mkdirSync(dirname(abs), { recursive: true });
  if (fmt === "pdf") {
    const res = exportHtmlToPdf(content.html, abs);
    return { finalPath: res.outPath, format: res.format, note: res.fallbackReason };
  }
  if (fmt === "md") {
    writeFileSync(abs, content.md, "utf8");
    return { finalPath: abs, format: "md" };
  }
  if (fmt === "html") {
    writeFileSync(abs, content.html, "utf8");
    return { finalPath: abs, format: "html" };
  }
  writeFileSync(abs, content.json, "utf8");
  return { finalPath: abs, format: "json" };
}

function formatFileSize(p: string): string {
  try {
    const b = statSync(p).size;
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
    return `${(b / 1024).toFixed(1)} KB`;
  } catch {
    return "";
  }
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === "help") {
    printHelp();
    return;
  }

  const targetPath = resolve(positionals[0] ?? process.cwd());
  const lang: ReportLang = flags.lang === "zh" ? "zh" : "en";
  const share = Boolean(flags.share);
  const noPdf = Boolean(flags["no-pdf"]);
  const outFlag =
    typeof flags.out === "string" && flags.out
      ? flags.out
      : typeof flags.output === "string" && flags.output
        ? flags.output
        : undefined;

  if (command === "mcp") {
    startMcpServer();
    return;
  }

  if (command === "scan") {
    const scan = scanRepository(targetPath, { includeTests: Boolean(flags["include-tests"]) });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(scan, null, 2)}\n`);
    } else {
      process.stdout.write(renderScanTerminal(scan));
    }
    if (outFlag) {
      const abs = resolve(outFlag);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, JSON.stringify(scan, null, 2), "utf8");
      process.stderr.write(`✔ Wrote scan JSON → ${abs}\n`);
    }
    return;
  }

  if (command === "check") {
    const baseRef = typeof flags.base === "string" && flags.base ? flags.base : "HEAD";
    const failRaw = typeof flags["fail-on"] === "string" ? flags["fail-on"].toLowerCase() : "none";
    const failOn: CodeCheckFailLevel =
      failRaw === "high" || failRaw === "medium" || failRaw === "any" ? failRaw : "none";
    const res = runCodeCheck({
      projectPath: targetPath,
      baseRef,
      includeTests: Boolean(flags["include-tests"]),
    });
    const fmt = typeof flags.format === "string" ? flags.format.toLowerCase() : undefined;
    if (flags.json || fmt === "json") {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (fmt === "markdown" || fmt === "md") {
      process.stdout.write(renderCodeCheckMarkdown(res, lang));
    } else {
      process.stdout.write(renderCodeCheckTerminal(res, lang));
    }
    if (outFlag) {
      const abs = resolve(outFlag);
      mkdirSync(dirname(abs), { recursive: true });
      const body = abs.endsWith(".json")
        ? JSON.stringify(res, null, 2)
        : renderCodeCheckMarkdown(res, lang);
      writeFileSync(abs, body, "utf8");
      process.stderr.write(`✔ Wrote code check report → ${abs}\n`);
    }
    if (shouldFailCodeCheck(res, failOn)) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "compare") {
    const beforePath = typeof flags.before === "string" ? flags.before : undefined;
    const afterPath = typeof flags.after === "string" ? flags.after : undefined;
    const tracesPath = typeof flags.traces === "string" ? flags.traces : undefined;
    const splitAt = typeof flags["split-at"] === "string" ? flags["split-at"] : undefined;
    const excludeWarmupMins =
      typeof flags["exclude-warmup-mins"] === "string" ? Number(flags["exclude-warmup-mins"]) : undefined;
    const featureFilter = typeof flags.feature === "string" ? flags.feature : undefined;
    const expectPath = typeof flags.expect === "string" ? flags.expect : undefined;
    const expectedDeltaPct =
      typeof flags["expect-pct"] === "string" && Number.isFinite(Number(flags["expect-pct"]))
        ? Number(flags["expect-pct"])
        : undefined;
    const minCalls =
      typeof flags["min-calls"] === "string" && Number.isFinite(Number(flags["min-calls"]))
        ? Number(flags["min-calls"])
        : undefined;
    const minHours =
      typeof flags["min-hours"] === "string" && Number.isFinite(Number(flags["min-hours"]))
        ? Number(flags["min-hours"])
        : undefined;

    const res = runCompare({
      beforePath,
      afterPath,
      tracesPath,
      splitAt,
      excludeWarmupMins: excludeWarmupMins && Number.isFinite(excludeWarmupMins) ? excludeWarmupMins : undefined,
      featureFilter,
      expectPath,
      expectedDeltaPct,
      minCalls,
      minHours,
      share,
    });

    const fmt = typeof flags.format === "string" ? flags.format.toLowerCase() : undefined;
    if (flags.json || fmt === "json") {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (fmt === "markdown" || fmt === "md") {
      process.stdout.write(renderCompareMarkdown(res, lang));
    } else {
      process.stdout.write(renderCompareTerminal(res, lang));
    }

    if (outFlag) {
      const written = writeReportOutput(
        outFlag,
        {
          html: renderCompareHtml(res, { lang, share }),
          md: renderCompareMarkdown(res, lang),
          json: JSON.stringify(res, null, 2),
        },
        fmt,
      );
      process.stdout.write(
        `\n✔ Wrote compare ${written.format.toUpperCase()} report → ${written.finalPath} (${formatFileSize(written.finalPath)})\n`,
      );
      if (written.note) process.stderr.write(`ℹ ${written.note}\n`);
    }
    return;
  }

  if (command === "audit") {
    const started = performance.now();
    const scan = scanRepository(targetPath, { includeTests: Boolean(flags["include-tests"]) });
    let tracesPath = typeof flags.traces === "string" ? flags.traces : undefined;
    let tracesText: string | undefined;
    const staticForced = Boolean(flags.static);

    // Permission-first workflow: scan code -> detect logs -> locate query entrypoints -> ask authorization;
    // approve (Code + Logs), decline with user-provided file/text (Code + Logs), or code-only static fallback.
    if (!tracesPath && !staticForced && !flags.json) {
      const prompted = await promptForTracesIfInteractive(scan, targetPath, lang);
      tracesPath = prompted.tracesPath;
      tracesText = prompted.tracesText;
    }

    const windowDays = typeof flags.window === "string" ? Number(flags.window) : undefined;
    const benchPaths = getFlagList(flags, "bench");
    const replayPaths = getFlagList(flags, "replay");
    const report = runAudit({
      projectPath: targetPath,
      scan,
      tracesPath,
      tracesText,
      benchPaths,
      replayPaths,
      windowDays: windowDays && Number.isFinite(windowDays) ? windowDays : undefined,
      share,
      includeTests: Boolean(flags["include-tests"]),
    });
    const elapsedMs = Math.round(performance.now() - started);

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return;
    }

    process.stdout.write(renderAuditTerminal(report, lang));

    if (outFlag || !noPdf) {
      const stamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
      const dest = outFlag ?? join(targetPath, ".trimto/reports", `audit-${stamp}.pdf`);
      const written = writeReportOutput(
        dest,
        {
          html: renderAuditHtml(report, { lang, share, elapsedMs }),
          md: renderAuditMarkdown(report, { lang, share, elapsedMs }),
          json: JSON.stringify(report, null, 2),
        },
        typeof flags.format === "string" ? flags.format : undefined,
      );
      process.stdout.write(
        `\n✔ Wrote detailed ${written.format.toUpperCase()} report → ${written.finalPath} (${formatFileSize(written.finalPath)})\n`,
      );
      if (written.note) process.stderr.write(`ℹ ${written.note}\n`);
    }
    return;
  }

  if (command === "init") {
    const tracesPath = typeof flags.traces === "string" ? flags.traces : undefined;
    const audit = runAudit({ projectPath: targetPath, tracesPath });
    const { configPath, casesPath } = scaffoldBenchConfig(targetPath, audit, outFlag);
    const { configPath: replayCfgPath } = scaffoldReplayConfig(targetPath, audit);
    process.stdout.write(`✔ Scaffolded quality bench config → ${configPath}\n`);
    process.stdout.write(`✔ Starter quality cases → ${casesPath}\n`);
    process.stdout.write(`✔ Scaffolded multi-day timeline replay config → ${replayCfgPath}\n`);
    process.stdout.write(
      `\nNext steps (Dual-Gate Verification):\n` +
        `  1. Gate 1 (Multi-day cost replay, $0 LLM cost): \`trimto replay . --traces <file>\`\n` +
        `  2. Gate 2 (Quality replay): customize .trimto/cases.jsonl, then \`trimto bench . --traces <file>\`\n` +
        `  3. Merge both into ONE final PDF: \`trimto audit . --traces <file> --replay .trimto/replays --bench .trimto/runs\`\n`,
    );
    return;
  }

  if (command === "replay") {
    const tracesPath = typeof flags.traces === "string" ? flags.traces : undefined;
    if (!tracesPath) {
      throw new Error("trimto replay requires --traces <file> (3-7 days of timestamped LLM usage traces).");
    }
    const cfgPath = resolve(
      typeof flags.config === "string" && flags.config ? flags.config : join(targetPath, "trimto-replay.yaml"),
    );
    const config = loadReplayConfig(cfgPath);
    const windowDays = typeof flags.window === "string" ? Number(flags.window) : undefined;
    const outDir =
      typeof flags["out-dir"] === "string" && flags["out-dir"]
        ? resolve(flags["out-dir"])
        : join(targetPath, ".trimto/replays");
    const artifacts = runReplay({
      projectPath: targetPath,
      tracesPath,
      config,
      windowDays: windowDays && Number.isFinite(windowDays) ? windowDays : undefined,
      outDir,
      lang,
      noPdf,
      share,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(artifacts.result, null, 2)}\n`);
      return;
    }
    process.stdout.write(renderReplayTerminal(artifacts.result));
    if (artifacts.pdfPath) {
      process.stdout.write(`\n✔ Wrote replay report → ${artifacts.pdfPath} (${formatFileSize(artifacts.pdfPath)})\n`);
    }
    if (outFlag) {
      const written = writeReportOutput(
        outFlag,
        {
          html: renderReplayHtml(artifacts.result, lang),
          md: renderReplayMarkdown(artifacts.result, lang),
          json: JSON.stringify(artifacts.result, null, 2),
        },
        typeof flags.format === "string" ? flags.format : undefined,
      );
      process.stdout.write(`✔ Copied replay report → ${written.finalPath}\n`);
    }
    return;
  }

  if (command === "bench") {
    const cfgPath = resolve(
      typeof flags.config === "string" && flags.config ? flags.config : join(targetPath, "trimto.yaml"),
    );
    const { config, cases } = loadBenchConfig(cfgPath);
    const tracesPath = typeof flags.traces === "string" ? flags.traces : undefined;
    let calibrationOverride = config.calibration;
    if (tracesPath) {
      const catalog = loadPriceCatalog();
      const windowDays = typeof flags.window === "string" ? Number(flags.window) : undefined;
      const loaded = loadTraces(tracesPath, catalog, {
        windowDays: windowDays && Number.isFinite(windowDays) ? windowDays : undefined,
      });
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
      typeof flags["out-dir"] === "string" && flags["out-dir"]
        ? resolve(flags["out-dir"])
        : join(targetPath, ".trimto/runs");
    const artifacts = await runBench({
      projectPath: targetPath,
      config,
      cases,
      calibrationOverride,
      outDir,
      lang,
      noPdf,
      share,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(artifacts.result, null, 2)}\n`);
      return;
    }
    process.stdout.write(renderBenchTerminal(artifacts.result));
    if (artifacts.pdfPath) {
      process.stdout.write(`\n✔ Wrote bench report → ${artifacts.pdfPath} (${formatFileSize(artifacts.pdfPath)})\n`);
    }
    if (outFlag) {
      const written = writeReportOutput(
        outFlag,
        {
          html: renderBenchHtml(artifacts.result, lang),
          md: renderBenchMarkdown(artifacts.result, lang),
          json: JSON.stringify(artifacts.result, null, 2),
        },
        typeof flags.format === "string" ? flags.format : undefined,
      );
      process.stdout.write(`✔ Copied bench report → ${written.finalPath}\n`);
    }
    return;
  }

  if (command === "setup-host") {
    const clients: HostClient[] = [];
    if (flags.claude) clients.push("claude");
    if (flags.codex) clients.push("codex");
    if (flags.agy) clients.push("agy");
    if (clients.length === 0 || flags.all) {
      clients.length = 0;
      clients.push("claude", "codex", "agy");
    }
    const scope = flags.scope === "user" ? "user" : "project";
    const res = setupHostIntegrations({ projectPath: targetPath, clients, scope });
    for (const item of res.installedSkills) {
      process.stdout.write(`✔ Installed ${item.client} skill → ${item.path}\n`);
    }
    process.stdout.write(`\nRegister the read-only MCP server:\n`);
    for (const line of res.mcpCliCommands) {
      process.stdout.write(`  ${line}\n`);
    }
    process.stdout.write(`\nOr paste this MCP JSON snippet (agy / Cursor / Windsurf):\n${res.mcpConfigSnippet}\n`);
    return;
  }

  if (command === "demo") {
    const started = performance.now();
    const { audit, bench } = await runBuiltInDemo();
    const elapsedMs = Math.round(performance.now() - started);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ audit, bench }, null, 2)}\n`);
      return;
    }
    process.stdout.write(renderAuditTerminal(audit, lang));
    process.stdout.write("\n");
    process.stdout.write(renderBenchTerminal(bench));
    if (outFlag) {
      const written = writeReportOutput(
        outFlag,
        {
          html: renderAuditHtml(audit, { lang, share: true, elapsedMs }),
          md: renderAuditMarkdown(audit, { lang, share: true, elapsedMs }),
          json: JSON.stringify({ audit, bench }, null, 2),
        },
        typeof flags.format === "string" ? flags.format : undefined,
      );
      process.stdout.write(
        `\n✔ Wrote demo ${written.format.toUpperCase()} report → ${written.finalPath} (${formatFileSize(written.finalPath)})\n`,
      );
    }
    return;
  }

  printHelp();
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});

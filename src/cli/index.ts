#!/usr/bin/env node
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { runAudit } from "../app/audit.js";
import type { RepoScanResult } from "../core/types.js";
import { loadBenchConfig, scaffoldBenchConfig } from "../bench/config.js";
import { runBench } from "../bench/orchestrator.js";
import { runBuiltInDemo } from "../demo/index.js";
import { startMcpServer } from "../mcp/server.js";
import type { ReportLang } from "../report/explain.js";
import { exportHtmlToPdf } from "../report/pdf.js";
import { renderAuditHtml, renderAuditMarkdown } from "../report/render-audit.js";
import { renderBenchHtml, renderBenchMarkdown } from "../report/render-bench.js";
import {
  renderAuditTerminal,
  renderBenchTerminal,
  renderScanTerminal,
} from "../report/render-terminal.js";
import { scanRepository } from "../scanner/index.js";
import { type HostClient, setupHostIntegrations } from "./setup-host.js";

function parseArgs(argv: string[]): {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  let command = "audit";
  const knownCommands = new Set([
    "scan",
    "audit",
    "init",
    "bench",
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
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("-") && !["no-pdf", "share", "json", "static", "claude", "codex", "agy", "all", "include-tests"].includes(key)) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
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
  trimto init [path]                     Scaffold trimto.yaml & starter replay cases
  trimto bench [path] [--config <file>]  Run isolated Replay A/B verification with 4-tier verdict
  trimto mcp                             Start read-only MCP stdio server for Claude Code / Codex / agy
  trimto setup-host [--all|--claude|--codex|--agy]  Install host Skill & print MCP snippet
  trimto demo [--out <path>]             Run offline multi-language fixture showcase

Common flags:
  --traces <file>       Runtime LLM trace export (JSONL, CSV, OTel gen_ai.*, Langfuse, PostHog, Helicone)
  --bench <path>        Merge completed trimto bench result.json (or runs dir) into one unified final report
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
 * Interactive permission handshake before falling back to static-only analysis.
 * Scans never touch `.env` secrets or query remote databases silently.
 */
async function promptForTracesIfInteractive(
  scan: RepoScanResult,
  targetPath: string,
  lang: ReportLang,
): Promise<string | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  const zh = lang === "zh";
  const localFiles = scan.logSources.filter((s) => s.kind === "local_file");

  process.stdout.write(
    zh
      ? `\n已扫描代码库：发现 ${scan.callsites.length} 个 LLM 调用点，识别到 ${scan.logSources.length} 个日志/账单源。\n`
      : `\nScanned codebase: ${scan.callsites.length} LLM callsite(s), ${scan.logSources.length} telemetry/log source(s) discovered.\n`,
  );

  if (scan.logSources.length > 0) {
    scan.logSources.forEach((ls, idx) => {
      const loc = `${ls.file}${ls.line ? `:${ls.line}` : ""}`;
      const perm = ls.requiresPermission
        ? zh
          ? "需授权导出"
          : "requires permission"
        : zh
          ? "本地可读"
          : "local file";
      process.stdout.write(`  [${idx + 1}] ${ls.name} (${loc}) — ${perm}\n`);
    });
  } else {
    process.stdout.write(
      zh
        ? "  未在代码中自动发现内置日志源；如果你有平台导出的账单/调用日志（CSV/JSONL/OTel/Langfuse/PostHog），可直接提供路径。\n"
        : "  No built-in telemetry sinks auto-detected; you can still supply a provider/gateway CSV, JSONL, OTel, Langfuse, or PostHog export.\n",
    );
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const hint =
        localFiles.length > 0
          ? zh
            ? `\n是否授权结合运行日志分析？输入日志文件路径 / 回车直接使用 "${localFiles[0].file}" / 输入 r 查看只读导出命令 / 输入 s 仅做静态代码分析: `
            : `\nInclude runtime logs for real spend analysis? Enter trace path / Press Enter to use "${localFiles[0].file}" / [r] show read-only export commands / [s] static-only fallback: `
          : zh
            ? "\n是否授权结合运行日志分析？请输入已导出的日志文件路径 / 输入 r 查看只读导出命令 / 直接回车或输入 s 降级为静态代码分析: "
            : "\nInclude runtime logs for real spend analysis? Enter trace file path / [r] show read-only export commands / Enter or [s] to fall back to static-only analysis: ";

      const raw = (await rl.question(hint)).trim();
      const lower = raw.toLowerCase();

      if (lower === "s" || lower === "skip" || lower === "n" || lower === "no") {
        return undefined;
      }
      if (!raw) {
        if (localFiles.length > 0) {
          return resolve(targetPath, localFiles[0].file);
        }
        return undefined;
      }
      if (lower === "r" || lower === "recipe" || lower === "recipes") {
        process.stdout.write(
          zh
            ? "\n只读、不含 Prompt 原文的导出命令（仅含 Token/费用/模型/functionId 数值列）：\n"
            : "\nRead-only, prompt-free export recipes (numeric token/cost/model/functionId columns only):\n",
        );
        for (const ls of scan.logSources) {
          process.stdout.write(`  • ${ls.name}\n    ${ls.exportRecipe}\n`);
        }
        process.stdout.write(
          zh
            ? "可在另一终端授权执行导出后，将生成的本地文件路径粘贴到这里。\n"
            : "Run the authorized export in another terminal, then paste the exported file path here.\n",
        );
        continue;
      }

      const candidate = resolve(raw.replace(/^['"]|['"]$/g, ""));
      if (existsSync(candidate)) {
        return candidate;
      }
      process.stdout.write(
        zh
          ? `  找不到文件：${candidate}（请检查路径，或输入 s 降级为静态分析）\n`
          : `  File not found: ${candidate} (check path, or enter "s" for static-only fallback)\n`,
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

  if (command === "audit") {
    const started = performance.now();
    const scan = scanRepository(targetPath, { includeTests: Boolean(flags["include-tests"]) });
    let tracesPath = typeof flags.traces === "string" ? flags.traces : undefined;
    const staticForced = Boolean(flags.static);

    // Permission-first workflow: when no --traces provided, ask user for runtime log access first;
    // only fall back to static-only analysis if user declines, passes --static, or runs non-interactively.
    if (!tracesPath && !staticForced && !flags.json) {
      tracesPath = await promptForTracesIfInteractive(scan, targetPath, lang);
    }

    const windowDays = typeof flags.window === "string" ? Number(flags.window) : undefined;
    const benchPaths =
      typeof flags.bench === "string" && flags.bench.trim()
        ? flags.bench
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    const report = runAudit({
      projectPath: targetPath,
      scan,
      tracesPath,
      benchPaths,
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
    const audit = runAudit({ projectPath: targetPath });
    const { configPath, casesPath } = scaffoldBenchConfig(targetPath, audit, outFlag);
    process.stdout.write(`✔ Scaffolded replay benchmark config → ${configPath}\n`);
    process.stdout.write(`✔ Starter replay cases → ${casesPath}\n`);
    return;
  }

  if (command === "bench") {
    const cfgPath = resolve(
      typeof flags.config === "string" && flags.config ? flags.config : join(targetPath, "trimto.yaml"),
    );
    const { config, cases } = loadBenchConfig(cfgPath);
    const outDir =
      typeof flags["out-dir"] === "string" && flags["out-dir"]
        ? resolve(flags["out-dir"])
        : join(targetPath, ".trimto/runs");
    const artifacts = await runBench({
      projectPath: targetPath,
      config,
      cases,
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
    process.stdout.write(`\nAdd the read-only MCP server to your host client config:\n${res.mcpConfigSnippet}\n`);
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

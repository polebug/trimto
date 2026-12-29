#!/usr/bin/env node
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type AgentSessionMode,
  buildAgentSessionSpec,
  detectInstalledAgents,
  launchAgentSession,
  resolveAgentSelection,
} from "../agent/launcher.js";
import { runAudit } from "../app/audit.js";
import { loadBenchConfig, scaffoldBenchConfig } from "../bench/config.js";
import { runBench } from "../bench/orchestrator.js";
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
import { ensureTrimtoDir } from "../core/trimto-dir.js";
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
import { loadProjectRuleConfig } from "../rules/loader.js";
import { BUILTIN_RULES, getAllRules } from "../rules/registry.js";
import { scanRepository } from "../scanner/index.js";
import { loadTraces } from "../traces/index.js";
import { type HostClient, setupHostIntegrations } from "./setup-host.js";

const REPEATABLE_FLAGS = new Set(["bench", "replay"]);

process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});
const BOOLEAN_FLAGS = new Set([
  "no-pdf",
  "share",
  "json",
  "static",
  "claude",
  "codex",
  "agy",
  "all",
  "include-tests",
  "dry-run",
  "draft",
]);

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
    "fix",
    "check",
    "init",
    "replay",
    "bench",
    "compare",
    "rules",
    "mcp",
    "setup",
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
        if (next && !next.startsWith("-") && !BOOLEAN_FLAGS.has(key)) {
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

function isExistingDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function resolveTargetAndGoal(positionals: string[]): { targetPath: string; goal?: string } {
  if (positionals.length === 0) {
    return { targetPath: process.cwd() };
  }
  if (isExistingDir(resolve(positionals[0]))) {
    return {
      targetPath: resolve(positionals[0]),
      goal: positionals.slice(1).join(" ").trim() || undefined,
    };
  }
  const last = positionals[positionals.length - 1];
  if (positionals.length > 1 && isExistingDir(resolve(last))) {
    return {
      targetPath: resolve(last),
      goal: positionals.slice(0, -1).join(" ").trim() || undefined,
    };
  }
  return {
    targetPath: process.cwd(),
    goal: positionals.join(" ").trim() || undefined,
  };
}

function printHelp(): void {
  process.stdout.write(`TrimTo v0.1.3 — Agent-First LLM Cost Diagnosis, Verification & Post-Deploy Proof

Interactive Agent Commands (auto-connects your local claude / codex / agy CLI):
  trimto [path]                          Start autonomous end-to-end LLM cost audit & Dual-Gate verification
  trimto fix [target] [path]             Implement verified fixes ONE BY ONE on isolated branches → separate PRs (never pushes to main)
  trimto compare [path]                  Start post-deploy Before vs After production bill verification

Headless / CI Commands (deterministic, $0 LLM cost, no agent spawned):
  trimto check [path] [--base <ref>]     Fast git-diff AST cost regression guard (~2s, CI-ready)
  trimto audit [path] --traces <file>    Deterministic Code × Runtime Logs audit → Vector A4 PDF
  trimto audit [path] --static           Deterministic code-only static audit → Vector A4 PDF
  trimto replay [path] --traces <file>   Gate 1 ($0): Multi-day chronological prefix-cache & TTL replay
  trimto bench [path] [--config <file>] [--budget <usd>]  Gate 2: Isolated quality A/B benchmark with critical-case hard veto
  trimto compare --traces <f> --split-at <ISO>   Headless Before vs After bill verification (or --before/--after)
  trimto scan [path]                     Fast read-only AST inventory of LLM callsites & log sources
  trimto rules [path]                    List all active built-in & local plugin rules (L0 -> L1 -> L2)
  trimto init [path]                     Scaffold trimto-replay.yaml & trimto.yaml + .trimto/cases.jsonl
  trimto demo [-o demo.pdf]              10s offline multi-language showcase (zero API keys)
  trimto setup [--scope user|project]    Install host Skill & print MCP snippet for IDE agents
  trimto mcp                             Start read-only MCP stdio server (8 tools)

Common flags:
  --agent <claude|codex|agy>  Override local agent CLI (saved after first interactive selection)
  --model <model>             Pass model override to the underlying agent CLI
  --dry-run                   Print resolved agent launch plan & kickoff prompt without spawning
  --traces <file>             Runtime LLM trace export (CSV, JSONL, OTel gen_ai.*, Langfuse, PostHog, Helicone)
  --replay <path>             Merge trimto replay result.json (or dir) into unified PDF (repeatable)
  --bench <path>              Merge trimto bench result.json (or dir) into unified PDF (repeatable)
  --budget <usd>              Override max USD spend cap for trimto bench (default: budgetUsd in trimto.yaml or $2)
  --base <ref>                Base git branch/ref for trimto check or trimto fix PRs (default: auto main/master or HEAD)
  --draft                     Open PRs as drafts in trimto fix (gh pr create --draft)
  --fail-on <lvl>             CI exit-code gate for trimto check: high | medium | any | none
  --before / --after          Pre & post deploy trace files for trimto compare
  --split-at <ISO>            Deploy timestamp to split one continuous trace file in trimto compare
  --expect <file>             Pre-deploy replay/bench result.json to compare expected vs realized savings
  --feature <fn>              Scope trimto compare to a single functionId / feature
  --lang <en|zh>              Language (default: en)
  -o, --out <path>            Output file (.pdf, .md, .html, .json)
  --share                     Redact repo/paths/feature/run identifiers for public sharing
  --json                      Emit machine-readable JSON to stdout
`);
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

async function runInteractiveAgentMode(opts: {
  readonly mode: AgentSessionMode;
  readonly targetPath: string;
  readonly goal?: string;
  readonly requestedAgent?: string;
  readonly model?: string;
  readonly baseBranch?: string;
  readonly draftPr?: boolean;
  readonly lang: ReportLang;
  readonly dryRun: boolean;
  readonly includeTests: boolean;
}): Promise<void> {
  const chosen = await resolveAgentSelection({
    requestedAgent: opts.requestedAgent,
    interactive: !opts.dryRun,
  });

  if (!chosen) {
    process.stderr.write(
      `No local coding agent CLI (claude, codex, or agy) found on PATH.\n` +
        `TrimTo connects directly to your existing local coding agent — install one of:\n` +
        `  • Claude Code: https://docs.anthropic.com/en/docs/claude-code\n` +
        `  • Codex CLI:   npm i -g @openai/codex\n` +
        `  • agy CLI:     https://antigravity.google\n\n` +
        `Or run headless deterministic commands directly:\n` +
        `  trimto audit . --static\n` +
        `  trimto audit . --traces <file>\n` +
        `  trimto check . --base origin/main\n` +
        `  trimto demo -o trimto-demo.pdf\n`,
    );
    process.exitCode = 1;
    return;
  }

  const scan = scanRepository(opts.targetPath, { includeTests: opts.includeTests });
  const spec = buildAgentSessionSpec({
    agent: chosen,
    mode: opts.mode,
    targetPath: opts.targetPath,
    scan,
    goal: opts.goal,
    lang: opts.lang,
    model: opts.model,
    baseBranch: opts.baseBranch,
    draftPr: opts.draftPr,
    registerMcp: !opts.dryRun,
    dryRun: opts.dryRun,
  });

  process.stdout.write(`TrimTo · ${opts.mode} · ${opts.targetPath}\n`);
  process.stdout.write(
    `✔ Agent: ${spec.agent} (${spec.binary}) · MCP: ${spec.mcpMode === "inline_flag" ? "inline --mcp-config (~40ms)" : "registered local trimto mcp"}\n`,
  );
  process.stdout.write(
    `✔ Guard: .trimto/.gitignore ensured · Pre-scan: ${scan.callsites.length} LLM callsite(s), ${scan.logSources.length} log source(s)\n`,
  );

  if (opts.dryRun) {
    process.stdout.write(`\n[dry-run] Command: ${spec.command}\n`);
    process.stdout.write(`[dry-run] CWD:     ${spec.cwd}\n`);
    process.stdout.write(`[dry-run] Args:    ${spec.args.slice(0, -1).join(" ")} <kickoff-prompt (${spec.args[spec.args.length - 1]?.length ?? 0} chars)>\n`);
    process.stdout.write(`\n--- Kickoff Prompt ---\n${spec.kickoffPrompt}\n`);
    spec.cleanup();
    return;
  }

  process.stdout.write(`→ Launching ${spec.agent} session in this terminal...\n\n`);
  const code = await launchAgentSession(spec);
  if (code !== 0) process.exitCode = code;
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === "help") {
    printHelp();
    return;
  }

  const lang: ReportLang = flags.lang === "zh" ? "zh" : "en";
  const share = Boolean(flags.share);
  const noPdf = Boolean(flags["no-pdf"]);
  const dryRun = Boolean(flags["dry-run"]);
  const includeTests = Boolean(flags["include-tests"]);
  const requestedAgent = typeof flags.agent === "string" ? flags.agent : undefined;
  const modelFlag = typeof flags.model === "string" ? flags.model : undefined;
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

  if (command === "fix") {
    const { targetPath, goal } = resolveTargetAndGoal(positionals);
    const baseBranch = typeof flags.base === "string" && flags.base ? flags.base : undefined;
    await runInteractiveAgentMode({
      mode: "fix",
      targetPath,
      goal,
      requestedAgent,
      model: modelFlag,
      baseBranch,
      draftPr: Boolean(flags.draft),
      lang,
      dryRun,
      includeTests,
    });
    return;
  }

  const targetPath = resolve(positionals[0] && isExistingDir(resolve(positionals[0])) ? positionals[0] : process.cwd());

  if (command === "rules") {
    const ruleConfig = await loadProjectRuleConfig(targetPath);
    const active = getAllRules({
      customRules: ruleConfig.customRules,
      disabledRuleIds: ruleConfig.disabledRuleIds,
    });
    const customIds = new Set(ruleConfig.customRules.map((r) => r.ruleId));
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            total: active.length,
            builtinCount: BUILTIN_RULES.length,
            customCount: ruleConfig.customRules.length,
            disabledRuleIds: ruleConfig.disabledRuleIds,
            loadedSources: ruleConfig.loadedSources,
            warnings: ruleConfig.warnings,
            rules: active.map((r) => ({
              ruleId: r.ruleId,
              rootKey: r.rootKey,
              uxLevel: r.uxLevel,
              defaultEvidence: r.defaultEvidence,
              isLedgerHealth: Boolean(r.isLedgerHealth),
              category: r.category,
              providers: r.providers,
              source: customIds.has(r.ruleId) ? "custom" : "builtin",
              title: r.copy[lang].title,
            })),
          },
          null,
          2,
        )}\n`,
      );
      return;
    }
    process.stdout.write(
      `TrimTo Rules · ${active.length} active (${BUILTIN_RULES.length} built-in, ${ruleConfig.customRules.length} local plugin${ruleConfig.disabledRuleIds.length > 0 ? `, ${ruleConfig.disabledRuleIds.length} disabled` : ""})\n\n`,
    );
    for (const tier of ["L0", "L1", "L2"] as const) {
      const tierRules = active
        .filter((r) => r.uxLevel === tier && !r.isLedgerHealth)
        .sort((a, b) => a.ruleId.localeCompare(b.ruleId));
      if (tierRules.length === 0) continue;
      process.stdout.write(`${tier} (${tierRules.length}):\n`);
      for (const r of tierRules) {
        const tag = customIds.has(r.ruleId) ? " [plugin]" : "";
        process.stdout.write(
          `  ${r.ruleId.padEnd(7)} [${r.defaultEvidence}] ${r.copy[lang].title}${tag}\n`,
        );
      }
      process.stdout.write("\n");
    }
    const ledgerRules = active.filter((r) => r.isLedgerHealth);
    if (ledgerRules.length > 0) {
      process.stdout.write(`LEDGER HEALTH (${ledgerRules.length}):\n`);
      for (const r of ledgerRules) {
        process.stdout.write(`  ${r.ruleId.padEnd(7)} [L] ${r.copy[lang].title}\n`);
      }
    }
    for (const w of ruleConfig.warnings) process.stderr.write(`⚠ ${w}\n`);
    return;
  }

  if (command === "scan") {
    const scan = scanRepository(targetPath, { includeTests });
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
      includeTests,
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

    // Interactive Agent compare when no trace files are passed directly
    if (!beforePath && !afterPath && !tracesPath && !flags.json) {
      const { targetPath: cmpTarget, goal } = resolveTargetAndGoal(positionals);
      await runInteractiveAgentMode({
        mode: "compare",
        targetPath: cmpTarget,
        goal,
        requestedAgent,
        model: modelFlag,
        lang,
        dryRun,
        includeTests,
      });
      return;
    }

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
    const tracesPath = typeof flags.traces === "string" ? flags.traces : undefined;
    const benchPaths = getFlagList(flags, "bench");
    const replayPaths = getFlagList(flags, "replay");
    const staticForced = Boolean(flags.static);

    const isHeadless =
      Boolean(tracesPath) ||
      staticForced ||
      Boolean(flags.json) ||
      Boolean(outFlag) ||
      Boolean(replayPaths?.length) ||
      Boolean(benchPaths?.length);

    if (!isHeadless) {
      const { targetPath: auditTarget, goal } = resolveTargetAndGoal(positionals);
      await runInteractiveAgentMode({
        mode: "audit",
        targetPath: auditTarget,
        goal,
        requestedAgent,
        model: modelFlag,
        lang,
        dryRun,
        includeTests,
      });
      return;
    }

    const started = performance.now();
    const ruleConfig = await loadProjectRuleConfig(targetPath);
    for (const w of ruleConfig.warnings) process.stderr.write(`⚠ ${w}\n`);
    const scan = scanRepository(targetPath, { includeTests });
    const windowDays = typeof flags.window === "string" ? Number(flags.window) : undefined;
    const report = runAudit({
      projectPath: targetPath,
      scan,
      tracesPath,
      benchPaths,
      replayPaths,
      windowDays: windowDays && Number.isFinite(windowDays) ? windowDays : undefined,
      share,
      includeTests,
      customRules: ruleConfig.customRules,
      disabledRuleIds: ruleConfig.disabledRuleIds,
    });
    const elapsedMs = Math.round(performance.now() - started);

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return;
    }

    process.stdout.write(renderAuditTerminal(report, lang));

    if (outFlag || !noPdf) {
      const stamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
      const dest = outFlag ?? join(ensureTrimtoDir(targetPath, "reports"), `audit-${stamp}.pdf`);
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
    ensureTrimtoDir(targetPath);
    const tracesPath = typeof flags.traces === "string" ? flags.traces : undefined;
    const audit = runAudit({ projectPath: targetPath, tracesPath });
    const { configPath, casesPath } = scaffoldBenchConfig(targetPath, audit, outFlag);
    const { configPath: replayCfgPath } = scaffoldReplayConfig(targetPath, audit);
    process.stdout.write(`✔ Scaffolded quality bench config → ${configPath}\n`);
    process.stdout.write(`✔ Starter quality cases → ${casesPath}\n`);
    process.stdout.write(`✔ Scaffolded multi-day timeline replay config → ${replayCfgPath}\n`);
    process.stdout.write(
      `\nNext steps (Dual-Gate Verification):\n` +
        `  1. Gate 1 (Multi-day cost replay, $0 LLM cost): trimto replay . --traces <file>\n` +
        `  2. Gate 2 (Quality replay): customize .trimto/cases.jsonl, then trimto bench . --traces <file>\n` +
        `  3. Merge both into ONE final PDF: trimto audit . --traces <file> --replay .trimto/replays --bench .trimto/runs\n`,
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
        : ensureTrimtoDir(targetPath, "replays");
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
    const { config: loadedConfig, cases } = loadBenchConfig(cfgPath);
    let config = loadedConfig;
    if (flags.budget !== undefined) {
      const parsedBudget = typeof flags.budget === "string" ? Number(flags.budget) : Number.NaN;
      if (!Number.isFinite(parsedBudget) || parsedBudget <= 0) {
        throw new Error(
          `Invalid --budget value "${String(flags.budget)}": expected a positive USD number (e.g. --budget 1.50).`,
        );
      }
      config = { ...loadedConfig, budgetUsd: parsedBudget };
    }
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
        : ensureTrimtoDir(targetPath, "runs");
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

  if (command === "setup" || command === "setup-host") {
    const clients: HostClient[] = [];
    if (flags.claude) clients.push("claude");
    if (flags.codex) clients.push("codex");
    if (flags.agy) clients.push("agy");
    if (clients.length === 0) {
      if (flags.all) {
        clients.push("claude", "codex", "agy");
      } else {
        const detected = detectInstalledAgents().map((a) => a.kind);
        clients.push(...(detected.length > 0 ? detected : (["claude", "codex", "agy"] as HostClient[])));
      }
    }
    const scope = flags.scope === "project" ? "project" : "user";
    const res = setupHostIntegrations({ projectPath: targetPath, clients, scope });
    process.stdout.write(`TrimTo Environment Check\n`);
    process.stdout.write(`  Node.js: ${res.environment.nodeVersion} (requires >=22.18)\n`);
    process.stdout.write(
      `  PDF engine: ${res.environment.chromeBin ? `Chrome/Chromium found (${res.environment.chromeBin})` : "Chrome not found (will fall back to self-contained HTML)"}\n`,
    );
    process.stdout.write(
      `  Detected agent CLIs: ${res.environment.detectedAgents.length > 0 ? res.environment.detectedAgents.join(", ") : "none"}\n\n`,
    );
    for (const item of res.installedSkills) {
      process.stdout.write(`✔ Installed ${item.client} skill (${scope} scope) → ${item.path}\n`);
    }
    process.stdout.write(`\nOptional — register TrimTo MCP for IDE agent sessions (note: \`trimto\` auto-wires MCP automatically):\n`);
    for (const line of res.mcpCliCommands) {
      process.stdout.write(`  ${line}\n`);
    }
    process.stdout.write(`\nOr paste this MCP JSON snippet (agy / Cursor / Windsurf):\n${res.mcpConfigSnippet}\n`);
    return;
  }

  if (command === "demo") {
    const started = performance.now();
    const { audit, bench } = await runBuiltInDemo({ redact: share });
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
          html: renderAuditHtml(audit, { lang, share, elapsedMs }),
          md: renderAuditMarkdown(audit, { lang, share, elapsedMs }),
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

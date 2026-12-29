import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { ensureTrimtoDir } from "../core/trimto-dir.js";
import type { RepoScanResult } from "../core/types.js";
import type { ReportLang } from "../report/explain.js";

export type AgentCliKind = "claude" | "codex" | "agy";
export type AgentSessionMode = "audit" | "fix" | "compare";

export interface TrimtoUserConfig {
  defaultAgent?: AgentCliKind;
}

export interface DetectedAgent {
  readonly kind: AgentCliKind;
  readonly binary: string;
}

export interface AgentSessionSpec {
  readonly agent: AgentCliKind;
  readonly binary: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly mcpMode: "inline_flag" | "registered_cli";
  readonly mcpConfigPath?: string;
  readonly kickoffPrompt: string;
  readonly cleanup: () => void;
}

const USER_CONFIG_PATH = join(homedir(), ".config", "trimto", "config.json");

export function loadUserConfig(configPath: string = USER_CONFIG_PATH): TrimtoUserConfig {
  try {
    if (!existsSync(configPath)) return {};
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<TrimtoUserConfig>;
    if (
      parsed.defaultAgent === "claude" ||
      parsed.defaultAgent === "codex" ||
      parsed.defaultAgent === "agy"
    ) {
      return { defaultAgent: parsed.defaultAgent };
    }
    return {};
  } catch {
    return {};
  }
}

export function saveUserConfig(cfg: TrimtoUserConfig, configPath: string = USER_CONFIG_PATH): void {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
}

export function findBinaryOnPath(bin: string): string | null {
  const probe = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(probe, [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (res.status !== 0) return null;
  const first = (res.stdout ?? "").trim().split(/\r?\n/)[0]?.trim();
  return first || null;
}

export function detectInstalledAgents(): DetectedAgent[] {
  const order: AgentCliKind[] = ["claude", "codex", "agy"];
  const found: DetectedAgent[] = [];
  for (const kind of order) {
    const bin = findBinaryOnPath(kind);
    if (bin) found.push({ kind, binary: bin });
  }
  return found;
}

export function resolveTrimtoCliEntry(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../cli/index.js"),
    resolve(here, "../../dist/src/cli/index.js"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return resolve(process.argv[1] ?? "trimto");
}

export function loadBundledSkillPrompt(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../skills/trimto/SKILL.md"),
    resolve(here, "../../src/skills/trimto/SKILL.md"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return readFileSync(c, "utf8");
  }
  return "";
}

export async function resolveAgentSelection(opts: {
  readonly requestedAgent?: string;
  readonly detected?: DetectedAgent[];
  readonly interactive?: boolean;
  readonly configPath?: string;
}): Promise<DetectedAgent | null> {
  const detected = opts.detected ?? detectInstalledAgents();
  if (opts.requestedAgent) {
    const norm = opts.requestedAgent.toLowerCase();
    if (norm !== "claude" && norm !== "codex" && norm !== "agy") {
      throw new Error(`Unsupported --agent "${opts.requestedAgent}". Choose one of: claude, codex, agy.`);
    }
    const match = detected.find((d) => d.kind === norm);
    if (!match) {
      throw new Error(`Agent CLI "${norm}" was not found on PATH. Install it first or pass another --agent.`);
    }
    return match;
  }

  if (detected.length === 0) return null;
  if (detected.length === 1) return detected[0];

  const cfg = loadUserConfig(opts.configPath);
  if (cfg.defaultAgent) {
    const saved = detected.find((d) => d.kind === cfg.defaultAgent);
    if (saved) return saved;
  }

  const isTty = opts.interactive ?? (Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY));
  if (!isTty) return detected[0];

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write("\nDetected local AI coding agents:\n");
    detected.forEach((d, idx) => {
      process.stdout.write(`  [${idx + 1}] ${d.kind} (${d.binary})\n`);
    });
    const ans = (
      await rl.question(
        `\nSelect default agent [1-${detected.length}] (saved to ~/.config/trimto/config.json; override anytime with --agent): `,
      )
    ).trim();
    const num = Number(ans);
    const chosen =
      Number.isInteger(num) && num >= 1 && num <= detected.length ? detected[num - 1] : detected[0];
    saveUserConfig({ ...cfg, defaultAgent: chosen.kind }, opts.configPath);
    return chosen;
  } finally {
    rl.close();
  }
}

export function ensureCliSkillInstalled(
  agent: AgentCliKind,
  skillContent: string,
): string | null {
  if (!skillContent || agent === "claude") return null;
  const dest =
    agent === "codex"
      ? join(homedir(), ".codex", "skills", "trimto", "SKILL.md")
      : join(homedir(), ".agents", "skills", "trimto", "SKILL.md");
  try {
    if (existsSync(dest) && readFileSync(dest, "utf8") === skillContent) {
      return dest;
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, skillContent, "utf8");
    return dest;
  } catch {
    return null;
  }
}

export function ensureCliMcpRegistered(agent: AgentCliKind, cliEntryPath: string): {
  readonly registered: boolean;
  readonly note?: string;
} {
  if (agent === "claude") {
    return { registered: true, note: "wired inline via --mcp-config" };
  }
  const mcpArgs = [cliEntryPath, "mcp"];
  if (agent === "codex") {
    try {
      const list = execFileSync("codex", ["mcp", "list"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (/\btrimto\b/.test(list)) {
        return { registered: true, note: "already registered in codex" };
      }
    } catch {
      // Fall through to add
    }
    try {
      execFileSync("codex", ["mcp", "add", "trimto", "--", process.execPath, ...mcpArgs], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { registered: true, note: "auto-registered via codex mcp add" };
    } catch (e) {
      return {
        registered: false,
        note: `auto-register failed (${e instanceof Error ? e.message : String(e)})`,
      };
    }
  }
  if (agent === "agy") {
    try {
      const list = execFileSync("agy", ["mcp", "list"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (/\btrimto\b/.test(list)) {
        return { registered: true, note: "already registered in agy" };
      }
    } catch {
      // Fall through to add
    }
    try {
      execFileSync("agy", ["mcp", "add", "trimto", "--", process.execPath, ...mcpArgs], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { registered: true, note: "auto-registered via agy mcp add" };
    } catch (e) {
      return {
        registered: false,
        note: `auto-register failed (${e instanceof Error ? e.message : String(e)})`,
      };
    }
  }
  return { registered: false };
}

function summarizeScanForPrompt(scan: RepoScanResult): string {
  const lines: string[] = [
    `- Target repo: ${scan.projectPath}`,
    `- Files scanned: ${scan.filesScanned} (TS: ${scan.languageCounts.ts}, JS: ${scan.languageCounts.js}, PY: ${scan.languageCounts.py})`,
    `- LLM callsites discovered: ${scan.callsites.length}`,
  ];
  if (scan.logSources.length > 0) {
    lines.push(`- Runtime log/telemetry sources discovered (${scan.logSources.length}):`);
    for (const ls of scan.logSources.slice(0, 6)) {
      const loc = `${ls.file}${ls.line ? `:${ls.line}` : ""}`;
      lines.push(`  * ${ls.name} (${loc})${ls.requiresPermission ? " [requires user authorization]" : " [local]"}`);
      for (const qe of (ls.queryEntrypoints ?? []).slice(0, 2)) {
        lines.push(`    - query entrypoint: ${qe.label} (${qe.file}${qe.line ? `:${qe.line}` : ""})`);
      }
    }
  } else {
    lines.push("- Runtime log/telemetry sources discovered: 0 built-in sinks detected in code.");
  }
  return lines.join("\n");
}

export function detectDefaultBaseBranch(targetPath: string): string {
  try {
    const ref = execFileSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      cwd: targetPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (ref) return ref.replace(/^origin\//, "");
  } catch {
    // Fallback below
  }
  for (const candidate of ["main", "master"]) {
    try {
      execFileSync("git", ["rev-parse", "--verify", candidate], {
        cwd: targetPath,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return candidate;
    } catch {
      // Try next
    }
  }
  return "main";
}

export function buildKickoffPrompt(opts: {
  readonly mode: AgentSessionMode;
  readonly scan: RepoScanResult;
  readonly goal?: string;
  readonly lang: ReportLang;
  readonly baseBranch?: string;
  readonly draftPr?: boolean;
}): string {
  const langRule =
    opts.lang === "zh"
      ? "Communicate with the user and generate all TrimTo PDF reports in Simplified Chinese (`lang: \"zh\"`)."
      : "Communicate with the user and generate all TrimTo PDF reports in English (`lang: \"en\"`) unless the user explicitly switches language.";

  const scanSummary = summarizeScanForPrompt(opts.scan);

  if (opts.mode === "fix") {
    const baseBranch = opts.baseBranch?.trim() || detectDefaultBaseBranch(opts.scan.projectPath);
    const prMode = opts.draftPr ? "draft PR (`gh pr create --draft`)" : "PR (`gh pr create`)";
    const taskLine = opts.goal?.trim()
      ? `Target fix scope: "${opts.goal.trim()}".`
      : "No single finding was specified — run in FULL SEQUENTIAL FIX QUEUE mode: inspect `.trimto/reports/`, `.trimto/replays/`, `.trimto/runs/` (or run a fresh audit first if none exist), list all shippable optimizations ordered by ROI (`VERIFIED · SHIP` + safe `NO REPLAY` fixes; strictly skip `VERIFIED · BLOCKED`), present the ordered PR plan, and execute them ONE BY ONE.";
    return [
      "You are running inside a TrimTo `fix` session with TrimTo's read-only MCP tools connected.",
      langRule,
      "",
      "Pre-scan context:",
      scanSummary,
      `- Default base branch: \`${baseBranch}\``,
      "",
      taskLine,
      "",
      "HARD GIT & PR RULES (NEVER VIOLATE):",
      `- NEVER commit or push directly to \`${baseBranch}\`, \`main\`, or \`master\`.`,
      `- ONE optimization per isolated branch & PR (never bundle multiple unrelated cost optimizations into one PR).`,
      `- Before starting each item, ensure a clean working tree and branch freshly from \`${baseBranch}\`: \`git checkout ${baseBranch} && git checkout -b trimto/fix-<short-slug>\`.`,
      "",
      "Per-item execution loop (repeat cleanly for each optimization in the queue):",
      "1. Inspect the relevant callsite(s) via `inspect_callsite` and implement a minimal, well-scoped patch. Extract compaction/truncation/routing logic into an importable pure function and put high-spend core-path changes behind a feature flag / env switch for instant rollback.",
      `2. Immediately verify the ACTUAL modified code before committing: run TrimTo MCP \`check_code_diff\` (baseRef: "${baseBranch}") + the repo's own typecheck/lint/tests to confirm target issues are resolved with zero new regressions.`,
      "3. For context, cache, compaction, tool, loop, or model changes, run Code-in-the-Loop Dual-Gate verification on the modified code: write a ~25-line `adapter: command` harness importing the modified function (emitting `prefixHash` or `prefixText` for byte-level warm-cache stability) → Gate 1 `run_replay` ($0 LLM cost) → Gate 2 `run_bench` (critical-case hard veto). If ANY gate fails, fix or abort — NEVER open a PR for a regressed change.",
      `4. Commit ONLY the scoped changes on \`trimto/fix-<short-slug>\`, push the branch (\`git push -u origin trimto/fix-<short-slug>\`), and open a ${prMode} against \`${baseBranch}\` whose PR body includes: (a) \`trimto check\` diff summary, (b) Dual-Gate replay + bench metrics, (c) rollback feature flag, and (d) the exact \`trimto compare\` command to verify production bills 24–72h after merge.`,
      `5. Report the PR URL, switch cleanly back to \`${baseBranch}\`, and proceed to the next optimization in the queue.`,
    ].join("\n");
  }

  if (opts.mode === "compare") {
    const taskLine = opts.goal?.trim() ? `Context: "${opts.goal.trim()}".` : "";
    return [
      "You are running inside a TrimTo post-deploy `compare` session with TrimTo's read-only MCP tools connected.",
      langRule,
      "",
      "Pre-scan context:",
      scanSummary,
      taskLine,
      "",
      "Mandatory execution protocol:",
      "1. Ask the user for: (a) the deploy / flag-flip timestamp (or pre/post trace files) and (b) explicit read-only authorization to export numeric production usage logs (tokens, cost, model, functionId, session_id, timestamps — zero prompt text).",
      "2. Once authorized (or once the user provides trace files/text), immediately export/normalize the traces and call TrimTo MCP `compare_traces` (auto-writing a 1-page PDF to `.trimto/reports/compare-<timestamp>.pdf`).",
      "3. Present the traffic-normalized unit cost change (`$/1k calls` + Laspeyres mix-adjusted delta if mix shifted), cache hit rate, avg steps/run, error rate, p95 latency, verdict (`SAVINGS_REALIZED` / `BELOW_EXPECTATION` / `PROD_REGRESSION`), and the PDF link.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  // Default: mode === "audit" (Autonomous end-to-end diagnosis + verification!)
  const goalLine = opts.goal?.trim() ? `User focus: "${opts.goal.trim()}".` : "";
  const hasDetectedLogs = opts.scan.logSources.length > 0;

  if (!hasDetectedLogs) {
    return [
      "Run a TrimTo LLM cost audit using the connected `trimto` MCP tools.",
      langRule,
      "",
      "Pre-scan summary:",
      scanSummary,
      goalLine,
      "",
      "Execution rules (0 built-in log sinks detected in pre-scan):",
      "1. DO NOT stop on Turn 1 to ask permission to export non-existent logs. Immediately do a fast read-only code review (zero `.env` reads, zero paid API calls) to check for indirect LLM invocations (CLI subprocesses like `claude`/`codex`, custom HTTP/SDK wrappers, eval/judge runners) and any hidden local/DB telemetry sinks.",
      "2. If your code review finds a real runtime log source, summarize it and pause once for authorization: [1] Approve read-only export, [2] Supply trace file/text, [3] Code-only audit. Once authorized, run AUTONOMOUS EXECUTION AFTER AUTHORIZATION end-to-end (`audit_with_traces` → Gate 1 `run_replay` → Gate 2 `run_bench` → unified PDF).",
      "3. If NO runtime logs exist in this repo, immediately finish the Code-Level Audit (call `audit_with_traces` without traces + list every concrete code-level waste finding you confirmed with exact `file:line`), NEVER loop on offline instrumentation prep unprompted, and close with 3 crisp next choices: [1] Supply external CSV/JSONL or pasted logs, [2] Fix the code-level waste directly on an isolated PR branch, [3] Add lightweight numeric token/cost logging.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "Run a TrimTo LLM cost audit using the connected `trimto` MCP tools.",
    langRule,
    "",
    "Pre-scan summary:",
    scanSummary,
    goalLine,
    "",
    "Execution rules:",
    "1. FIRST TURN: Concisely summarize the detected callsites, log source(s), and query entrypoint(s), then STOP once to ask for read-only numeric log authorization (timestamps, session_id, run_id, functionId, model, tokens, cost — zero prompt text or `.env` secrets): [1] Approve read-only export, [2] Supply a trace file or paste raw logs, [3] Code-only static audit.",
    "2. AUTONOMOUS EXECUTION AFTER AUTHORIZATION (never pause after initial audit to ask whether to replay): export/normalize traces into `.trimto/traces/` → `audit_with_traces` → Gate 1 `run_replay` ($0) → Gate 2 `run_bench` on `COST_VERIFIED` winners (pause only if an API key is missing; never fake L2 LLM quality benches with `$0` local string scripts and never attach window-cut tests to L0 `toModelOutput` findings) → merge into ONE final PDF via `audit_with_traces(replayPaths, benchPaths)` (never prepend custom HTML cover pages or post-edit TrimTo's PDF).",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildAgentSessionSpec(opts: {
  readonly agent: DetectedAgent;
  readonly mode: AgentSessionMode;
  readonly targetPath: string;
  readonly scan: RepoScanResult;
  readonly cliEntryPath?: string;
  readonly goal?: string;
  readonly lang?: ReportLang;
  readonly model?: string;
  readonly baseBranch?: string;
  readonly draftPr?: boolean;
  readonly registerMcp?: boolean;
  readonly dryRun?: boolean;
}): AgentSessionSpec {
  const root = resolve(opts.targetPath);
  if (!opts.dryRun) ensureTrimtoDir(root, "reports");
  const cliEntryPath = opts.cliEntryPath ?? resolveTrimtoCliEntry();
  const skill = loadBundledSkillPrompt();
  const lang = opts.lang ?? "en";
  const kickoffPrompt = buildKickoffPrompt({
    mode: opts.mode,
    scan: opts.scan,
    goal: opts.goal,
    lang,
    baseBranch: opts.baseBranch,
    draftPr: opts.draftPr,
  });

  const modelArgs = opts.model?.trim() ? ["--model", opts.model.trim()] : [];

  if (opts.agent.kind === "claude") {
    const tmpMcpPath = join(tmpdir(), `trimto-mcp-${process.pid}-${Date.now()}.json`);
    const mcpJson = {
      mcpServers: {
        trimto: {
          command: process.execPath,
          args: [cliEntryPath, "mcp"],
        },
      },
    };
    writeFileSync(tmpMcpPath, JSON.stringify(mcpJson, null, 2), "utf8");
    const args = [
      ...modelArgs,
      "--mcp-config",
      tmpMcpPath,
      ...(skill ? ["--append-system-prompt", skill] : []),
      kickoffPrompt,
    ];
    return {
      agent: "claude",
      binary: opts.agent.binary,
      command: opts.agent.binary,
      args,
      cwd: root,
      mcpMode: "inline_flag",
      mcpConfigPath: tmpMcpPath,
      kickoffPrompt,
      cleanup: () => {
        try {
          if (existsSync(tmpMcpPath)) unlinkSync(tmpMcpPath);
        } catch {
          // Ignore cleanup errors
        }
      },
    };
  }

  if (opts.registerMcp !== false) {
    ensureCliMcpRegistered(opts.agent.kind, cliEntryPath);
  }

  // Sync TrimTo's SKILL.md into the agent's skill directory instead of dumping
  // 150+ lines of internal protocol directly into the user's visible chat bubble.
  const installedSkillPath =
    opts.dryRun || !skill ? null : ensureCliSkillInstalled(opts.agent.kind, skill);
  const cleanKickoffPrompt = installedSkillPath
    ? `${kickoffPrompt}\n\n(Full TrimTo protocol installed at ${installedSkillPath}.)`
    : kickoffPrompt;

  if (opts.agent.kind === "codex") {
    return {
      agent: "codex",
      binary: opts.agent.binary,
      command: opts.agent.binary,
      args: [...modelArgs, "-C", root, cleanKickoffPrompt],
      cwd: root,
      mcpMode: "registered_cli",
      kickoffPrompt,
      cleanup: () => {},
    };
  }

  // agy CLI: `-i` (--prompt-interactive) runs the initial kickoff prompt and stays interactive
  return {
    agent: "agy",
    binary: opts.agent.binary,
    command: opts.agent.binary,
    args: [...modelArgs, "-i", cleanKickoffPrompt],
    cwd: root,
    mcpMode: "registered_cli",
    kickoffPrompt,
    cleanup: () => {},
  };
}

export function launchAgentSession(spec: AgentSessionSpec): Promise<number> {
  return new Promise((resolveExit, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      stdio: "inherit",
      env: process.env,
    });
    child.on("error", (err) => {
      spec.cleanup();
      reject(err);
    });
    child.on("exit", (code) => {
      spec.cleanup();
      resolveExit(code ?? 0);
    });
  });
}

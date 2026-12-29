export type TerminalLineTone = "cmd" | "plain" | "muted" | "ok" | "accent" | "danger" | "info";

export interface TerminalTab {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly meta: string;
  readonly lines: ReadonlyArray<{ readonly tone: TerminalLineTone; readonly text: string }>;
}

export const TERMINAL_TABS: readonly TerminalTab[] = [
  {
    id: "audit",
    label: "trimto",
    command: "trimto",
    meta: "local · read-only MCP · 84 rules",
    lines: [
      { tone: "cmd", text: "$ cd your-ai-repo && trimto" },
      { tone: "muted", text: "Connected to local agent CLI (Claude Code) · 8 read-only MCP tools ready" },
      { tone: "muted", text: "Scanned 142 TS/PY files · 18 LLM callsites · 1 log table discovered" },
      { tone: "info", text: "? Export numeric-only traces (no prompts/text)?  [y/N/csv/static]" },
      { tone: "plain", text: "  Ledger Health   deduped 0 · excluded 0 fixed-quota calls" },
      { tone: "ok", text: "  L0 · Zero Risk  4 findings · replay verified ($3,013/14d provable)" },
      { tone: "info", text: "  L1 · Arch Check 1 finding  · volatile prompt prefix ($2,255 pool)" },
      { tone: "accent", text: "  L2 · Bench Gate 2 findings · 12 cases (6 crit) · 1 shipped, 1 vetoed" },
      { tone: "ok", text: "-> Report written: .trimto/reports/audit-2026-12-28.pdf" },
    ],
  },
  {
    id: "demo",
    label: "trimto demo",
    command: "npx trimto demo -o trimto-demo.pdf",
    meta: "2.41s · 100% offline · $0 API",
    lines: [
      { tone: "cmd", text: "$ npx trimto demo -o trimto-demo.pdf" },
      { tone: "muted", text: "TrimTo Audit · acme-ai-platform (14d · $9,551.76 · 36,600 calls)" },
      { tone: "ok", text: "3.1 [L0 · ZERO UX RISK] Cache Writes Never Reused Within 1h TTL" },
      { tone: "plain", text: "    $4,536 -> After $2,268 · Save $2,268 (S · Timeline Sim)" },
      { tone: "ok", text: "3.2 [L0 · ZERO UX RISK] Mid-Run Cache Zeroing (<5m Warm Drop)" },
      { tone: "plain", text: "    $824 -> After $78.48 · Save $745 (S · Timeline Sim)" },
      { tone: "accent", text: "3.6 [L2 · QUALITY RISK] Ticket Classifier Tiering (gpt-5.4 · 12 cases)" },
      { tone: "ok", text: "    [RECOMMENDED] gpt-5.4-mini   · 12/12 (crit 6/6) · -70.2% · save $1,114-$1,237/mo" },
      { tone: "danger", text: "    [REJECTED]    nano-too-weak  ·  8/12 (crit 2/6) · HARD VETO" },
    ],
  },
  {
    id: "check",
    label: "trimto check",
    command: "trimto check . --base origin/main --fail-on high",
    meta: "~2s · CI git-diff guard · $0 API",
    lines: [
      { tone: "cmd", text: "$ trimto check . --base origin/main --fail-on high" },
      { tone: "muted", text: "Comparing HEAD against origin/main (6 changed files, 2 LLM callsites)" },
      { tone: "danger", text: "FAIL  [L0-14 · HIGH] src/agents/support-copilot.ts:44" },
      { tone: "plain", text: "      Mid-run system prompt mutation zeroes warm prefix (<5m window)" },
      { tone: "danger", text: "FAIL  [L2-01 · HIGH] services/ticket_classifier.py:12" },
      { tone: "plain", text: "      Model upgraded gpt-5.4-mini -> gpt-5.4 (+2.8x input cost/1M)" },
      { tone: "muted", text: "Checked 84 rules in 1.94s · offline · no LLM calls" },
      { tone: "danger", text: "Exit code 1 · 2 blocking regressions detected" },
    ],
  },
  {
    id: "compare",
    label: "trimto compare",
    command: "trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z",
    meta: "Laspeyres mix-adjusted · offline",
    lines: [
      { tone: "cmd", text: "$ trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z" },
      { tone: "muted", text: "Window: 7d pre-deploy vs 7d post-deploy · traffic-mix normalized" },
      { tone: "plain", text: "  Cache hit rate      32.5% -> 72.3%   (+39.8 pp)" },
      { tone: "plain", text: "  Unit cost / call    -27.0%           (Laspeyres $/1k adjusted)" },
      { tone: "plain", text: "  Model tiering       unchanged        (same model, 0 quality drift)" },
      { tone: "ok", text: "  Net monthly rate    -$1,642 to -$1,876 / mo" },
      { tone: "ok", text: "VERDICT: SAVINGS_REALIZED (no rollback triggers fired)" },
    ],
  },
];

export const PROOF_METRICS = [
  {
    value: "32.5% → 72.3%",
    label: "Prompt cache hit rate",
    detail: "Same model, warm prefix restored",
  },
  {
    value: "−27%",
    label: "Unit cost per call",
    detail: "Traffic-mix adjusted on prod logs",
  },
  {
    value: "$1,642–$1,876",
    label: "Verified monthly savings",
    detail: "Single core production AI agent",
  },
  {
    value: "0",
    label: "Quality regressions",
    detail: "Same model, unchanged UX",
  },
] as const;

export type UxTier = "L0" | "L1" | "L2";

export interface ReportRow {
  readonly ref: string;
  readonly tier: UxTier;
  readonly tierLabel: string;
  readonly status: "NO REPLAY" | "UNVERIFIED" | "VERIFIED · SHIP";
  readonly title: string;
  readonly scope: string;
  readonly spend14d: number;
  readonly spendLabel: string;
  readonly afterLow?: number;
  readonly afterHigh?: number;
  readonly afterLabel: string;
  readonly savingsLabel: string;
  readonly basisLabel: string;
  readonly basisCode: "S" | "A" | "B";
  readonly note: string;
  readonly pctText?: string;
}

export const REPORT_MAX_SPEND = 6000;

export const REPORT_ROWS: readonly ReportRow[] = [
  {
    ref: "3.1",
    tier: "L0",
    tierLabel: "L0 · ZERO UX RISK",
    status: "NO REPLAY",
    title: "Cache Writes Never Reused Within 1h TTL Window",
    scope: "generateInsightReport",
    spend14d: 4536,
    spendLabel: "$4,536",
    afterLow: 2268,
    afterHigh: 2268,
    afterLabel: "$2,268",
    savingsLabel: "Save $2,268",
    basisLabel: "Timeline sim (S)",
    basisCode: "S",
    pctText: "−50%",
    note: "Offline multi-day timestamp replay measures exact cache write premium paid without a subsequent warm read inside the active TTL window.",
  },
  {
    ref: "3.2",
    tier: "L0",
    tierLabel: "L0 · ZERO UX RISK",
    status: "NO REPLAY",
    title: "Mid-Run Cache Zeroing Dropping Warm Prefix Within <5 Minutes",
    scope: "support.copilot",
    spend14d: 824,
    spendLabel: "$824",
    afterLow: 78.48,
    afterHigh: 78.48,
    afterLabel: "$78.48",
    savingsLabel: "Save $745",
    basisLabel: "Timeline sim (S)",
    basisCode: "S",
    pctText: "−90%",
    note: "Identical output tokens preserved. Restoring prefix stability within the active 5-minute window eliminates avoidable cold re-reads mid-conversation.",
  },
  {
    ref: "3.3",
    tier: "L0",
    tierLabel: "L0 · ZERO UX RISK",
    status: "NO REPLAY",
    title: "Terminal Error Retries & Stacked Retry Layers Multiplying Failed Spend",
    scope: "generateInsightReport",
    spend14d: 703,
    spendLabel: "$703",
    afterLabel: "—",
    savingsLabel: "Pending",
    basisLabel: "Spend Pool (A)",
    basisCode: "A",
    note: "Unverified spend pool. Lists actual 14d spend on 4xx terminal retries without guessing a percentage before replay verification.",
  },
  {
    ref: "3.4",
    tier: "L0",
    tierLabel: "L0 · ZERO UX RISK",
    status: "UNVERIFIED",
    title: "Oversized Tool Outputs Entering Model Context",
    scope: "support.copilot, generateInsightReport",
    spend14d: 384,
    spendLabel: "$384",
    afterLabel: "—",
    savingsLabel: "Pending",
    basisLabel: "Spend Pool (A)",
    basisCode: "A",
    note: "Lossless output shaping candidate (e.g. stripping unused fields before appending tool payloads into multi-step history).",
  },
  {
    ref: "3.5",
    tier: "L1",
    tierLabel: "L1 · ARCH VERIFY",
    status: "UNVERIFIED",
    title: "Volatile Variables in System Prompt Prefix Breaking Prompt Cache",
    scope: "support.copilot",
    spend14d: 2255,
    spendLabel: "$2,255",
    afterLabel: "—",
    savingsLabel: "Pending",
    basisLabel: "Spend Pool (A)",
    basisCode: "A",
    note: "Dynamic timestamps or session IDs interpolated at the top of the system prompt. Requires prefixHash replay check before claiming savings.",
  },
  {
    ref: "3.6",
    tier: "L2",
    tierLabel: "L2 · QUALITY RISK",
    status: "VERIFIED · SHIP",
    title: "Flagship Model Spend Pool (Quality-Sensitive Tiering Candidate)",
    scope: "generateInsightReport, classify_tickets",
    spend14d: 5899,
    spendLabel: "$5,899",
    afterLow: 1758,
    afterHigh: 2171,
    afterLabel: "$1,758–$2,171",
    savingsLabel: "Save $3,728–$4,141",
    basisLabel: "Bench verified (B)",
    basisCode: "B",
    pctText: "−63%–70%",
    note: "Verified candidate: route ticket triage to gpt-5.4-mini with structured schema (12/12 pass, crit 6/6). Aggressive nano-too-weak candidate was automatically hard-vetoed (crit 2/6).",
  },
  {
    ref: "3.7",
    tier: "L2",
    tierLabel: "L2 · QUALITY RISK",
    status: "UNVERIFIED",
    title: "Cold History Cache-Write Pool (Requires Dual-Gate Replay + Bench)",
    scope: "generateInsightReport",
    spend14d: 4536,
    spendLabel: "$4,536",
    afterLabel: "—",
    savingsLabel: "Pending",
    basisLabel: "Spend Pool (A)",
    basisCode: "A",
    note: "History trimming can affect answer fidelity on long sessions. Held back until both offline cache replay and live quality benchmarks pass.",
  },
];

export interface BenchVariant {
  readonly id: "baseline" | "mid-tier" | "nano-too-weak";
  readonly decision: "BASELINE" | "RECOMMENDED" | "REJECTED";
  readonly name: string;
  readonly model: string;
  readonly description: string;
  readonly passText: string;
  readonly critText: string;
  readonly sampleCost: string;
  readonly costDelta?: string;
  readonly p50: string;
  readonly monthly: string;
  readonly monthlyNote: string;
  readonly vetoReason?: string;
}

export const BENCH_VARIANTS: readonly BenchVariant[] = [
  {
    id: "baseline",
    decision: "BASELINE",
    name: "baseline",
    model: "openai/gpt-5.4",
    description: "Current flagship routing (gpt-5.4)",
    passText: "12/12",
    critText: "crit 6/6",
    sampleCost: "$0.046",
    p50: "1.18s",
    monthly: "$1,763",
    monthlyNote: "affected slice",
  },
  {
    id: "mid-tier",
    decision: "RECOMMENDED",
    name: "mid-tier",
    model: "openai/gpt-5.4-mini",
    description: "Route ticket triage to gpt-5.4-mini (structured schema)",
    passText: "12/12",
    critText: "crit 6/6",
    sampleCost: "$0.014",
    costDelta: "−70.2%",
    p50: "0.49s",
    monthly: "$525–$649",
    monthlyNote: "save $1,114–$1,237",
  },
  {
    id: "nano-too-weak",
    decision: "REJECTED",
    name: "nano-too-weak",
    model: "openai/gpt-4.1-nano",
    description: "Aggressive downgrade + hard truncation (critical-case veto test)",
    passText: "8/12",
    critText: "crit 2/6",
    sampleCost: "$0.0058",
    costDelta: "−87.4%",
    p50: "0.24s",
    monthly: "$223–$377",
    monthlyNote: "blocked",
    vetoReason:
      "Critical case regression (hard veto): billing-outage-critical, duplicate-charge-refund, webhook-500-checkout, sla-breach-escalation",
  },
];

export interface BenchCaseRow {
  readonly id: string;
  readonly critical: boolean;
  readonly baseline: "PASS";
  readonly midTier: "PASS";
  readonly nano: "PASS" | "REGR FAIL";
}

export const BENCH_CASES: readonly BenchCaseRow[] = [
  { id: "billing-outage-critical", critical: true, baseline: "PASS", midTier: "PASS", nano: "REGR FAIL" },
  { id: "duplicate-charge-refund", critical: true, baseline: "PASS", midTier: "PASS", nano: "REGR FAIL" },
  { id: "enterprise-sso-lockout", critical: true, baseline: "PASS", midTier: "PASS", nano: "PASS" },
  { id: "gdpr-data-deletion", critical: true, baseline: "PASS", midTier: "PASS", nano: "PASS" },
  { id: "webhook-500-checkout", critical: true, baseline: "PASS", midTier: "PASS", nano: "REGR FAIL" },
  { id: "sla-breach-escalation", critical: true, baseline: "PASS", midTier: "PASS", nano: "REGR FAIL" },
  { id: "csv-export-question", critical: false, baseline: "PASS", midTier: "PASS", nano: "PASS" },
  { id: "seat-invite-question", critical: false, baseline: "PASS", midTier: "PASS", nano: "PASS" },
  { id: "invoice-pdf-request", critical: false, baseline: "PASS", midTier: "PASS", nano: "PASS" },
  { id: "dark-mode-toggle", critical: false, baseline: "PASS", midTier: "PASS", nano: "PASS" },
  { id: "api-rate-limit-docs", critical: false, baseline: "PASS", midTier: "PASS", nano: "PASS" },
  { id: "timezone-display-pref", critical: false, baseline: "PASS", midTier: "PASS", nano: "PASS" },
];

export const WORKFLOW_STAGES = [
  {
    step: "01",
    title: "Diagnose",
    cmd: "trimto",
    points: [
      "TS/JS & Python AST correlated with logs",
      "84 rules · Ledger Health runs first",
      "Strictly ranked L0 → L1 → L2",
    ],
  },
  {
    step: "02",
    title: "Dual-Gate Verify",
    cmd: "trimto replay + bench",
    points: [
      "Offline multi-day cache & TTL replay",
      "Critical-case quality hard-veto",
      "1 unified Vector A4 PDF report",
    ],
  },
  {
    step: "03",
    title: "Ship PR-by-PR",
    cmd: "trimto fix · check",
    points: [
      "1 verified fix = 1 branch & PR",
      "Real-code prefixHash replay check",
      "~2s offline CI git-diff guard",
    ],
  },
  {
    step: "04",
    title: "Prove in Prod",
    cmd: "trimto compare",
    points: [
      "24h–7d before vs after traces",
      "Laspeyres mix-adjusted $/1k calls",
      "SAVINGS_REALIZED vs ROLLBACK",
    ],
  },
] as const;

export const MCP_TOOLS = [
  "scan_repo",
  "discover_log_sources",
  "inspect_callsite",
  "audit_with_traces",
  "check_code_diff",
  "run_replay",
  "run_bench",
  "compare_traces",
] as const;

export const HONESTY_RULES = [
  {
    num: "01",
    title: "Fix pure waste before touching UX",
    body: "Findings are ordered strictly by user risk. Zero-impact waste (cache drops, duplicate billing, terminal retries) comes before architectural shifts or quality-sensitive model changes.",
  },
  {
    num: "02",
    title: "No guessed savings percentages",
    body: "Duplicate telemetry is deduped and fixed-quota subscriptions excluded before any math runs. Unverified items report their raw spend pool honestly instead of fabricated percentage claims.",
  },
  {
    num: "03",
    title: "Quality regressions are hard-vetoed",
    body: "Prompt, history, and model changes run side by side against baseline on real business cases via trimto bench. Failing a single critical case blocks the change regardless of cost reduction.",
  },
] as const;

export const TIER_CODES = [
  { code: "L0", label: "Zero UX Risk", desc: "Identical outputs expected (cache, duplicates, terminal retries, lossless payloads)." },
  { code: "L1", label: "Arch / Latency Verify", desc: "Structural or latency impact; verify with prefixHash and offline replay first." },
  { code: "L2", label: "Quality Sensitive", desc: "May alter outputs (model tiering, history compaction); live trimto bench required." },
] as const;

export const EVIDENCE_CODES = [
  { code: "E", label: "Exact arithmetic", desc: "Provable directly from billed token and error rows (counterfactual exactness)." },
  { code: "S", label: "Timeline simulation", desc: "Verified through offline multi-day historical log cache and TTL replay." },
  { code: "B", label: "Bench calibrated", desc: "Measured in trimto bench and calibrated against production traffic slices." },
  { code: "A", label: "Spend pool", desc: "Observed addressable spend only; no savings percentage claimed until verified." },
  { code: "L", label: "Ledger health", desc: "Telemetry integrity checks (deduplication, missing attribution, unlisted models)." },
] as const;

export const CATEGORY_LABELS: Record<string, string> = {
  D1_CACHE: "Prompt Caching",
  D2_LOOPS_CONTEXT: "Loops & Context",
  D5_RETRIES_BATCHING: "Retries & Batching",
  D4_MODEL_REASONING: "Models & Reasoning",
  D3_TOOLS_PROMPTS: "Tools & Prompts",
  D7_OBSERVABILITY: "Observability",
  D6_CLIFFS_TIERS: "Cliffs & Tiers",
};

export const CLI_COMMANDS = [
  {
    cmd: "trimto",
    desc: "Run the full audit, offline cache replay, quality checks, and PDF report",
  },
  {
    cmd: "trimto fix",
    desc: "Apply verified fixes on separate branches and open one PR per fix (never pushes to main)",
  },
  {
    cmd: "trimto check --base origin/main",
    desc: "Fast CI cost guard (~2s, offline); fails on high regressions or >= 2× pricier models",
  },
  {
    cmd: "trimto compare",
    desc: "Compare 1–7 days of production logs before and after deploy, adjusted for traffic mix",
  },
  {
    cmd: "trimto rules",
    desc: "List all active built-in (84) and local .trimto/rules/*.mjs plugin rules",
  },
] as const;

export const GITHUB_ACTION_YAML = `name: TrimTo Cost Guard
on: [pull_request]
jobs:
  cost-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: >
          npx trimto check .
          --base origin/\${{ github.base_ref }}
          --fail-on high
          --format markdown`;

export const MORE_CLI_FLAGS = `# Agent, language, and PR controls
trimto --agent codex                          # claude | codex | agy
trimto --lang zh                              # Chinese output (default: en)
trimto fix 3.1 --draft --base main            # Open one fix as a Draft PR
trimto --dry-run                              # Print resolved command and MCP config

# Direct CLI mode (no agent spawned, zero LLM API cost)
trimto audit . --traces traces.csv --replay .trimto/replays --bench .trimto/runs -o final.pdf
trimto audit . --static -o static-audit.pdf
trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z -o post-deploy.pdf

# Optional IDE host skill installation
trimto setup`;

export const STACK_GROUPS = [
  {
    heading: "TypeScript & JavaScript",
    items: ["Vercel AI SDK", "OpenAI SDK", "Anthropic SDK", "Google GenAI"],
  },
  {
    heading: "Python",
    items: ["openai", "anthropic", "google-genai", "litellm", "langchain", "langgraph", "pydantic-ai"],
  },
  {
    heading: "Log Formats & Platforms",
    items: ["CSV", "JSONL", "OpenTelemetry", "Langfuse", "PostHog", "Helicone", "Portkey"],
  },
  {
    heading: "Coding Agent CLIs & Pricing",
    items: ["Claude Code", "Codex CLI", "agy", "OpenAI / Anthropic / Gemini / DeepSeek rates"],
  },
] as const;

export const PRIVACY_ITEMS = [
  {
    title: "100% local execution",
    desc: "No cloud backend, no hosted SaaS dashboard, and zero telemetry uploads.",
  },
  {
    title: "No silent database or .env access",
    desc: "Never reads .env files and asks once before exporting numeric usage logs.",
  },
  {
    title: "Numeric traces only",
    desc: "Token counts, cache buckets, latency, and cost codes — zero prompt or completion text.",
  },
  {
    title: "Git-safe & share-ready",
    desc: "Writes .trimto/.gitignore automatically and supports --share redaction for external PDFs.",
  },
] as const;

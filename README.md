# TrimTo

> **Local-first LLM Cost Diagnosis & Dual-Gate Verification (Multi-Day Cost Replay + Quality Bench) for AI Engineering Codebases (TypeScript/JS & Python)** — deterministic CLI + read-only MCP Server + host skills for **Claude Code**, **Codex CLI**, and **`agy`**.

[中文文档](./README.zh-CN.md)

TrimTo closes the full LLM cost-optimization lifecycle locally — no production proxy gateway, no SaaS lock-in, zero LLM cost for scanning, code checks, multi-day replay, and post-deploy verification:

1. **Diagnose (`trimto audit`)** — Cross-joins your repo's LLM callsites (`file:line`) with runtime usage logs across 7 deterministic detector families (`D1`–`D7`) to pinpoint where money goes and what to fix.
2. **Pre-Merge Verify (`trimto check` + Dual-Gate `trimto replay` & `trimto bench`)** — Verify the **actual modified code** before merging:
   - **Fast Diff Guard (`trimto check`, ~2s, `$0`, CI-ready)**: Diffs modified TS/JS/Python files against `HEAD` / `origin/main` to confirm target issues are resolved and block newly introduced cache killers, pricier model upgrades, unbounded loops, or telemetry blind spots.
   - **Gate 1 — Multi-Day Chronological Cost Replay (`trimto replay`, `$0`)**: Replays days of real production traces in strict `(session_id, timestamp)` order through a stateful two-tier Prefix-Cache + TTL simulator. Supports `prefixHash` byte-level warm-cache stability checks on real modified code, self-calibrates Baseline (`±15%`), and catches warm-prefix evictions and `$0/day` dead rules.
   - **Gate 2 — Isolated Quality Replay (`trimto bench`)**: Runs real A/B comparisons with deterministic assertions, critical-case hard veto, and production-spend anti-exaggeration calibration, merging both gates into **one unified 4-section Vector A4 PDF**.
3. **Post-Deploy Proof (`trimto compare`, `$0`)** — Compare Before vs After production traces (two files or one file + `--split-at <deploy-ISO>`) normalized for traffic volume & feature mix-shift (Laspeyres `$/1k calls`), cache hit rate, steps/run, error rate, and p95 latency → `SAVINGS_REALIZED` / `BELOW_EXPECTATION` / `PROD_REGRESSION` PDF + PR/Slack Markdown card.

---

## How It Works (Permission-First Flow)

TrimTo never reads `.env` secrets or queries your database/observability platforms silently. Every audit follows the same 5-step flow:

```text
1. Scan Codebase (TS/JS & Python AST)
       │
       ▼
2. Detect Existing Log / Telemetry Sinks
   (DB usage tables, OTel gen_ai.*, Langfuse, PostHog, AI Gateway, local logs)
       │
       ▼
3. Locate Query Entrypoints in Repo (read-only, zero secrets touched)
   (DB client / ORM init, query scripts, SDK setup, env var names in .env.example)
       │
       ▼
4. Request Your Authorization to Access Runtime Logs
       ├── Approved ───────────────────────────────► Export numeric logs (no prompt text)
       │                                             ──► Code + Runtime Logs Combined Audit
       └── Declined ─┬─ Supply a log file or paste raw log text ──► Code + Runtime Logs Combined Audit
                     └─ No logs ──────────────────────────────────► Code-Only Static Audit
       │
       ▼
5. Implement & Verify Modified Code Before Merge:
   ├── Fast Diff Guard (`trimto check --base origin/main`, ~2s, $0, CI-ready)
   ├── Gate 1: Multi-Day Chronological Cost Replay (`trimto replay`, $0, supports `prefixHash`)
   └── Gate 2: Isolated Quality Replay (`trimto bench`)
       └──► ONE Unified Final A4 PDF Report (`--replay` + `--bench`)
       │
       ▼
6. Post-Deploy Bill Proof (`trimto compare --traces 14d.csv --split-at <deploy-ISO>`, $0)
   └──► Traffic-Normalized Before vs After PDF & PR/Slack Card (`SAVINGS_REALIZED` / `PROD_REGRESSION`)
```

---

## Quick Start

> Requires **Node.js >= 22.18**.

### Option A — Inside Claude Code, Codex CLI, or `agy` (Recommended)

Let your coding agent drive the full loop — scan callsites, locate query entrypoints, ask your authorization for logs, build repo-specific replay cases, and deliver one verified PDF.

**1. Install the TrimTo workflow skill & register the read-only MCP server:**

```bash
# Install the TrimTo skill into your project (.claude / .codex / .agents)
npx -y github:polebug/trimto setup-host --all

# Register the read-only MCP server
claude mcp add trimto -- npx -y github:polebug/trimto mcp   # Claude Code
codex mcp add trimto -- npx -y github:polebug/trimto mcp    # Codex CLI
```

<details>
<summary>Manual MCP JSON config (for agy / Cursor / Windsurf)</summary>

```json
{
  "mcpServers": {
    "trimto": {
      "command": "npx",
      "args": ["-y", "github:polebug/trimto", "mcp"]
    }
  }
}
```
</details>

**2. Ask your coding agent inside any AI repo:**

> *"Use TrimTo to audit where this repo wastes LLM spend."*

Your agent will scan the codebase, show any detected log sinks & query entrypoints, and stop to ask for your authorization before accessing logs (or let you supply a log file / paste raw log text / run code-only static analysis).

---

### Option B — Standalone CLI (Interactive Flow)

Run one command in your repository:

```bash
npx -y github:polebug/trimto audit .
```

The CLI walks you interactively through Steps 1–4:
1. Scans TS/JS & Python callsites;
2. Lists detected log sources and their located query entrypoints;
3. Prompts you to choose:
   - `[1]` **Approve** — show read-only numeric export commands (zero prompt text) for discovered entrypoints → **Code + Logs audit**;
   - `[2]` **Decline direct access** — enter a local log file path or type `paste` to paste raw CSV / JSONL / OTel log text → **Code + Logs audit**;
   - `[3]` **Decline / no logs** — **Code-only static audit**;
4. Writes the Vector A4 PDF report to `.trimto/reports/audit-<timestamp>.pdf`.

Then, to empirically verify proposed model/context/cache/tool changes before shipping:

```bash
# Scaffold both trimto-replay.yaml (Gate 1) and trimto.yaml + .trimto/cases.jsonl (Gate 2)
npx -y github:polebug/trimto init . --traces traces.csv

# Gate 1 ($0 LLM cost): Multi-day chronological cost & cache-TTL replay
npx -y github:polebug/trimto replay . --traces traces.csv

# Gate 2: Isolated A/B quality bench (customize cases & runner first)
npx -y github:polebug/trimto bench . --traces traces.csv

# Merge Gate 1 + Gate 2 into ONE unified final A4 PDF report
npx -y github:polebug/trimto audit . --traces traces.csv \
  --replay .trimto/replays --bench .trimto/runs -o final-report.pdf

# After editing code (or in GitHub Actions CI): ~2s git-diff regression guard
npx -y github:polebug/trimto check . --base origin/main --fail-on high

# 24h-7d after shipping: prove normalized unit cost actually dropped in production ($0)
npx -y github:polebug/trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z -o post-deploy.pdf
```

> **Preview without a repo (10s offline demo, zero API keys):**
> ```bash
> npx -y github:polebug/trimto demo -o trimto-demo.pdf
> ```

---

## CLI Reference

| Command / Flag | Description |
|---|---|
| `trimto audit [path]` | Interactive permission-first audit (Code × Logs or static fallback) → A4 PDF |
| `trimto check [path]` | Fast git-diff AST cost regression guard (`--base origin/main --fail-on high`, ~2s, `$0`) |
| `trimto scan [path]` | Fast read-only AST inventory of LLM callsites, log sources & query entrypoints |
| `trimto init [path]` | Scaffold `trimto-replay.yaml` (Gate 1) + `trimto.yaml` & `.trimto/cases.jsonl` (Gate 2) |
| `trimto replay [path]` | Gate 1 (`$0` LLM cost): Multi-day chronological prefix-cache & TTL cost replay (`COST_VERIFIED` / `COST_REGRESSION` / `ZERO_IMPACT` / `MODEL_MISMATCH`) |
| `trimto bench [path]` | Gate 2: Isolated Quality A/B benchmark (`IMPROVED` / `NEUTRAL_OR_TRADEOFF` / `REGRESSED` / `INCOMPLETE`) |
| `trimto compare` | Post-deploy Before vs After bill verification (`--before/--after` or `--traces --split-at <ISO>`, `$0`) |
| `trimto setup-host --all` | Install host skill for Claude Code, Codex CLI & `agy` and print MCP registration commands |
| `trimto demo -o demo.pdf` | Offline TS + Python fixture with synthetic traces & finding-bound replay verdict |
| `--traces <file>` | Pass an exported trace file directly (JSONL, CSV, OTel `gen_ai.*`, Langfuse, PostHog, Helicone) |
| `--replay <path>` | Merge `trimto replay` `result.json` (or `.trimto/replays`) into one unified final report |
| `--bench <path>` | Merge `trimto bench` `result.json` (or `.trimto/runs`) into one unified final report |
| `--static` | Skip the interactive log-authorization prompt and run code-only static analysis |
| `--share` | Redact repo name, file paths, feature/run/case IDs for public sharing |
| `--lang <en\|zh>` | Report language (default: `en`) |
| `-o, --out <path>` | Output file path (`.pdf`, `.md`, `.html`, `.json`) |

---

## Supported Stack & Privacy

- **Codebases**: TypeScript/JavaScript (Vercel AI SDK, OpenAI SDK, Anthropic SDK, Google GenAI / Vertex) and Python (`openai`, `anthropic`, `google-genai`, `litellm`, `langchain`/`langgraph`, `pydantic-ai`).
- **Runtime Logs**: Auto-mapped JSONL/CSV (including Postgres/ClickHouse exports or pasted raw log text), OpenTelemetry GenAI (`gen_ai.*` / Vercel AI SDK `ai.*`), Langfuse, PostHog (`$ai_generation`), Helicone/Portkey.
- **Pricing Catalog**: Built-in public API list prices (Anthropic disjoint cache-read/5m/1h-write + 200k cliffs, OpenAI inclusive cache-read + 272k cliffs, Google Gemini, DeepSeek). Override or add custom/internal gateway aliases locally in `~/.config/trimto/prices.json`, or pass authoritative `cost_usd` in trace exports.
- **Privacy**: 100% local execution, zero telemetry upload, never reads `.env` values, and built-in `--share` redaction for public case studies.

## License

Apache-2.0 — see [LICENSE](./LICENSE).

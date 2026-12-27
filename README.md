# TrimTo

> **Local-first LLM Cost Diagnosis & Dual-Gate Verification (Multi-Day Cost Replay + Quality Bench) for AI Engineering Codebases (TypeScript/JS & Python)** — deterministic CLI + read-only MCP Server + host skills for **Claude Code**, **Codex CLI**, and **`agy`**.

[中文文档](./README.zh-CN.md)

TrimTo closes the full LLM cost-optimization loop locally — no production proxy gateway, no SaaS lock-in, zero LLM cost for scanning:

1. **Where does LLM spend go?** — Cross-joins your repo's LLM callsites (`file:line`) with runtime usage logs by business feature / `functionId`, model, and token bucket.
2. **Where is money wasted & how to fix it?** — 7 deterministic detector families (`D1`–`D7`) locate prompt-cache killers, missing Anthropic `cacheControl`, 1h TTL overpays, cold-history cache write thrash, runaway loops, oversized tool outputs, eager tool schemas, flagship over-provisioning, nested retries, long-context cliffs, and telemetry blind spots.
3. **Did the fix actually save money over real traffic without breaking quality?** — **Dual-Gate Verification** merges back into **one unified 4-section Vector A4 PDF** (`VERIFIED · SHIP` / `VERIFIED · BLOCKED` / `UNVERIFIED` / `NO REPLAY`):
   - **Gate 1 — Multi-Day Chronological Cost Replay (`trimto replay`, `$0` LLM cost)**: Replays several days of real production traces in strict `(session_id, timestamp)` order through a stateful Prefix-Cache + TTL simulator. Calibrates its Baseline against your real billed dollars first, then catches **warm-prefix eviction regressions** (a change that looks cheaper per call yet costs *more* over 4 days) and **$0/day speculative rules**.
   - **Gate 2 — Isolated Quality Replay (`trimto bench`)**: Runs real A/B prompt/model comparisons with deterministic assertions and a **critical-case hard veto** so savings never ship at the expense of broken outputs.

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
5. Dual-Gate Verification:
   ├── Gate 1: Multi-Day Chronological Cost Replay (`trimto replay`, $0 LLM cost)
   └── Gate 2: Isolated Quality Replay (`trimto bench`)
       └──► ONE Unified Final A4 PDF Report (`--replay` + `--bench`)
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
| `trimto scan [path]` | Fast read-only AST inventory of LLM callsites, log sources & query entrypoints |
| `trimto init [path]` | Scaffold `trimto-replay.yaml` (Gate 1) + `trimto.yaml` & `.trimto/cases.jsonl` (Gate 2) |
| `trimto replay [path]` | Gate 1 (`$0` LLM cost): Multi-day chronological prefix-cache & TTL cost replay (`COST_VERIFIED` / `COST_REGRESSION` / `ZERO_IMPACT` / `MODEL_MISMATCH`) |
| `trimto bench [path]` | Gate 2: Isolated Quality A/B benchmark (`IMPROVED` / `NEUTRAL_OR_TRADEOFF` / `REGRESSED` / `INCOMPLETE`) |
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

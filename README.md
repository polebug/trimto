# TrimTo

> **Agent-First LLM Cost Diagnosis, Code-Change Guard & Post-Deploy Bill Verification for AI Engineering Codebases (TypeScript/JS & Python)** — connects directly to your local **Claude Code**, **Codex CLI**, or **`agy` CLI** with 8 read-only deterministic MCP tools.

[中文文档](./README.zh-CN.md)

TrimTo closes the full LLM cost-optimization lifecycle locally — no proxy gateway, no SaaS lock-in, no extra LLM API keys to configure, and zero silent `.env` or database access:

1. **Autonomous Audit & Dual-Gate Verification (`trimto`)** — Connects directly to your local coding agent (`claude` / `codex` / `agy`) in your terminal, auto-wires TrimTo's read-only MCP server, asks once for read-only numeric log authorization, and then **autonomously runs the full loop**: schema-adapted log export → `D1`–`D7` Code × Logs diagnosis → **Gate 1 (`trimto replay`, `$0` LLM cost)** multi-day stateful prefix-cache replay → **Gate 2 (`trimto bench`)** critical-case quality verification → **ONE unified Vector A4 PDF**.
2. **Code Implementation & Pre-Merge Verification (`trimto fix` / `trimto check`)** — Implement an optimization and verify the **actual modified code** before opening a PR: `~2s` git-diff AST regression guard (`trimto check`, CI-ready) + Code-in-the-Loop `prefixHash` byte-level warm-cache replay + quality hard-veto.
3. **Post-Deploy Bill Proof (`trimto compare`)** — Verify 24h–7d after deploy whether normalized unit cost (`$/1k calls`, Laspeyres mix-adjusted) actually dropped in production without step inflation or error spikes → 1-page A4 PDF & PR/Slack card (`SAVINGS_REALIZED` / `BELOW_EXPECTATION` / `PROD_REGRESSION`).

---

## Quick Start (2 Commands)

> Requires **Node.js >= 22.18** and any local coding agent CLI (**`claude`**, **`codex`**, or **`agy`**).

```bash
# 1. Install once
npm i -g github:polebug/trimto

# 2. Enter any AI repository and run TrimTo
cd your-ai-repo
trimto
```

**What happens automatically when you run `trimto`:**
1. Detects your installed agent CLI (`claude` / `codex` / `agy`; if multiple are installed, asks once and saves your default to `~/.config/trimto/config.json`, overridable anytime via `--agent`).
2. Auto-wires TrimTo's 8 read-only MCP tools to your local binary (~40ms startup, zero manual JSON editing) and writes `.trimto/.gitignore` so local PDF reports & traces are never accidentally committed to git.
3. Runs a fast AST pre-scan and launches an interactive session **right inside your current terminal**:
   - **Step 1 (Only required pause)**: Lists discovered LLM callsites, log sinks, and query entrypoints, and asks for read-only numeric log authorization (`[1]` approve export / `[2]` provide file or paste logs / `[3]` code-only static audit).
   - **Steps 2–5 (Fully autonomous)**: Once authorized, the agent exports & normalizes numeric logs (zero prompt text), runs `audit_with_traces`, **automatically runs Gate 1 (`run_replay`, `$0`) & Gate 2 (`run_bench`)**, and delivers **one final verified Vector A4 PDF** in `.trimto/reports/`.

> **10-second offline preview (no agent CLI or API keys required):**
> ```bash
> trimto demo -o trimto-demo.pdf
> ```

---

## Daily Commands

### Interactive Agent Workflows (Default — English; pass `--lang zh` for Chinese)

| Command | What TrimTo Does |
|---|---|
| `trimto [path]` | Full autonomous audit: pre-scan → ask log authorization once → Code × Logs audit → Gate 1 multi-day replay (`$0`) → Gate 2 quality bench → unified A4 PDF |
| `trimto fix [target]` | **One-finding-per-PR rollout** (never pushes to `main`): runs through verified fixes sequentially (or a single target like `trimto fix 3.1`), branching `trimto/fix-*`, verifying the actual modified code (`check_code_diff` + `prefixHash` `run_replay` + `run_bench`), and opening separate PRs (`--draft` supported) |
| `trimto compare` | Post-deploy production verification: export authorized before/after traces → traffic-normalized unit cost & Laspeyres mix-shift check → 1-page verification PDF |
| `--base <branch>` | Base branch for `trimto fix` PRs (auto-detected `main`/`master`) or git ref for `trimto check` |
| `--draft` | Open `trimto fix` PRs as drafts (`gh pr create --draft`) |
| `--agent <claude\|codex\|agy>` | Pick a specific local agent CLI for this session |
| `--model <model>` | Forward a model override to the underlying agent CLI |
| `--dry-run` | Print the resolved agent command, MCP wiring, and kickoff prompt without spawning |

### Headless / CI Deterministic Commands (`$0` LLM Cost, Zero Agent Spawned)

```bash
# GitHub Actions / PR cost regression guard (~2s, exits 1 on high regressions or >=2x pricier models)
trimto check . --base origin/main --fail-on high --format markdown

# Post-deploy production bill verification from a single continuous trace file
trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z --expect .trimto/replays/latest/result.json -o post-deploy.pdf

# Deterministic single-shot audit / replay / bench for scripts
trimto audit . --traces traces.csv --replay .trimto/replays --bench .trimto/runs -o final-report.pdf
trimto audit . --static -o static-audit.pdf
trimto replay . --traces traces.csv
trimto bench . --traces traces.csv
```

<details>
<summary>Using TrimTo inside an existing IDE agent session (optional)</summary>

If you already live inside Claude Code / Codex / `agy` / Cursor and want TrimTo registered there directly, run:

```bash
trimto setup   # Installs SKILL.md to user scope (~/.claude, ~/.codex, ~/.agents — zero repo pollution) + prints MCP commands
```
</details>

---

## Architecture: Player vs Read-Only Referee

- **Your Local Coding Agent (`claude` / `codex` / `agy`)** handles everything that requires dynamic judgment: reading arbitrary repository log schemas, exporting & normalizing numeric traces after your authorization, implementing minimal code patches, writing ~25-line real-code `adapter: command` hooks (`prefixHash`), and drafting business-specific `cases.jsonl`.
- **TrimTo's Deterministic Engine (8 Read-Only MCP Tools)** owns everything LLMs get wrong: TS/JS & Python AST scanning (`scan_repo`, `inspect_callsite`, `discover_log_sources`), token-bucket pricing & `D1`–`D7` attribution (`audit_with_traces`), git-diff AST regression checks (`check_code_diff`), two-tier stateful Prefix-Cache + TTL multi-day replay with `±15%` baseline self-calibration (`run_replay`), critical-case hard-veto quality benchmarking with production calibration (`run_bench`), and traffic-normalized post-deploy bill proof (`compare_traces`).

---

## Supported Stack & Privacy

- **Codebases**: TypeScript/JavaScript (Vercel AI SDK, OpenAI SDK, Anthropic SDK, Google GenAI / Vertex) and Python (`openai`, `anthropic`, `google-genai`, `litellm`, `langchain`/`langgraph`, `pydantic-ai`).
- **Runtime Logs**: CSV / JSONL (Postgres/ClickHouse exports or pasted log text), OpenTelemetry GenAI (`gen_ai.*` / Vercel AI SDK `ai.*`), Langfuse, PostHog (`$ai_generation`), Helicone / Portkey.
- **Pricing Catalog**: Built-in public list prices (Anthropic disjoint cache-read/5m/1h-write + 200k cliffs, OpenAI inclusive cache-read + 272k cliffs, Google Gemini, DeepSeek). Unlisted/custom gateway models auto-fit empirical rates from `cost_usd`, or can be overridden in `~/.config/trimto/prices.json`.
- **Privacy**: 100% local execution, zero telemetry upload, never reads `.env` values, auto-writes `.trimto/.gitignore`, and built-in `--share` redaction for public case studies.

## License

Apache-2.0 — see [LICENSE](./LICENSE).

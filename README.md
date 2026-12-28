<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/trimto-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/trimto.svg" />
    <img src="./docs/assets/trimto.svg" alt="TrimTo" width="248" />
  </picture>
</p>

<h3 align="center">Trim the token waste. Keep the quality.</h3>

<p align="center">
  Audit LLM spend across code and logs, generate an actionable report, verify fixes with real-log replay, and ship only proven savings.
</p>

<p align="center">
  <a href="https://github.com/polebug/trimto/actions/workflows/ci.yml"><img src="https://github.com/polebug/trimto/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-FF5E18?style=flat-square" alt="Apache-2.0 License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.18-475569?style=flat-square" alt="Node >= 22.18" />
  <img src="https://img.shields.io/badge/Rules-84%20built--in-171613?style=flat-square" alt="84 built-in rules" />
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#why-trimto">Why TrimTo</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#rules-and-plugins">Rules</a> ·
  <a href="#commands-and-ci">CLI &amp; CI</a> ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<br/>

<p align="center">
  <img src="./docs/assets/report-showcase.png" alt="TrimTo audit summary, quality benchmark verification, and CLI output" width="100%" />
</p>

<p align="center">
  <em>Sample report generated locally via <code>trimto demo</code> (14-day synthetic workload: 36,600 calls, $9,552 spend).</em>
</p>

> [!IMPORTANT]
> **Production test (anonymized multi-agent SaaS, `$10k+/mo` LLM spend)**
> - Found `L0` mid-run cache drops and `<5m` cache misses with zero prompt or UX changes.
> - Verified `$1,300–$2,300/mo` in real savings on core workflows while keeping response and conversation quality intact.

---

## Why TrimTo?

As AI agents grow more complex, tools pile up, contexts get longer, and LLM costs rise quickly. Cutting spend safely requires more than guesswork or ad-hoc prompt edits.

TrimTo brings four engineering safeguards into one local workflow:

1. **Battle-tested audit rules.** 84 built-in rules cover real LLM cost leaks across prompt caching, MCP and tool payloads, agent loops, RAG pipelines, multimodal inputs, retries, and model selection. Findings are ranked `L0 → L1 → L2` so you fix zero-risk waste first.
2. **Clear, actionable audit reports.** TrimTo maps production spend directly to modules and code callsites, showing before-and-after spend ranges, exact accounting basis, and concrete fixes in a shareable PDF report.
3. **Real-log replay verification.** Instead of guessing savings percentages, TrimTo replays your multi-day historical logs locally (`$0`) to measure how cache hit rates and TTLs actually behave before you change production.
4. **Conversation quality control.** Any change that touches prompts, history, or models is benchmarked against real business cases, ensuring response accuracy and conversation quality do not drop before a PR merges.

---

## Quick Start

Requires **Node.js `>= 22.18`** and one local coding agent CLI (**`claude`**, **`codex`**, or **`agy`**).

```bash
npm i -g github:polebug/trimto
cd your-ai-repo
trimto
```

> [!TIP]
> Want to preview a full report offline first? Run `trimto demo -o trimto-demo.pdf`. It uses built-in sample data and needs no agent CLI or API key.

**How a run works:**
1. TrimTo connects to your local `claude`, `codex`, or `agy` CLI and registers its 8 read-only MCP tools automatically.
2. It scans your codebase to find LLM callsites and log tables, and adds `.trimto/.gitignore` so local reports stay out of git.
3. It asks once before exporting numeric usage logs. You can approve export, pass a local CSV/JSONL file, or run a code-only scan.
4. It runs the audit, replays multi-day cache behavior locally, runs quality benchmarks on critical cases, and writes one PDF report to `.trimto/reports/`.

**Cost of running TrimTo:** Audit, cache replay (`replay`), CI checks (`check`), and post-deploy comparison (`compare`) run locally at `$0`. Only quality benchmarks (`bench`) call live models, protected by a `--budget` cap (default `$5`).

---

## How It Works

LLMs are good at reading and editing code, but bad at token pricing and cache math. TrimTo splits the work:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workflow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workflow-light.svg" />
    <img src="./docs/assets/workflow-light.svg" alt="TrimTo 4-stage workflow: Diagnose, Verify, Ship PR-by-PR, Prove in Prod" width="100%" />
  </picture>
</p>

- **Your local coding agent** reads your log schemas, exports numeric traces after you approve, writes code fixes, builds test cases, and opens PRs.
- **TrimTo's local engine** handles deterministic checks: AST scanning, token pricing, multi-day cache replay, quality gating, and post-deploy bill comparison.

---

## How TrimTo Ranks and Counts Savings

### 1. UX-first priority (`L0 → L1 → L2`)

Findings are ordered by risk to users so you fix pure waste first:

| Tier | User impact | Examples | Required check |
|---|---|---|---|
| **`L0`** | None (identical output) | Mid-run cache drops, `<5m` cache misses, duplicate calls, MCP double payloads, retry storms | Code + logs or `$0` replay |
| **`L1`** | Architecture or latency | Volatile prompt prefixes, mutating tool lists, 20+ unused tools, per-item LLM loops | `$0` replay + smoke check |
| **`L2`** | Output quality | Model downgrades, lower reasoning budgets, history trimming, step caps | Cache replay + live quality bench |

### 2. Clear accounting (`E / S / A / B`)

TrimTo never guesses savings with arbitrary percentages. Every figure carries its source:

- **`E` (Exact):** Direct waste proven by arithmetic, such as duplicate requests, failed 4xx retries, or Batch API discounts.
- **`S` (Simulated):** Multi-day cache and TTL replay over historical timestamps (`$0`).
- **`A` (Addressable pool):** Total spend affected by a finding, shown without guessed savings until tested.
- **`B` (Benchmarked):** Production-calibrated savings from paired baseline vs. candidate runs.

Before calculating savings, TrimTo also runs a **Ledger Health** check. It deduplicates telemetry, excludes fixed-quota subscriptions, separates unpriced custom models, and flags uninstrumented calls.

---

## Rules and Plugins

Run `trimto rules` to list all active rules. TrimTo ships with **84 built-in rules** (`37 L0`, `24 L1`, `17 L2`, and `6 Ledger Health`), covering every rule in the 2026 taxonomy (`L0-01..41`, `L1-01..24`, `L2-01..17`, `D7.1–D7.2`). Highlights:

| ID | Tier | Basis | What it catches |
|---|:---:|:---:|---|
| `L0-10` / `11` | `L0` | `S` | **Anthropic cache limits:** >4 breakpoints, 5m before 1h TTL, and 20-block lookback drops |
| `L0-14` / `15` | `L0` | `S` | **Cache drops and warm misses:** mid-run cache zeroing and `<5m` cross-run misses |
| `L0-16` / `17` | `L0` | `S` | **Wrong cache TTL:** compares `5m`, `1h`, and `off` against actual inter-request gaps |
| `L0-25`–`29` | `L0` | `A` | **Lossless payload bloat:** TOON/TSV tabular JSON, MCP double payloads, and oversized tool outputs |
| `L0-32`–`37` | `L0` | `E` | **Retry and error storms:** 4xx retries, stacked retry layers, repeating tool errors, and unchanged file reads |
| `L1-01`–`15` | `L1` | `A` | **Agent harness architecture:** volatile prefixes, `prepareStep` mutation, MCP Tool Search, PTC, and subagent isolation |
| `L1-16`–`22` | `L1` | `A` | **RAG and multimodal pipelines:** high chunk overlap, `topK` overfetch, missing reranker, and Gemini Agentic Video |
| `L2-01`–`17` | `L2` | `A` | **Quality-gated spend pools:** flagship model tiering, OpenAI/Claude/Gemini thinking budgets, history compaction, and vision/video resolution |

### Custom rules and contributions

- **Private repo rules:** Drop `.mjs` rule files into `.trimto/rules/` and TrimTo loads them automatically. Disable any built-in rule via `disableRules` in `trimto.config.mjs`.
- **Contribute a built-in rule:** Scaffold a rule and test template with one command. See [CONTRIBUTING.md](./CONTRIBUTING.md).

```bash
npm run new-rule -- --id L0-42 --slug my-cost-rule --tier L0 --basis E
```

---

## Commands and CI

| Command | Description |
|---|---|
| `trimto [path]` | Run the full audit, cache replay, quality bench, and PDF report |
| `trimto fix [target]` | Roll out verified fixes one PR at a time on `trimto/fix-*` branches (never pushes to `main`) |
| `trimto check . --base origin/main` | Fast CI cost-regression check (`~2s`, `$0`); exits `1` on high regressions or `>= 2×` pricier models |
| `trimto compare` | Compare 24h–7d production traces before and after deploy, normalized for traffic and mix shift |
| `trimto rules` | List all active built-in and local plugin rules |

### GitHub Actions PR guard (`~2s`, `$0`)

```yaml
# .github/workflows/trimto-check.yml
name: TrimTo Cost Guard
on: [pull_request]
jobs:
  cost-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npx github:polebug/trimto check . --base origin/${{ github.base_ref }} --fail-on high --format markdown
```

<details>
<summary><strong>More flags and standalone CLI commands</strong></summary>

```bash
# Language, agent, and PR options
trimto --lang zh                                   # Chinese output (default: en)
trimto --agent codex                               # Choose agent CLI: claude | codex | agy
trimto fix 3.1 --draft --base main                 # Open one fix as a Draft PR
trimto --dry-run                                   # Print the resolved command and MCP config without launching

# Direct CLI commands (no agent spawned, $0)
trimto audit . --traces traces.csv --replay .trimto/replays --bench .trimto/runs -o final.pdf
trimto audit . --static -o static-audit.pdf
trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z -o post-deploy.pdf
```

</details>

<details>
<summary><strong>Use inside an existing IDE agent session (optional)</strong></summary>

```bash
trimto setup   # Installs SKILL.md to user scope (~/.claude, ~/.codex, ~/.agents)
```

</details>

<details>
<summary><strong>Custom model pricing</strong></summary>

TrimTo includes current public list prices for OpenAI, Anthropic, Google Gemini, and DeepSeek. To use custom or negotiated rates, override them in `~/.config/trimto/prices.json`.

</details>

---

## Supported Stack and Privacy

- **Codebases:** TypeScript/JavaScript (Vercel AI SDK, OpenAI SDK, Anthropic SDK, Google GenAI) and Python (`openai`, `anthropic`, `google-genai`, `litellm`, `langchain`, `langgraph`, `pydantic-ai`).
- **Logs:** CSV, JSONL, OpenTelemetry GenAI (`gen_ai.*`, `ai.*`), Langfuse, PostHog (`$ai_generation`), Helicone, and Portkey.
- **Privacy:**
  - Runs 100% locally with no cloud backend or telemetry.
  - Never reads `.env` values or queries databases without your approval.
  - Uses numeric token and latency logs only; no prompt or completion text is exported.
  - Writes `.trimto/.gitignore` automatically and supports `--share` to redact names before sharing reports.

## Contributing and License

Rule proposals, bug reports, and PRs are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md) and the [Rule Proposal Template](./.github/ISSUE_TEMPLATE/rule-proposal.yml).

Licensed under the [Apache-2.0 License](./LICENSE).

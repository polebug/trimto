<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/trimto-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/trimto.svg" />
    <img src="./docs/assets/trimto.svg" alt="TrimTo" width="248" />
  </picture>
</p>

<h3 align="center">Trim the token waste. Keep the quality.</h3>

<p align="center">
  Find real LLM waste across code and logs, verify every fix by replay, and ship only provable savings.
</p>

<p align="center">
  <a href="https://github.com/polebug/trimto/actions/workflows/ci.yml"><img src="https://github.com/polebug/trimto/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-FF5E18?style=flat-square" alt="Apache-2.0 License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.18-475569?style=flat-square" alt="Node >= 22.18" />
  <img src="https://img.shields.io/badge/Rules-36%20built--in-171613?style=flat-square" alt="36 built-in rules" />
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#why-trimto">Why TrimTo</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#36-built-in-rules--custom-plugins">Rules</a> ·
  <a href="#daily-commands--ci-guard">CLI &amp; CI</a> ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<br/>

<p align="center">
  <img src="./docs/assets/report-showcase.png" alt="TrimTo Vector A4 PDF Optimization Summary, Gate 2 Quality Hard-Veto Verification, and CLI output" width="100%" />
</p>

<p align="center">
  <em>Reproducible offline demo generated locally via <code>trimto demo</code> from synthetic fixtures (14d · 36,600 calls · $9,552 spend).</em>
</p>

> [!IMPORTANT]
> **Production Validation (Anonymized SaaS Deployment · `~$10k/mo` LLM spend)**
> - Caught `L0` mid-run prompt-cache zeroing and warm `<5m` prefix misses with **zero prompt or UX changes**.
> - Dual-Gate `trimto bench` verified **`$1,300–$2,300/mo` in real savings** (6/6 critical production cases passed) while **hard-vetoing** an aggressive `-91%` truncation candidate that silently failed 6/6 critical cases.

---

## Why TrimTo?

Most teams hit the same three walls when trying to cut LLM bills:

- **Observability tools show charts, not code fixes.** Dashboards tell you a route spent more this week, not which prompt prefix broke caching or which handler dumped 96 KB into every agent step.
- **Asking an LLM to "audit my token usage" hallucinates savings.** Generic agents guess `"save 40–60%"` with invented math, miss cache TTL mechanics, and recommend changes that never move the real bill.
- **Naive cuts degrade quality and get rolled back.** Dropping history turns or downgrading models looks cheap in isolation, until critical edge cases silently break in production.

TrimTo **complements** your observability stack and local coding agent — reading their logs, driving your agent, and acting as a deterministic referee before any optimization ships:

| Capability | Observability *(Langfuse, Helicone)* | AI Gateway *(LiteLLM, Portkey)* | Raw Coding Agent *(Claude / Codex)* | **TrimTo** |
|---|:---:|:---:|:---:|:---:|
| Zero runtime proxy / latency | ✓ | — | ✓ | **✓** |
| Maps bill spikes to exact AST callsites | — | — | Partial | **✓** |
| Deterministic cache & TTL replay (`$0`) | — | — | — | **✓** |
| Quality hard-veto before opening PRs | — | — | — | **✓** |
| Post-deploy traffic-normalized bill proof | — | — | — | **✓** |

---

## Quick Start

> **Requires:** Node.js `>= 22.18` and one local coding agent CLI (**`claude`**, **`codex`**, or **`agy`**).

```bash
# 1. Install globally
npm i -g github:polebug/trimto

# 2. Run inside any TypeScript/JS or Python AI repository
cd your-ai-repo
trimto
```

> [!TIP]
> **Want a 10-second offline preview using built-in synthetic fixtures (no agent CLI or live model calls)?**
> ```bash
> trimto demo -o trimto-demo.pdf
> ```

**What happens when you run `trimto`:**
1. **Auto-connects** to your local `claude` / `codex` / `agy` CLI and wires TrimTo's 8 read-only MCP tools (~40ms startup, zero manual JSON).
2. **Pre-scans your repo** via AST to locate LLM callsites, log sinks, and query entrypoints — and writes `.trimto/.gitignore` so local traces and PDFs never leak into git.
3. **Asks once for read-only numeric log authorization** (`[1]` export numeric usage logs / `[2]` pass a local CSV or JSONL / `[3]` static code-only audit). Never reads `.env` values or prompt text.
4. **Runs the full loop autonomously** — Code × Logs diagnosis (`$0`) → Gate 1 multi-day prefix-cache replay (`$0`, no API keys) → Gate 2 live quality bench (calls your real model/code under a `--budget` cap, default `$5`, to verify zero quality regression) → **one unified Vector A4 PDF** in `.trimto/reports/`.

---

## How It Works

TrimTo separates **judgment** from **accounting**: your local coding agent is the **Player**, and TrimTo's deterministic engine is the **Read-Only Referee**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workflow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workflow-light.svg" />
    <img src="./docs/assets/workflow-light.svg" alt="TrimTo 4-Stage Closed Loop: Diagnose, Dual-Gate Verify, Ship PR-by-PR, Prove in Prod" width="100%" />
  </picture>
</p>

- **Player (your local coding agent)** handles dynamic repo work: reading arbitrary DB/telemetry schemas, exporting numeric-only traces after your approval, writing minimal patches, and authoring business-specific test cases.
- **Read-Only Referee (TrimTo's 8 deterministic MCP tools)** handles everything LLMs get wrong: AST scanning, exact token-bucket pricing, `±15%` self-calibrated multi-day prefix-cache replay, critical-case quality hard-veto, and Laspeyres mix-adjusted post-deploy bill proof.

---

## Why You Can Trust the Numbers

### 1. UX-First Priority (`L0 → L1 → L2`)

Findings are strictly ranked so engineers eliminate pure waste before ever touching user-facing behavior:

| Tier | User Impact | Examples | Gate Required |
|---|---|---|---|
| **`L0`** | **Zero UX risk** — identical model output | Mid-run cache zeroing, warm `<5m` misses, duplicate billed calls, MCP double payloads, terminal error retry storms | AST + Trace / `$0` Replay |
| **`L1`** | **Architecture / latency verify** | Volatile prefix variables, `prepareStep` tool mutation, eager 20+ tool binding, per-item LLM loops | `$0` Replay + Smoke Check |
| **`L2`** | **Quality / UX sensitive** | Model tiering, reasoning budget reduction, history compression, step caps | **Mandatory Dual-Gate** (`replay` + `bench` hard-veto) |

### 2. Zero Magic Percentages (`E / S / A / B`)

TrimTo never multiplies spend by guessed percentages like `"assume 50% savings"`. Every dollar carries its exact accounting basis:

- **`E` (Exact Counterfactual)** — provable arithmetic floor (e.g., exact duplicate billed requests, terminal 4xx retry spend, Batch API `-50%`).
- **`S` (Timeline Simulation)** — deterministic multi-day chronological cache & TTL replay (`$0` LLM cost).
- **`A` (Addressable Spend Pool)** — honest spend pool without fabricated savings until verified via Dual-Gate replay/bench.
- **`B` (Verified Bench)** — production-calibrated savings measured against paired baseline vs. candidate runs with critical-case hard veto.

### 3. Ledger Health First

Before computing a single dollar of savings, TrimTo audits your billing ledger itself — deduplicating telemetry events (`providerRequestId`), isolating fixed-quota subscriptions (`$0` marginal cash), routing unlisted model rates into an honest `unallocated` bucket, and surfacing uninstrumented dark spend.

---

## 36 Built-in Rules & Custom Plugins

Inspect every active rule locally with `trimto rules`. Highlights from the 36 built-in rules (`17 L0 · 7 L1 · 7 L2 · 5 Ledger Health`):

| ID | Tier | Basis | What It Catches |
|---|:---:|:---:|---|
| `L0-14` | `L0` | `S` | **Mid-run cache zeroing** dropping a warm prefix mid-loop within `<5m` |
| `L0-15` | `L0` | `S` | **Warm `<5m` cross-run cache misses** on the same session & scope |
| `L0-16` / `17` | `L0` | `S` | **Suboptimal cache write TTL** (`5m` vs `1h` vs `off`) via chronological gap replay |
| `L0-28` | `L0` | `A` | **MCP double payload** forwarding both `content` and `structuredContent` into input |
| `L0-29` | `L0` | `A` | **Oversized tool outputs** re-read across downstream turns (lossless `toModelOutput`) |
| `L0-32` / `33` | `L0` | `E` | **Terminal error retry storms** & inner tool failures burning loop steps |
| `L1-01` | `L1` | `A` | **Volatile variables** (timestamps, UUIDs, tenant IDs) breaking system prompt prefixes |
| `L2-01` | `L2` | `A` | **Flagship model spend pools** queued for paired `trimto bench` tiering verification |

### Write Private Org Rules or Contribute Built-in Rules

- **Private repo plugins:** drop any `.mjs` rule in `.trimto/rules/` and TrimTo auto-loads it on every `audit`, `check`, and `rules` run (configure `disableRules` in `trimto.config.mjs`).
- **Contribute to TrimTo:** scaffold, implement, and test a new built-in rule in one command — see [CONTRIBUTING.md](./CONTRIBUTING.md):

```bash
npm run new-rule -- --id L0-42 --slug my-cost-rule --tier L0 --basis E
```

---

## Daily Commands & CI Guard

| Command | What It Does |
|---|---|
| `trimto [path]` | Full autonomous audit → `$0` cache replay → quality bench → unified Vector A4 PDF |
| `trimto fix [target]` | **One-finding-per-PR rollout** (never pushes to `main`): branches `trimto/fix-*`, verifies real modified code (`check_code_diff` + `prefixHash` replay + bench), and opens separate PRs |
| `trimto check . --base origin/main` | **~2s CI cost-regression guard** (`$0` LLM cost): exits `1` on high-severity regressions or `>= 2×` pricier models |
| `trimto compare` | **Post-deploy bill proof** (24h–7d before vs. after): traffic-normalized Laspeyres `$/1k calls` → `SAVINGS_REALIZED` / `BELOW_EXPECTATION` / `PROD_REGRESSION` |
| `trimto rules` | List all active built-in + local plugin rules with UX tiers and proof basis |

### GitHub Actions PR Cost Guard (~2s, `$0` LLM Cost)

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
<summary><strong>Headless CLI commands &amp; advanced flags</strong></summary>

```bash
# Language, agent, and PR options
trimto --lang zh                                   # Chinese report & prompts (default: en)
trimto --agent codex                               # Pick agent CLI: claude | codex | agy
trimto fix 3.1 --draft --base main                 # Roll out one finding as a Draft PR
trimto --dry-run                                   # Inspect resolved agent command & MCP wiring

# Deterministic headless commands ($0 LLM cost, no agent spawned)
trimto audit . --traces traces.csv --replay .trimto/replays --bench .trimto/runs -o final.pdf
trimto audit . --static -o static-audit.pdf
trimto compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z -o post-deploy.pdf
```

</details>

<details>
<summary><strong>Use TrimTo inside an existing IDE agent session (Claude Code / Codex / agy / Cursor)</strong></summary>

```bash
trimto setup   # Installs SKILL.md to user scope (~/.claude, ~/.codex, ~/.agents — zero repo pollution)
```

</details>

<details>
<summary><strong>Custom model pricing overrides</strong></summary>

TrimTo ships with up-to-date public list prices (OpenAI GPT-5/4o + Responses 2h/8h background discounts, Anthropic Claude 4.6/4.5 disjoint cache read + 5m/1h writes, Google Gemini, DeepSeek). Unlisted or enterprise-negotiated rates can be overridden locally in `~/.config/trimto/prices.json`.

</details>

---

## Supported Stack & Privacy

- **Codebases:** TypeScript / JavaScript (Vercel AI SDK, OpenAI SDK, Anthropic SDK, Google GenAI / Vertex) and Python (`openai`, `anthropic`, `google-genai`, `litellm`, `langchain` / `langgraph`, `pydantic-ai`).
- **Runtime Logs:** CSV / JSONL (Postgres / ClickHouse exports or pasted log text), OpenTelemetry GenAI (`gen_ai.*` / Vercel AI SDK `ai.*`), Langfuse, PostHog (`$ai_generation`), Helicone, and Portkey.
- **Privacy Guarantees:**
  - **100% local execution** — zero SaaS backend, zero telemetry upload.
  - **Never reads `.env` values** or silently queries databases without explicit approval.
  - **Numeric-only trace exports** — no user prompts or completions required for cost attribution.
  - **Safe by default** — auto-writes `.trimto/.gitignore` and supports `--share` full redaction for external case studies.

## Contributing & License

Rule proposals, bug reports, and PRs are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) and the [Rule Proposal Template](./.github/ISSUE_TEMPLATE/rule-proposal.yml).

Licensed under the [Apache-2.0 License](./LICENSE).

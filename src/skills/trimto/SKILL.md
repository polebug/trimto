---
name: trimto
description: >-
  Audit an AI engineering codebase (TypeScript/JS & Python) and its runtime LLM
  usage logs via a permission-first flow and Dual-Gate Verification (Gate 1:
  multi-day chronological cost replay with $0 LLM cost via trimto replay;
  Gate 2: semantic quality replay via trimto bench). Compatible with Claude
  Code, Codex CLI, and agy.
---

# TrimTo — AI Engineering LLM Cost Diagnosis & Dual-Gate Verification Workflow

Use this skill whenever the user asks to find where an AI application / agent codebase wastes LLM tokens or API spend, optimize prompts/caching/tools/model routing/compaction, or verify that a cost optimization genuinely saves money in production without breaking quality.

## Core Principles

1. **Audit the engineering codebase, NOT the developer's IDE logs.** Target the repository's own LLM SDK callsites, prompts, tool schemas, agent loops, and runtime LLM telemetry.
2. **Agent handles arbitrary repo schemas & policy glue; TrimTo handles deterministic math.** When a repo uses custom log/table column names, YOU (the agent) read the repo's schema and export/transform into TrimTo's standard CSV/JSONL columns (`timestamp`, `session_id`, `run_id`, `function_id`, `model_id`, `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `cost_usd`). Never guess dollar savings or prefix-cache TTL math by hand — always run TrimTo's deterministic engines.
3. **Zero silent secret/database access.** Never read `.env` values or query a database/observability API without the user's explicit authorization.
4. **Dual-Gate Verification before shipping:**
   - **Gate 1 — Multi-Day Chronological Cost Replay (`trimto replay`, $0 LLM cost):** For ANY stateful context, compaction, cache TTL, window-move, loop-cap, or model-routing change, replay 3–7 days of real timestamped sessions through TrimTo's stateful Prefix-Cache + TTL simulator FIRST. Verify BOTH that Baseline fits real prod `cost_usd` (`|fitError| <= 15%`) AND that the candidate yields real net `$/day` savings (catching warm-prefix evictions and `$0/day` dead rules that single-shot evals miss!).
   - **Gate 2 — Semantic Quality Replay (`trimto bench`, real LLM calls):** Verify on representative edge cases with critical-case hard veto that output quality did not regress.

## Step-by-Step Procedure

### Step 1: Scan Codebase, Detect Log Sinks & Locate Query Entrypoints
Run TrimTo's read-only scan FIRST (via MCP `scan_repo`, or CLI `trimto scan . --json`):
1. Inventory all **LLM callsites** (`file:line`, SDK, model, `functionId`, tools, telemetry coverage).
2. Inspect detected **`logSources`** and their **`queryEntrypoints`** (DB clients, SDK init files, query scripts, `.env.example` variable names — zero secrets read).
- **Do NOT jump straight to a static-only report** — complete the Step 2 authorization gate first.

### Step 2: Request Explicit User Authorization for Runtime Logs (Mandatory Gate)
Present the discovered log source(s), query entrypoint(s), and the exact **read-only, numeric-only query/export command** (tokens, cost, model, `functionId`, `session_id`, timestamps only — zero prompt text or PII). Ask the user to choose:
- **Approved**: Run the authorized read-only export (aliasing non-standard repo columns via `SQL AS` or a lightweight converter to TrimTo's standard columns) → proceed to **Step 3A**.
- **Declined**: Offer both fallbacks explicitly:
  - **Fallback 1 (User supplies logs)**: Accept a local exported file OR pasted raw log text (`tracesPath` / `tracesText`) → proceed to **Step 3A**.
  - **Fallback 2 (No logs)**: Proceed to **Step 3B (Code-Only Static Audit)**.

### Step 3: Run Diagnosis (`audit_with_traces`)
- **Step 3A — Code + Runtime Logs Combined Audit**: call `audit_with_traces` with `tracesPath` or `tracesText` (or CLI `trimto audit . --traces <file>`).
- **Step 3B — Code-Only Static Audit**: call `audit_with_traces` without traces (or CLI `trimto audit . --static`).

### Step 4: Dual-Gate Verification (`trimto replay` + `trimto bench`)
For every `UNVERIFIED` finding worth optimizing:
1. **Gate 1 — Multi-Day Chronological Cost Replay (`run_replay` / `trimto replay`, $0 LLM cost)**:
   - Use `adapter: builtin` for standard policies (`window_cut`, `cold_compaction`, `cache_ttl`, `long_context_cap`, `step_cap`, `model_swap`), OR write a small local glue script (`adapter: command`) that imports the repo's **actual production policy function** so TrimTo simulates the exact code that will ship!
   - Check `baselineFitErrorPct` (`MODEL_MISMATCH` if uncalibrated) and inspect `COST_VERIFIED` vs `COST_REGRESSION` (warm-prefix evictions, cache-write surges, overhead) vs `ZERO_IMPACT` (`$0/day` rules to delete!).
   - Drop any policy that fails Gate 1 BEFORE spending LLM tokens on Gate 2!
2. **Gate 2 — Semantic Quality Replay (`run_bench` / `trimto bench`)**:
   - Configure `trimto.yaml` (`targetRootKey`, `title`, variant `description`s, `overheadCostPerCallUsd` if applicable) + `.trimto/cases.jsonl` with critical assertions.
   - Run `run_bench(tracesPath)` or `trimto bench . --traces <file>` to confirm zero critical regressions (`IMPROVED`).

### Step 5: Generate ONE Unified Final Report & Apply Verified Changes
- Re-run `audit_with_traces` with `replayPaths` and `benchPaths` (or CLI `trimto audit . --traces <file> --replay .trimto/replays --bench .trimto/runs -o final-report.pdf`).
- Only promote changes that clear **BOTH** gates (plus safe `NO REPLAY` plumbing fixes); explicitly drop `COST_REGRESSION`, `ZERO_IMPACT`, and quality-`REGRESSED` candidates.

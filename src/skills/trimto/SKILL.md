---
name: trimto
description: >-
  Full-lifecycle LLM cost optimization & verification for AI engineering
  codebases (TypeScript/JS & Python): permission-first Code × Logs audit,
  pre-merge Code Diff guard (trimto check), Dual-Gate Verification (Gate 1:
  $0 multi-day chronological cost replay with prefixHash stability via
  trimto replay; Gate 2: semantic quality replay via trimto bench), and
  post-deploy production bill verification (trimto compare). Compatible with
  Claude Code, Codex CLI, and agy.
---

# TrimTo — Full-Lifecycle LLM Cost Diagnosis, Code-Change Guard & Production Verification

Use this skill whenever the user asks to:
- Audit where an AI application / agent codebase wastes LLM tokens or API spend;
- Implement a cost optimization (caching, compaction, tool truncation, loop caps, model routing) and verify the **actual modified code** before opening a PR;
- Verify after deployment whether a shipped change actually reduced normalized production unit cost (`$/1k calls`, `$/run`) or should be rolled back.

## Core Principles

1. **Audit the engineering codebase, NOT the developer's IDE logs.** Target the repository's own LLM SDK callsites, prompts, tool schemas, agent loops, and runtime LLM telemetry.
2. **Player vs Referee separation:** YOU (the coding agent) handle dynamic understanding, schema translation, code editing, and glue scripts. TrimTo remains a **read-only deterministic referee** for AST scanning, pricing, stateful prefix-cache TTL simulation, critical-case quality veto, and Before/After bill math.
3. **Zero silent secret/database access.** Never read `.env` values or query a database/observability API without the user's explicit authorization.
4. **Verify the ACTUAL modified code before merging — and verify production bills after shipping.**

---

## Workflow A: Full Diagnosis & Optimization Loop

### Step 1: Scan Codebase, Detect Log Sinks & Locate Query Entrypoints
Call MCP `scan_repo` (or CLI `trimto scan . --json`):
1. Inventory all LLM callsites (`file:line`, SDK, model, `functionId`, tools, telemetry coverage).
2. Inspect detected `logSources` and `queryEntrypoints` (DB clients, SDK init files, query scripts, `.env.example` variable names — zero secrets read).

### Step 2: Request Explicit User Authorization for Runtime Logs (Mandatory Gate)
Present the discovered log source(s), query entrypoint(s), and the exact **read-only, numeric-only export query** (tokens, cost, model, `functionId`, conversation/user-level `session_id`, timestamps — zero prompt text or PII). Ask the user to choose:
- **Approved**: Run the authorized read-only export (aliasing non-standard repo columns into TrimTo's standard columns: `occurred_at`, `session_id`, `run_id`, `function_id`, `model_id`, `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `cost_usd`) → **Step 3A**.
- **Declined**: Offer both fallbacks:
  - **Fallback 1**: User supplies a local trace file or pastes raw log text (`tracesPath` / `tracesText`) → **Step 3A**.
  - **Fallback 2**: No logs → **Step 3B (Code-Only Static Audit)**.

### Step 3: Run Diagnosis (`audit_with_traces`)
- **Step 3A**: Call `audit_with_traces` with `tracesPath` or `tracesText` (or `trimto audit . --traces <file>`).
- **Step 3B**: Call `audit_with_traces` without traces (or `trimto audit . --static`).

### Step 4: Dual-Gate Verification (`run_replay` + `run_bench`)
For every `UNVERIFIED` finding worth optimizing:
1. **Gate 1 — Multi-Day Chronological Cost Replay (`run_replay` / `trimto replay`, $0 LLM cost)**:
   - Use `adapter: builtin` to quickly test ideas (`window_cut`, `cold_compaction`, `cache_ttl`, `long_context_cap`, `step_cap`, `model_swap`), OR `adapter: command` to wrap the repo's real policy function.
   - Verify `|baselineFitErrorPct| <= 15%` (if `MODEL_MISMATCH` warns that `session_id` is per-run instead of per-conversation/user, re-export grouped by `user_id` / `conversation_id`).
   - Drop any `COST_REGRESSION` (warm-prefix evictions, cache-write surges, overhead) or `ZERO_IMPACT` (`$0/day`) candidate BEFORE spending LLM tokens on Gate 2!
2. **Gate 2 — Semantic Quality Replay (`run_bench` / `trimto bench`)**:
   - Build representative `.trimto/cases.jsonl` (mark non-negotiable business invariants `critical: true`) and run `run_bench(tracesPath)` to verify zero critical regressions (`IMPROVED`).

### Step 5: Generate ONE Unified Report (`audit_with_traces` with `replayPaths` + `benchPaths`)
- Merge Gate 1 + Gate 2 back into a single Vector A4 PDF (`trimto audit . --traces <file> --replay .trimto/replays --bench .trimto/runs -o final-report.pdf`).

---

## Workflow B: Direct Code Implementation & Pre-Merge Verification (Code-in-the-Loop)

Whenever the user asks to **directly implement a cost optimization** (or just finished editing LLM code):

1. **Implementation discipline**:
   - Keep changes minimal and scoped (one optimization per PR).
   - Extract compaction / truncation / routing policy into a **pure, importable function** so it can be verified directly against real traces instead of a YAML proxy.
   - Put high-spend core-path changes behind a feature flag / env switch for instant rollback.
2. **Fast Static Diff Guard (~2s, $0) — `check_code_diff` / `trimto check`**:
   - Run `check_code_diff` (or `trimto check . --base HEAD`, or `--base origin/main` before opening a PR).
   - Confirm the target finding moved to `resolved` and **zero new `regressions` or unintended `pricier` model shifts** were introduced.
3. **Code-in-the-Loop Multi-Day Replay ($0) — `run_replay` with `prefixHash`**:
   - For context, caching, compaction, or routing changes: write a tiny ~25-line `adapter: command` harness that imports the **actual modified repository function** and emits `prefixHash` (or `prefixText`, which TrimTo SHA-256 hashes byte-for-byte) plus `prefixTokens`.
   - Run `run_replay` on 3–7 days of real sessions — if the actual modified code mutates even 1 character of a warm prefix, TrimTo immediately flags the real warm-prefix eviction regression!
4. **Code-in-the-Loop Quality Check + Repo Tests**:
   - Run the repo's own `typecheck` / tests AND `trimto bench` (`adapter: command` calling the modified function) to ensure zero critical regressions.
5. **Hand off Post-Deploy Command**:
   - In your PR summary, include the `trimto check` + Dual-Gate evidence AND give the user the exact `trimto compare` command to run 24–72h after rollout.

---

## Workflow C: Post-Deploy Production Bill Verification (`compare_traces` / `trimto compare`, $0)

24h–7d after deploying an optimization or flipping a canary flag:
- Ask the user for authorization (or accept exported traces) and call MCP `compare_traces` (or CLI `trimto compare --traces 14d.csv --split-at <deploy-ISO> --expect <replay-result.json> -o post-deploy-verify.pdf`, or `--before pre.csv --after post.csv`).
- Inspect the traffic-normalized `$/1k calls` (and Laspeyres mix-adjusted delta if `MIX_SHIFT_WARNING` fires), `Cache Hit %`, `Avg Steps / Run`, `Error Rate`, and `P95 Latency`:
  - `SAVINGS_REALIZED` → share the 1-page PDF / Markdown card as closed-loop ROI proof.
  - `BELOW_EXPECTATION` → diagnose which cost bucket (`cache_write`, `output`, `steps`) underperformed.
  - `PROD_REGRESSION` → immediately recommend turning off the feature flag or rolling back.

---
name: trimto
description: >-
  Audit an AI engineering codebase (TypeScript/JS & Python) and its runtime LLM
  usage logs via a strict permission-first flow (scan code -> detect log sinks
  -> locate query entrypoints -> request user authorization -> combined or
  code-only audit -> finding-bound replay verification). Compatible with Claude
  Code, Codex CLI, and agy.
---

# TrimTo — AI Engineering LLM Cost Diagnosis & Verification Workflow

Use this skill whenever the user asks to find where an AI application / agent codebase wastes LLM tokens or API spend, optimize prompts/caching/tools/model routing, or verify that a cost optimization did not regress product quality.

## Core Principles

1. **Audit the engineering codebase, NOT the developer's IDE logs.** Target the repository's own LLM SDK callsites, prompts, tool schemas, agent loops, and runtime LLM telemetry.
2. **Deterministic numbers first, semantic judgment second.** Always run TrimTo's deterministic scanner/auditor before reasoning about spend or savings—never guess token totals or dollar numbers by hand.
3. **Zero silent secret/database access.** Never read `.env` values or query a database/observability API without the user's explicit authorization.
4. **Verify before shipping — never claim blind savings.** Any optimization that changes model routing, reasoning effort, context/history compaction, tool payload truncation, or step limits MUST be empirically verified via `trimto bench` on representative replay cases with critical-case assertions before rollout.

## Step-by-Step Procedure

### Step 1: Scan Codebase, Detect Log Sinks & Locate Query Entrypoints
Run TrimTo's read-only scan FIRST (via MCP `scan_repo`, or CLI `trimto scan . --json`):
1. **Inventory LLM callsites** (`file:line`, SDK, model, `functionId`, tools, telemetry coverage).
2. **Check whether runtime logs exist** (`logSources`: database usage tables, OpenTelemetry hooks, Langfuse, PostHog `$ai_generation`, AI Gateway / Helicone, or local trace files).
3. **Inspect located query entrypoints** (`logSources[].queryEntrypoints`: DB client/ORM init files, SDK setup files, repo query scripts, and env var names from `.env.example` — zero secrets read). If needed, inspect the cited entrypoint file (read-only, never `.env`) so you know the exact read-only query path.
- **Do NOT jump directly to a static-only report yet**—complete the Step 2 authorization gate first.

### Step 2: Request Explicit User Authorization for Runtime Logs (Mandatory Gate)
Present what Step 1 found:
- The detected log/telemetry source(s) (`file:line`) and their located **query entrypoint(s)**;
- The exact **read-only, numeric-only query/export command** (tokens, cost, model, `functionId`, timestamps only — zero prompt text or PII).

Then ask the user to choose:
- **Approved**: Run the authorized read-only export via that query entrypoint → proceed to **Step 3A (Code + Runtime Logs Combined Audit)**.
- **Declined** (or no direct access): Offer both fallbacks explicitly:
  - **Fallback 1 (User supplies logs)**: Ask if the user wants to provide a local exported file (CSV / JSONL / OTel / Langfuse / PostHog) OR **paste raw log text** directly → pass `tracesPath` or `tracesText` into **Step 3A (Code + Runtime Logs Combined Audit)**.
  - **Fallback 2 (No logs)**: Proceed to **Step 3B (Code-Only Static Audit)**.

### Step 3: Run Diagnosis (`audit_with_traces`)
- **Step 3A — Code + Runtime Logs Combined Audit**: call `audit_with_traces` with `tracesPath` or `tracesText` (or CLI `trimto audit . --traces <file>`) to produce the full **`<N>d Spend → After Fix → Est. Savings`** report.
- **Step 3B — Code-Only Static Audit**: call `audit_with_traces` without `tracesPath`/`tracesText` (or CLI `trimto audit . --static`) to report code-level waste and show how to connect telemetry.
- Classify findings by verification need:
  - **Requires Replay Verification (`UNVERIFIED`)**: changes to model tier, reasoning budget, prompt/history compaction, tool payload truncation, or agent step caps.
  - **No Replay Needed (`NO REPLAY`)**: pure engineering/instrumentation fixes that do not alter output semantics (e.g., removing nested manual retry loops, wiring missing `functionId` telemetry, fixing cache-key stability or TTL config).

### Step 4: Run Finding-Bound Replay A/B Benchmarks (`trimto bench`)
For every `UNVERIFIED` finding worth optimizing:
- Call `inspect_callsite(path, file, line)` (or read cited files) to design concrete candidate optimizations (plus an optional aggressive control variant to verify the quality gate catches real regressions).
- Configure `trimto.yaml` (`trimto init --traces <file>`) with `targetRootKey`, `title`, plain-language candidate `description`s, `overheadCostPerCallUsd` (or runner `overheadCostUsd`) when the variant adds summarizer/router/lookup calls, and representative cases in `.trimto/cases.jsonl` with critical assertions (`json_schema`, `tool_called`, `custom_command`).
- Run `run_bench` (MCP, passing `tracesPath` for trace-anchored calibration) or `trimto bench . --traces <file>` to obtain an isolated `IMPROVED` / `NEUTRAL_OR_TRADEOFF` / `REGRESSED` / `INCOMPLETE` verdict with production-calibrated monthly savings (never raw unanchored stress-case extrapolation).

### Step 5: Generate ONE Unified Final Report & Apply Verified Changes
- Re-run `audit_with_traces` with `benchPaths` (MCP) or CLI `trimto audit . --traces <file> --bench .trimto/runs -o final-report.pdf` to merge all bench receipts back into **one unified report**, updating every finding row in-place (`VERIFIED · SHIP` / `VERIFIED · BLOCKED` / `UNVERIFIED` / `NO REPLAY`) and embedding detailed `(4) Replay Verification Results` inside each finding dossier.
- Promote **only** `VERIFIED · SHIP` candidates and safe `NO REPLAY` engineering fixes; explicitly drop `VERIFIED · BLOCKED` candidates.

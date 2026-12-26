---
name: trimto
description: >-
  Audit an AI engineering codebase (TypeScript/JS & Python) and its runtime LLM
  usage logs to find where LLM API spend is wasted, verify cost-vs-quality
  proposals via isolated finding-bound replay A/B benchmarks, and generate one
  unified final report. Compatible with Claude Code, Codex CLI, and agy.
---

# TrimTo — AI Engineering LLM Cost Diagnosis & Verification Workflow

Use this skill whenever the user asks to find where an AI application / agent codebase wastes LLM tokens or API spend, optimize prompts/caching/tools/model routing, or verify that a cost optimization did not regress product quality.

## Core Principles

1. **Audit the engineering codebase, NOT the developer's IDE logs.** Target the repository's own LLM SDK callsites, prompts, tool schemas, agent loops, and runtime LLM telemetry.
2. **Deterministic numbers first, semantic judgment second.** Always run TrimTo's deterministic scanner/auditor before reasoning about spend or savings—never guess token totals or dollar numbers by hand.
3. **Never silently access credentials or production databases.** When TrimTo discovers a database table, Langfuse, PostHog, or gateway log source, **stop and ask the user for explicit permission** before running any read-only query or export.
4. **Verify before shipping — never claim blind savings.** Any optimization that changes model routing, reasoning effort, context/history compaction, tool payload truncation, or step limits MUST be empirically verified via `trimto bench` on representative replay cases with critical-case assertions before rollout.

## Step-by-Step Procedure

### Step 1: Scan Repository & Discover Runtime Metric/Log Sources (Do NOT Skip to Static Report)
Run TrimTo's read-only scan FIRST (via MCP `scan_repo`, or CLI `trimto scan . --json`):
- Inventory all **LLM Callsites** (`file:line`, SDK, model, `functionId`, tools, telemetry coverage).
- Inspect every discovered **`logSources`** entry (database usage tables, OpenTelemetry hooks, Langfuse, PostHog `$ai_generation`, AI Gateway / Helicone, or local trace files).
- **Do NOT immediately generate a static-only report yet**—always complete the Step 2 permission handshake first so the audit combines **Code + Runtime Metrics/Logs** whenever available.

### Step 2: Request Explicit User Permission for Runtime Metrics & Logs (Mandatory Gate)
- **If runtime telemetry/billing sources were discovered**:
  - Present the exact sources found (`file:line`) and the **read-only, prompt-free export command** (numeric token/cost/model/`functionId` columns only—zero user PII or prompt text).
  - Explicitly ask the user for permission to run that read-only export (or ask them to supply a local CSV/JSONL/OTel export file).
- **If no built-in log source was found in code**:
  - Still ask the user if they have a provider/gateway billing or usage export (CSV/JSONL/OTel/Langfuse/PostHog) they want analyzed together with the codebase.
- **Only proceed to Static-Only fallback** when the user explicitly declines log access OR confirms no runtime usage/billing data exists.

### Step 3: Combined Code × Trace Audit (or Static-Only Fallback)
- **Primary Path (User authorized / provided logs)**: run `audit_with_traces` (MCP) with `tracesPath`, or CLI `trimto audit . --traces <file>`, to produce the initial **`<N>d Spend → After Fix → Est. Savings`** PDF/Markdown report.
- **Fallback Path (User declined OR no runtime data exists)**: run `audit_with_traces` without `tracesPath` (or CLI `trimto audit . --static`) to produce a static code-level report and observability setup guide.
- Classify findings by verification need:
  - **Requires Replay Verification (`UNVERIFIED`)**: findings where a fix changes model tier, reasoning budget, prompt/history compaction, tool payload truncation, or agent step caps.
  - **No Replay Needed (`NO REPLAY`)**: pure engineering/instrumentation fixes that do not alter model output semantics (e.g., removing nested manual retry loops, wiring missing `functionId` telemetry, fixing cache-key stability or TTL config).

### Step 4: Run Finding-Bound Replay A/B Benchmarks (`trimto bench`)
For every `UNVERIFIED` finding worth optimizing:
- Call `inspect_callsite(path, file, line)` (or read the cited files directly) to design concrete candidate optimizations (and optionally an aggressive control variant to verify the quality gate catches real regressions).
- Configure `trimto.yaml` (`trimto init`) with:
  - `targetRootKey`: the exact finding `rootKey` being verified (so TrimTo attaches results directly to that finding's section),
  - `title`: concise human-readable experiment title,
  - `description` on baseline and every candidate: plain-language description of what each variant actually changes,
  - representative replay cases in `.trimto/cases.jsonl` with critical assertions (`json_schema`, `tool_called`, `custom_command`).
- Run `run_bench` (MCP) or `trimto bench .` to obtain an isolated `IMPROVED` / `NEUTRAL_OR_TRADEOFF` / `REGRESSED` / `INCOMPLETE` verdict.

### Step 5: Generate ONE Unified Final Report & Apply Verified Changes
- Re-run `audit_with_traces` with `benchPaths` (MCP) or CLI `trimto audit . --traces <file> --bench .trimto/runs -o final-report.pdf` to merge all bench receipts back into **one unified report**, updating every finding row in-place (`VERIFIED · SHIP` / `VERIFIED · BLOCKED` / `UNVERIFIED` / `NO REPLAY`) and embedding detailed `(4) Replay Verification Results` inside each finding dossier.
- Promote **only** `VERIFIED · SHIP` candidates and safe `NO REPLAY` engineering fixes; explicitly drop `VERIFIED · BLOCKED` candidates (e.g., models or aggressive truncations that regressed critical cases or increased cost per pass).

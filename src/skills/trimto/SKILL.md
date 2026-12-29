---
name: trimto
description: >-
  Autonomous, agent-driven LLM cost diagnosis, Dual-Gate verification, and
  post-deploy bill verification for AI engineering codebases (TypeScript/JS &
  Python). Powered by TrimTo's 8 read-only deterministic MCP tools. Default
  language: English.
---

# TrimTo — Autonomous LLM Cost Audit, Verification & Optimization Protocol

Use this workflow whenever TrimTo launches an interactive session (`trimto`, `trimto fix`, `trimto compare`) or the user invokes TrimTo inside Claude Code, Codex CLI, or `agy`.

## Core Principles

1. **Default language is English (`lang: "en"`).** Communicate and render reports in English unless the user explicitly communicates in another language or requests `--lang zh`.
2. **Audit the engineering codebase, NOT the developer's IDE logs.** Target the repository's own LLM SDK callsites, prompts, tool schemas, agent loops, and runtime LLM telemetry.
3. **Player vs Referee separation:** YOU (the coding agent) handle schema reading, authorized log export/normalization, code edits, real-code glue scripts, and business test cases. TrimTo's 8 read-only MCP tools handle zero-hallucination AST scanning, pricing, stateful prefix-cache replay, quality hard-veto, git-diff checks, post-deploy comparisons, and Vector A4 PDF rendering.
4. **Zero silent secret/database access.** Never read `.env` values or query a database/observability API without explicit user authorization.
5. **AUTONOMOUS EXECUTION AFTER AUTHORIZATION:** Once the user authorizes log access (or provides trace files/text), **YOU lead the entire pipeline end-to-end automatically** — DO NOT stop after the initial audit to ask "would you like me to run replay?". Run initial audit → Gate 1 multi-day replay (`$0`) → Gate 2 quality bench on winners → unified final PDF automatically, then present the verified result!
6. **UX-First Strict Ordering (`L0 → L1 → L2`) & Honest Accounting (`E / S / A / B`):** Always prioritize **L0** lossless fixes (cache bugs, inner tool error storms, duplicate requests, lossless `toModelOutput` transforms, Provider Batch / background windows) before **L1** architectural tradeoffs (MCP Tool Search, Skill splitting, Code Mode) and strictly rank **L2** quality-sensitive changes (model downgrades, reasoning cuts, history truncation) LAST with explicit risk callouts. Never treat an unverified Addressable Spend Pool (`A`) as guaranteed savings.

---

## Workflow A: Full Autonomous Audit & Dual-Gate Verification (`trimto` / `trimto audit`)

### Step 1: Pre-Scan & Smart First Turn
1. Call MCP `scan_repo` (if not already summarized in kickoff context) to inspect LLM callsites, `logSources`, and `queryEntrypoints`.
2. **If concrete `logSources` were discovered**: present a concise summary of callsites + log source(s) + query entrypoint(s) and the exact **read-only, numeric-only export scope** (timestamps, conversation/user-level `session_id`, `run_id`, `function_id`, `model_id`, token buckets, `cost_usd` — zero prompt text or PII), then STOP once and ask:
   - `[1]` **Approve read-only log export** → proceed autonomously through Steps 2–5.
   - `[2]` **Supply a local trace file or paste raw log text** → proceed autonomously through Steps 2–5.
   - `[3]` **Code-only static audit** → call `audit_with_traces` without traces (auto-writes static PDF) and present findings.
3. **If `0` built-in `logSources` were discovered**: **DO NOT stop on Turn 1 to ask permission to export non-existent logs.** First do a fast read-only code review (zero `.env` reads, zero paid calls) for indirect LLM calls (CLI subprocesses like `claude`/`codex`, custom HTTP/SDK wrappers, eval/judge runners) and any hidden local/DB telemetry sinks:
   - If you find a real runtime log source → pause once with the 3-option authorization gate above.
   - If no runtime logs exist → immediately complete the Code-Level Audit (`audit_with_traces` without traces + every confirmed code-level finding with `file:line`), NEVER loop unprompted on offline instrumentation prep, and end with 3 actionable choices: `[1]` Supply external CSV/JSONL or pasted logs, `[2]` Fix the code-level findings directly on an isolated PR branch, `[3]` Add lightweight numeric token/cost logging.

### Step 2: Authorized Export & Schema Normalization (Automatic)
- Read the repo's schema/ORM/SDK code, execute the authorized read-only query, and normalize any proprietary column names into TrimTo's standard CSV/JSONL columns inside `.trimto/traces/` (always use conversation/user-level `session_id`, never prompt text).

### Step 3: Code × Logs Diagnosis (Automatic)
- Call MCP `audit_with_traces` with `tracesPath` (or `tracesText`). Identify top spend features and all `UNVERIFIED` findings worth optimizing.

### Step 4: Autonomous Dual-Gate Verification (Automatic — DO NOT Wait for User to Ask!)
1. **Gate 1 — Multi-Day Chronological Cost Replay (`run_replay`, $0 LLM cost)**:
   - Immediately test realistic candidate policies on the top `UNVERIFIED` findings using `adapter: builtin` (`window_cut`, `cold_compaction`, `cache_ttl`, `long_context_cap`, `step_cap`, `model_swap`) or `adapter: command` wrapping the repo's real policy function.
   - Verify `|baselineFitErrorPct| <= 15%`. If `MODEL_MISMATCH` warns that `session_id` is per-run instead of per-conversation/user, automatically re-export grouped by `user_id`/`conversation_id` and re-run `run_replay`.
   - Automatically drop `COST_REGRESSION` (warm-prefix evictions, cache-write spikes, overhead) and `ZERO_IMPACT` (`$0/day`) candidates before Gate 2!
2. **Gate 2 — Semantic Quality Replay (`run_bench`)**:
   - **Strict `targetRootKey` hygiene**: Match `targetRootKey` strictly to the policy actually being tested. Never attach a lossy history window-cut (`window_cut` / `cold_compaction`) replay or bench to an L0 lossless `toModelOutput` finding (`oversized_tool_output`), which falsely marks lossless projection as `VERIFIED · BLOCKED`.
   - **No fake `$0` string-script benches for L2 quality**: For quality-sensitive L2 changes (history truncation, prompt edits, model downgrades), `run_bench` MUST evaluate real model outputs (with real token/cost telemetry) on representative `.trimto/cases.jsonl` (marking non-negotiable business invariants `critical: true`). If no live LLM API key or budget is authorized, leave L2 quality verification honestly `UNVERIFIED` rather than fabricating `$0` local keyword-retention scripts that return missing `costUsd` (`INCOMPLETE`) or distort verdicts.
   - Only pause if a paid external LLM provider API key is missing or explicit budget approval is needed for live model calls.

### Step 5: Deliver ONE Unified Final Vector A4 PDF (Automatic)
- Call `audit_with_traces` with `replayPaths` and `benchPaths` — TrimTo automatically writes `.trimto/reports/final-<timestamp>.pdf` (`.trimto/.gitignore` keeps it out of git), renders its own native Page 1 Executive Summary, and applies Dual-Gate veto rules.
- **NEVER hand-craft or prepend a custom HTML cover page, or post-process/patch TrimTo's generated PDF.** TrimTo's output IS the complete, self-contained report.
- Present a concise executive summary in chat along with the clickable PDF path.

---

## Workflow B: Sequential Fix Queue & PR-by-PR Verification (`trimto fix`)

Whenever the user runs `trimto fix` (full queue of verified fixes) or `trimto fix <target>` (e.g. `trimto fix 3.1`):

### Hard Git & PR Safety Rules (Never Violate)
- **NEVER commit or push directly to `main` or `master`.**
- **One finding = one isolated branch = one clean PR** (never bundle unrelated optimizations into a single PR so each fix can be reviewed, reverted, and measured independently).
- When invoked without a specific target (`trimto fix`), read the latest audit/replay/bench reports in `.trimto/`, build an ROI-ordered queue of shippable optimizations (`VERIFIED · SHIP` + safe `NO REPLAY`; strictly skip `VERIFIED · BLOCKED`), present the queue plan, and execute **one PR at a time**.

### Per-PR Loop (Repeat Cleanly for Each Item)
1. **Branch off base**: `git checkout <base> && git checkout -b trimto/fix-<short-slug>`.
2. **Implement cleanly**: Minimal scoped patch; extract compaction / truncation / routing logic into a **pure, importable function**; guard high-spend core-path changes behind a feature flag / env switch for instant rollback.
3. **Fast Static Diff Guard (~2s, $0)**: Run MCP `check_code_diff(baseRef: "<base>")` + the repo's own typecheck/lint/tests. Confirm target findings are `resolved` with zero new `regressions` or unintended `pricier` model shifts.
4. **Code-in-the-Loop Dual-Gate Verification**:
   - Write a ~25-line `adapter: command` harness importing the **actual modified repository function**, emitting `prefixHash` (or `prefixText`, SHA-256 hashed byte-for-byte by TrimTo) + `prefixTokens`, and run Gate 1 `run_replay` ($0).
   - Run Gate 2 `run_bench` (`adapter: command` calling the modified function) to prove zero critical regressions.
   - If ANY gate fails, fix or abort — **never open a PR for a regressed change**.
5. **Commit, Push Branch & Open PR (`gh pr create`)**:
   - Push `trimto/fix-<short-slug>` (never `main`) and open a PR (or `--draft` if requested) containing: (a) `trimto check` diff summary, (b) Dual-Gate replay + bench metrics, (c) rollback feature flag, and (d) the exact `trimto compare` command to verify production bills 24–72h after merge.
6. **Advance Queue**: Report the PR URL, switch back cleanly to `<base>`, and move to the next optimization.

---

## Workflow C: Post-Deploy Production Bill Verification (`trimto compare`)

24h–7d after deploying an optimization or flipping a canary flag:
- Ask the user for deploy timestamp (or pre/post files) and read-only numeric log authorization.
- Export/normalize traces and immediately call MCP `compare_traces` (auto-writes `.trimto/reports/compare-<timestamp>.pdf`).
- Report traffic-normalized `$/1k calls` (and Laspeyres mix-adjusted delta if `MIX_SHIFT_WARNING` fires), `Cache Hit %`, `Avg Steps / Run`, `Error Rate`, `P95 Latency`, verdict (`SAVINGS_REALIZED` / `BELOW_EXPECTATION` / `PROD_REGRESSION`), and the 1-page PDF path.

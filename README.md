# TrimTo

> **Local-first LLM Cost Diagnosis & Cost-vs-Quality Replay Verification for AI Engineering Codebases (TypeScript/JS & Python)** — deterministic CLI + read-only MCP Server + host skills for **Claude Code**, **Codex CLI**, and **`agy`**.

TrimTo closes the three-step LLM cost optimization loop without adding a production proxy gateway or locking you into an observability SaaS:

1. **Where does LLM spend go?** — Scan your AI engineering repo (TS/JS + Python AST) and cross-join runtime LLM traces (JSONL/CSV, OpenTelemetry `gen_ai.*`, Langfuse, PostHog `$ai_generation`, Helicone) by **business feature / `functionId`**, **model**, **token bucket**, and exact **`file:line`**.
2. **Where is money wasted & how to fix it?** — 7 deterministic detector families (`D1`–`D7`) pinpoint prompt-cache killers, missing Anthropic `cacheControl`, 1h TTL overpays, cold-history cache write thrash, runaway multi-step loops, oversized tool outputs, eager large toolsets, flagship model over-provisioning, nested retries, long-context pricing cliffs, and telemetry blind spots.
3. **Did the fix actually save money without breaking quality?** — `trimto bench` runs isolated Before-vs-After replay A/B benchmarks bound directly to each diagnostic finding (`targetRootKey`), enforcing deterministic assertions (`json_schema`, `tool_called`, `custom_command`) and a **critical-case hard veto** (`IMPROVED` / `NEUTRAL_OR_TRADEOFF` / `REGRESSED` / `INCOMPLETE`). Passing `--bench <path>` merges all replay results back into **one unified 4-section Vector A4 PDF** updating every finding in-place (`VERIFIED · SHIP` / `VERIFIED · BLOCKED` / `UNVERIFIED` / `NO REPLAY`).

---

## Quick Start (Node >= 22.18)

```bash
# 1. Try the zero-setup offline demo (TS + Python + synthetic traces + finding-bound replay verdict)
npx trimto demo --out demo-report.pdf

# 2. Audit your AI codebase (permission-first: scans code, discovers log/billing sources,
#    and asks your permission to include runtime metrics before falling back to static-only)
npx trimto audit .
npx trimto audit . --traces traces.csv --lang zh --share -o report.zh.pdf
npx trimto audit . --static  # Explicit static-only mode (no runtime traces)

# 3. Scaffold and run Replay A/B verification bound to diagnostic findings
npx trimto init .
npx trimto bench .

# 4. Merge replay benchmark receipts back into ONE unified final audit PDF
npx trimto audit . --traces traces.csv --bench .trimto/runs -o final-report.pdf
```

## Use Inside Claude Code, Codex CLI, or `agy`

Install the portable workflow skill and get the read-only MCP snippet:

```bash
npx trimto setup-host --all
```

Once installed, ask your coding agent *"Audit this repo with TrimTo to find where we waste LLM tokens"*. The host agent will:
1. Run `scan_repo` locally (zero secrets touched) to inventory callsites and discover telemetry/billing sources;
2. **Immediately ask your explicit permission** to access/export read-only numeric metrics & logs before running the analysis;
3. Run `audit_with_traces` combining **Code + Runtime Metrics** (falling back to static-only analysis ONLY if you decline or have no runtime data);
4. Run `run_bench` with `targetRootKey` & plain-language candidate `description`s for findings that affect model/context/tool behavior, then merge results via `benchPaths` / `--bench` into one final verdict report before shipping code changes.

## Supported Stack

- **Codebases**: TypeScript/JavaScript (Vercel AI SDK, OpenAI SDK, Anthropic SDK, Google GenAI / Vertex) and Python (`openai`, `anthropic`, `google-genai`, `litellm`, `langchain`/`langgraph`, `pydantic-ai`).
- **Runtime Traces**: Auto-mapped JSONL/CSV (including custom Postgres/ClickHouse usage exports), OpenTelemetry GenAI (`gen_ai.*` / Vercel AI SDK `ai.*` OTLP JSON), Langfuse, PostHog (`$ai_generation`), Helicone/Portkey.
- **Pricing Catalog**: Built-in public API list prices (Anthropic disjoint cache-read/5m/1h-write + 200k cliffs, OpenAI inclusive cache-read + 272k cliffs, Google Gemini, DeepSeek). Override or add custom/internal gateway aliases locally in `~/.config/trimto/prices.json`, or supply authoritative `cost_usd` in trace exports.
- **Privacy**: 100% local execution, zero telemetry upload, zero `.env` secret access, and built-in `--share` redaction (scrubbing repo names, file paths, feature/run/case IDs, and custom expressions) for public case studies.

## License

Apache-2.0 — see [LICENSE](./LICENSE).

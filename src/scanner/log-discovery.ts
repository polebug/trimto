import { readFileSync } from "node:fs";
import type { LogSourceCandidate } from "../core/types.js";

const USAGE_COLUMN_HINTS = [
  "input_tokens",
  "inputTokens",
  "output_tokens",
  "outputTokens",
  "cached_input_tokens",
  "cachedInputTokens",
  "cache_read_input_tokens",
  "cache_write_input_tokens",
  "cacheWriteInputTokens",
  "reasoning_tokens",
  "reasoningTokens",
  "cost_usd",
  "costUsd",
  "model_id",
  "modelId",
  "function_id",
  "functionId",
];

function extractDetectedColumns(text: string): string[] {
  const found: string[] = [];
  for (const col of USAGE_COLUMN_HINTS) {
    if (text.includes(col)) found.push(col);
  }
  return Array.from(new Set(found));
}

function firstLineMatching(text: string, re: RegExp): number | undefined {
  const m = re.exec(text);
  if (!m) return undefined;
  return text.slice(0, m.index).split("\n").length;
}

/**
 * Zero-secret static discovery of existing LLM log/telemetry sinks in a codebase.
 * Never reads `.env` secrets or connects to remote services.
 */
export function discoverLogSources(
  sourceFiles: Array<{ absPath: string; relPath: string }>,
  localDataFiles: Array<{ absPath: string; relPath: string }>,
): LogSourceCandidate[] {
  const found = new Map<string, LogSourceCandidate>();

  const add = (cand: LogSourceCandidate) => {
    if (!found.has(cand.id)) found.set(cand.id, cand);
  };

  for (const f of sourceFiles) {
    let text: string;
    try {
      text = readFileSync(f.absPath, "utf8");
    } catch {
      continue;
    }

    // 1. Database usage table (Drizzle pgTable, Prisma model, SQLAlchemy __tablename__, SQL CREATE TABLE)
    const tableRe =
      /(?:pgTable|mysqlTable|sqliteTable)\s*\(\s*['"]([a-z0-9_]*(?:ai|llm|token|usage|generation)[a-z0-9_]*)['"]|__tablename__\s*=\s*['"]([a-z0-9_]*(?:ai|llm|token|usage|generation)[a-z0-9_]*)['"]|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+["'`]?([a-z0-9_]*(?:ai|llm|token|usage|generation)[a-z0-9_]*)["'`]?|model\s+([A-Za-z0-9_]*(?:AiUsage|LlmUsage|LlmLog|TokenUsage|Generation)[A-Za-z0-9_]*)\s*\{/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tableRe.exec(text))) {
      const tableName = tm[1] || tm[2] || tm[3] || tm[4];
      const windowSlice = text.slice(tm.index, tm.index + 2400);
      const cols = extractDetectedColumns(windowSlice);
      if (cols.length >= 3) {
        const line = text.slice(0, tm.index).split("\n").length;
        const sqlCols = cols.filter((c) => c.includes("_"));
        const selectList =
          sqlCols.length >= 3
            ? sqlCols.join(", ")
            : "occurred_at, surface, function_id, model_id, input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_tokens, cost_usd, outcome";
        const hasKindCol = /\bkind\b/.test(windowSlice);
        const kindFilter = hasKindCol ? "kind = 'llm_call' AND " : "";
        add({
          id: `db:${tableName}`,
          kind: "database_table",
          name: `Database table \`${tableName}\``,
          file: f.relPath,
          line,
          confidence: "high",
          requiresPermission: true,
          detectedColumns: cols,
          exportRecipe: `psql -q "$DATABASE_URL" -c "BEGIN READ ONLY; SET LOCAL statement_timeout = '45s'; COPY (SELECT ${selectList} FROM ${tableName} WHERE ${kindFilter}occurred_at >= NOW() - INTERVAL '14 days') TO STDOUT WITH (FORMAT csv, HEADER true);" > traces.csv`,
          notes: "Contains quantitative LLM token/cost telemetry columns (no prompt text required).",
        });
      }
    }

    // 2. Custom SDK Telemetry / Usage Recorder (e.g. AI SDK `Telemetry`, `onLanguageModelCallEnd`, OTel `@ai-sdk/otel`)
    if (
      /onLanguageModelCallEnd|@ai-sdk\/otel|registerTelemetry|openllmetry|traceloop|gen_ai\.usage\.input_tokens/i.test(
        text,
      )
    ) {
      const cols = extractDetectedColumns(text);
      add({
        id: `otel:${f.relPath}`,
        kind: "otel_telemetry",
        name: "AI SDK / OpenTelemetry LLM Telemetry",
        file: f.relPath,
        line: firstLineMatching(
          text,
          /onLanguageModelCallEnd|@ai-sdk\/otel|registerTelemetry|openllmetry|traceloop|gen_ai\.usage/i,
        ),
        confidence: "high",
        requiresPermission: true,
        detectedColumns: cols,
        exportRecipe: "Export last 14d OTLP JSON spans (`gen_ai.*` / `ai.*`) or flush usage sink to local JSONL, then run `trimto audit . --traces <file>`.",
        notes: "Telemetry hook captures per-call token buckets, duration, and model metadata.",
      });
    }

    // 3. Langfuse
    if (/from\s+['"](?:langfuse|@langfuse\/)|import\s+langfuse|LangfuseCallbackHandler/i.test(text)) {
      add({
        id: "platform:langfuse",
        kind: "langfuse",
        name: "Langfuse LLM Observability",
        file: f.relPath,
        line: firstLineMatching(text, /langfuse/i),
        confidence: "high",
        requiresPermission: true,
        detectedColumns: ["model", "inputTokens", "outputTokens", "totalCost", "traceId", "name"],
        exportRecipe: "Export Generations (CSV/JSON) from Langfuse UI or API (`GET /api/public/observations?type=GENERATION`) for last 14d → `trimto audit . --traces langfuse.json`.",
        notes: "Detected Langfuse SDK integration in codebase.",
      });
    }

    // 4. PostHog LLM Analytics (`@posthog/ai` or `$ai_generation`)
    if (/@posthog\/ai|\$ai_generation|posthog\.ai/i.test(text)) {
      add({
        id: "platform:posthog",
        kind: "posthog",
        name: "PostHog LLM Analytics ($ai_generation)",
        file: f.relPath,
        line: firstLineMatching(text, /@posthog\/ai|\$ai_generation|posthog\.ai/i),
        confidence: "high",
        requiresPermission: true,
        detectedColumns: ["$ai_model", "$ai_input_tokens", "$ai_output_tokens", "$ai_total_cost_usd", "$ai_trace_id"],
        exportRecipe: "Export `$ai_generation` events (last 14d, numeric properties only) as CSV/JSONL from PostHog → `trimto audit . --traces posthog.csv`.",
        notes: "Detected PostHog LLM telemetry capture.",
      });
    }

    // 5. Helicone / Portkey / AI Gateway
    if (/helicone|portkey-ai|createGateway\s*\(/i.test(text)) {
      const label = /helicone/i.test(text)
        ? "Helicone"
        : /portkey/i.test(text)
          ? "Portkey"
          : "AI Gateway";
      add({
        id: `gateway:${label.toLowerCase().replace(/\s+/g, "-")}`,
        kind: /createGateway/i.test(text) ? "ai_gateway" : "helicone_portkey",
        name: `${label} Usage Logs`,
        file: f.relPath,
        line: firstLineMatching(text, /helicone|portkey-ai|createGateway\s*\(/i),
        confidence: "medium",
        requiresPermission: true,
        detectedColumns: ["model", "tags/surface", "input_tokens", "output_tokens", "cost"],
        exportRecipe: `Export last 14d usage CSV/JSONL from ${label} dashboard (grouped by tag/model) → \`trimto audit . --traces gateway.csv\`.`,
        notes: `Detected ${label} client configuration.`,
      });
    }
  }

  // 6. Local trace/log files (readable locally, still confirm with user)
  for (const lf of localDataFiles) {
    let head: string;
    try {
      head = readFileSync(lf.absPath, "utf8").slice(0, 4096);
    } catch {
      continue;
    }
    const cols = extractDetectedColumns(head);
    if (cols.length >= 2 || /gen_ai\.usage|\$ai_input_tokens|prompt_tokens/i.test(head)) {
      add({
        id: `file:${lf.relPath}`,
        kind: "local_file",
        name: `Local trace file \`${lf.relPath}\``,
        file: lf.relPath,
        confidence: "high",
        requiresPermission: false,
        detectedColumns: cols,
        exportRecipe: `trimto audit . --traces "${lf.relPath}"`,
        notes: "Local LLM trace file detected inside workspace.",
      });
    }
  }

  return Array.from(found.values());
}

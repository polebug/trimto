import { readFileSync } from "node:fs";
import type { LogQueryEntrypoint, LogSourceCandidate } from "../core/types.js";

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

function extractEnvVarNames(text: string, filterRe: RegExp): string[] {
  const found = new Set<string>();
  const re =
    /(?:process\.env\.([A-Z][A-Z0-9_]{2,})|process\.env\[['"]([A-Z][A-Z0-9_]{2,})['"]\]|os\.getenv\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]|os\.environ(?:\.get)?[\[(]\s*['"]([A-Z][A-Z0-9_]{2,})['"]|^\s*([A-Z][A-Z0-9_]{2,})\s*=)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = m[1] || m[2] || m[3] || m[4] || m[5];
    if (name && filterRe.test(name)) found.add(name);
  }
  return Array.from(found);
}

function dedupeEntrypoints(items: LogQueryEntrypoint[], max = 4): LogQueryEntrypoint[] {
  const seen = new Set<string>();
  const out: LogQueryEntrypoint[] = [];
  for (const item of items) {
    const key = `${item.kind}:${item.file}:${item.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

const CLIENT_PUBLIC_ENV_RE = /^(?:NEXT_PUBLIC|VITE|REACT_APP|NUXT_PUBLIC|EXPO_PUBLIC)_/i;
const NON_CONN_DB_ENV_RE = /(?:_ANON_KEY|_API_KEY|_SERVICE_ROLE_KEY|_SECRET_KEY|_PUBLISHABLE_KEY|_SECRET|_JWT_SECRET|_PASSWORD|_USER|_PORT|_SCHEMA|_TOKEN)$/i;

function isServerDbConnEnvVar(name: string): boolean {
  if (CLIENT_PUBLIC_ENV_RE.test(name)) return false;
  if (NON_CONN_DB_ENV_RE.test(name)) return false;
  return DB_ENV_RE.test(name);
}

function extractDbConnEnvVarNames(text: string): string[] {
  return extractEnvVarNames(text, DB_ENV_RE).filter(isServerDbConnEnvVar);
}

function pickPreferredDbEnvVar(vars: string[]): string | undefined {
  return (
    vars.find((v) => /^(?:DIRECT_URL|DATABASE_DIRECT_URL|DATABASE_URL|POSTGRES_URL|SUPABASE_DB_URL)$/i.test(v)) ??
    vars.find((v) => /DIRECT/i.test(v) && /URL|URI/i.test(v)) ??
    vars.find((v) => /(?:DATABASE|POSTGRES|PG|DB).*(?:URL|URI)/i.test(v)) ??
    vars.find((v) => /URL|URI/i.test(v)) ??
    vars[0]
  );
}

const DB_ENV_RE = /(?:DATABASE|DB|POSTGRES|PG|SUPABASE|CLICKHOUSE|MYSQL|DIRECT)_?(?:URL|URI|HOST|CONN|POOL)?/i;
const LANGFUSE_ENV_RE = /^LANGFUSE_/i;
const POSTHOG_ENV_RE = /^POSTHOG_/i;
const OTEL_ENV_RE = /^OTEL_|^TRACELOOP_/i;
const GATEWAY_ENV_RE = /(?:HELICONE|PORTKEY|AI_GATEWAY|VERCEL_AI|GATEWAY)_/i;

/**
 * Zero-secret static discovery of existing LLM log/telemetry sinks AND their
 * query/access entrypoints inside the repository.
 * Never reads `.env` secrets or connects to remote services.
 */
export function discoverLogSources(
  sourceFiles: Array<{ absPath: string; relPath: string }>,
  localDataFiles: Array<{ absPath: string; relPath: string }>,
  metadataFiles: Array<{ absPath: string; relPath: string }> = [],
): LogSourceCandidate[] {
  const found = new Map<string, LogSourceCandidate>();

  const dbEntrypoints: LogQueryEntrypoint[] = [];
  const langfuseEntrypoints: LogQueryEntrypoint[] = [];
  const posthogEntrypoints: LogQueryEntrypoint[] = [];
  const otelEntrypoints: LogQueryEntrypoint[] = [];
  const gatewayEntrypoints: LogQueryEntrypoint[] = [];
  let preferredDbEnvVar: string | undefined;

  // Step A: Scan strictly non-secret templates (.env.example / package.json / Makefile)
  // to locate query scripts & env variable NAMES (never secret values).
  for (const mf of metadataFiles) {
    let text: string;
    try {
      text = readFileSync(mf.absPath, "utf8");
    } catch {
      continue;
    }

    if (/\.env\.(?:example|sample|template)$/i.test(mf.relPath)) {
      const dbVars = extractDbConnEnvVarNames(text);
      if (dbVars.length > 0) {
        if (!preferredDbEnvVar) {
          preferredDbEnvVar = pickPreferredDbEnvVar(dbVars);
        }
        dbEntrypoints.push({
          kind: "env_template",
          file: mf.relPath,
          label: `Env template (${dbVars.slice(0, 3).join(", ")})`,
          envVarNames: dbVars.slice(0, 5),
        });
      }
      const lfVars = extractEnvVarNames(text, LANGFUSE_ENV_RE);
      if (lfVars.length > 0) {
        langfuseEntrypoints.push({
          kind: "env_template",
          file: mf.relPath,
          label: `Env template (${lfVars.slice(0, 3).join(", ")})`,
          envVarNames: lfVars.slice(0, 5),
        });
      }
      const phVars = extractEnvVarNames(text, POSTHOG_ENV_RE);
      if (phVars.length > 0) {
        posthogEntrypoints.push({
          kind: "env_template",
          file: mf.relPath,
          label: `Env template (${phVars.slice(0, 3).join(", ")})`,
          envVarNames: phVars.slice(0, 5),
        });
      }
      const otelVars = extractEnvVarNames(text, OTEL_ENV_RE);
      if (otelVars.length > 0) {
        otelEntrypoints.push({
          kind: "env_template",
          file: mf.relPath,
          label: `Env template (${otelVars.slice(0, 3).join(", ")})`,
          envVarNames: otelVars.slice(0, 5),
        });
      }
      const gwVars = extractEnvVarNames(text, GATEWAY_ENV_RE);
      if (gwVars.length > 0) {
        gatewayEntrypoints.push({
          kind: "env_template",
          file: mf.relPath,
          label: `Env template (${gwVars.slice(0, 3).join(", ")})`,
          envVarNames: gwVars.slice(0, 5),
        });
      }
    } else if (/package\.json$/i.test(mf.relPath)) {
      try {
        const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
        for (const [scriptName, cmd] of Object.entries(pkg.scripts ?? {})) {
          if (/(?:psql|pgcli|db:(?:query|studio|pull|shell)|clickhouse|usage|trace)/i.test(`${scriptName} ${cmd}`)) {
            dbEntrypoints.push({
              kind: "script",
              file: mf.relPath,
              label: `npm script \`${scriptName}\``,
            });
          }
        }
      } catch {
        // ignore invalid package.json
      }
    }
  }

  // Step B: Scan source files for both (1) query/client entrypoints AND (2) log/telemetry sinks
  const sourceCache: Array<{ absPath: string; relPath: string; text: string }> = [];
  for (const f of sourceFiles) {
    let text: string;
    try {
      text = readFileSync(f.absPath, "utf8");
    } catch {
      continue;
    }
    sourceCache.push({ ...f, text });

    // Locate DB client / ORM connection entrypoint
    const dbClientRe =
      /\b(?:drizzle\s*\(|new\s+PrismaClient\s*\(|new\s+Pool\s*\(|postgres\s*\(|createClient\s*\(|create_engine\s*\(|psycopg2?\.connect\s*\(|createClickHouseClient\s*\()/;
    if (dbClientRe.test(text) && /(?:DATABASE|DB|POSTGRES|SUPABASE|CLICKHOUSE|PRISMA|drizzle|postgres|sqlalchemy|psycopg)/i.test(text)) {
      const envVars = extractDbConnEnvVarNames(text);
      if (!preferredDbEnvVar && envVars.length > 0) {
        preferredDbEnvVar = pickPreferredDbEnvVar(envVars);
      }
      dbEntrypoints.push({
        kind: "db_client",
        file: f.relPath,
        line: firstLineMatching(text, dbClientRe),
        label: envVars.length > 0 ? `DB client (env: ${envVars.slice(0, 2).join(", ")})` : "DB client / ORM connection",
        ...(envVars.length > 0 ? { envVarNames: envVars.slice(0, 4) } : {}),
      });
    }

    // Locate platform SDK init entrypoints
    if (/new\s+Langfuse\s*\(|Langfuse\s*\(/i.test(text)) {
      const envVars = extractEnvVarNames(text, LANGFUSE_ENV_RE);
      langfuseEntrypoints.push({
        kind: "sdk_init",
        file: f.relPath,
        line: firstLineMatching(text, /Langfuse\s*\(/i),
        label: envVars.length > 0 ? `Langfuse SDK init (${envVars.slice(0, 2).join(", ")})` : "Langfuse SDK client",
        ...(envVars.length > 0 ? { envVarNames: envVars.slice(0, 4) } : {}),
      });
    }
    if (/new\s+PostHog\s*\(|PostHog\s*\(/i.test(text)) {
      const envVars = extractEnvVarNames(text, POSTHOG_ENV_RE);
      posthogEntrypoints.push({
        kind: "sdk_init",
        file: f.relPath,
        line: firstLineMatching(text, /PostHog\s*\(/i),
        label: envVars.length > 0 ? `PostHog SDK init (${envVars.slice(0, 2).join(", ")})` : "PostHog SDK client",
        ...(envVars.length > 0 ? { envVarNames: envVars.slice(0, 4) } : {}),
      });
    }
    if (/createGateway\s*\(|helicone|portkey-ai/i.test(text)) {
      const envVars = extractEnvVarNames(text, GATEWAY_ENV_RE);
      gatewayEntrypoints.push({
        kind: "sdk_init",
        file: f.relPath,
        line: firstLineMatching(text, /createGateway\s*\(|helicone|portkey-ai/i),
        label: envVars.length > 0 ? `Gateway client (${envVars.slice(0, 2).join(", ")})` : "Gateway client config",
        ...(envVars.length > 0 ? { envVarNames: envVars.slice(0, 4) } : {}),
      });
    }
    if (/registerOTel|NodeSDK|@ai-sdk\/otel|OTLPTraceExporter/i.test(text)) {
      const envVars = extractEnvVarNames(text, OTEL_ENV_RE);
      otelEntrypoints.push({
        kind: "sdk_init",
        file: f.relPath,
        line: firstLineMatching(text, /registerOTel|NodeSDK|@ai-sdk\/otel|OTLPTraceExporter/i),
        label: envVars.length > 0 ? `OTel exporter (${envVars.slice(0, 2).join(", ")})` : "OpenTelemetry exporter setup",
        ...(envVars.length > 0 ? { envVarNames: envVars.slice(0, 4) } : {}),
      });
    }
  }

  const dbEnvRef = preferredDbEnvVar ? `$${preferredDbEnvVar}` : "$DATABASE_URL";
  const add = (cand: LogSourceCandidate) => {
    if (!found.has(cand.id)) found.set(cand.id, cand);
  };

  for (const f of sourceCache) {
    const text = f.text;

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
        const qes = dedupeEntrypoints(dbEntrypoints);
        add({
          id: `db:${tableName}`,
          kind: "database_table",
          name: `Database table \`${tableName}\``,
          file: f.relPath,
          line,
          confidence: "high",
          requiresPermission: true,
          detectedColumns: cols,
          ...(qes.length > 0 ? { queryEntrypoints: qes } : {}),
          exportRecipe: `psql -q "${dbEnvRef}" -c "BEGIN READ ONLY; SET LOCAL statement_timeout = '45s'; COPY (SELECT ${selectList} FROM ${tableName} WHERE ${kindFilter}occurred_at >= NOW() - INTERVAL '14 days') TO STDOUT WITH (FORMAT csv, HEADER true);" > traces.csv`,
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
      const qes = dedupeEntrypoints(otelEntrypoints);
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
        ...(qes.length > 0 ? { queryEntrypoints: qes } : {}),
        exportRecipe: "Export last 14d OTLP JSON spans (`gen_ai.*` / `ai.*`) or flush usage sink to local JSONL, then run `trimto audit . --traces <file>`.",
        notes: "Telemetry hook captures per-call token buckets, duration, and model metadata.",
      });
    }

    // 3. Langfuse
    if (/from\s+['"](?:langfuse|@langfuse\/)|import\s+langfuse|LangfuseCallbackHandler/i.test(text)) {
      const qes = dedupeEntrypoints(langfuseEntrypoints);
      add({
        id: "platform:langfuse",
        kind: "langfuse",
        name: "Langfuse LLM Observability",
        file: f.relPath,
        line: firstLineMatching(text, /langfuse/i),
        confidence: "high",
        requiresPermission: true,
        detectedColumns: ["model", "inputTokens", "outputTokens", "totalCost", "traceId", "name"],
        ...(qes.length > 0 ? { queryEntrypoints: qes } : {}),
        exportRecipe: "Export Generations (CSV/JSON) from Langfuse UI or API (`GET /api/public/observations?type=GENERATION`) for last 14d → `trimto audit . --traces langfuse.json`.",
        notes: "Detected Langfuse SDK integration in codebase.",
      });
    }

    // 4. PostHog LLM Analytics (`@posthog/ai` or `$ai_generation`)
    if (/@posthog\/ai|\$ai_generation|posthog\.ai/i.test(text)) {
      const qes = dedupeEntrypoints(posthogEntrypoints);
      add({
        id: "platform:posthog",
        kind: "posthog",
        name: "PostHog LLM Analytics ($ai_generation)",
        file: f.relPath,
        line: firstLineMatching(text, /@posthog\/ai|\$ai_generation|posthog\.ai/i),
        confidence: "high",
        requiresPermission: true,
        detectedColumns: ["$ai_model", "$ai_input_tokens", "$ai_output_tokens", "$ai_total_cost_usd", "$ai_trace_id"],
        ...(qes.length > 0 ? { queryEntrypoints: qes } : {}),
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
      const qes = dedupeEntrypoints(gatewayEntrypoints);
      add({
        id: `gateway:${label.toLowerCase().replace(/\s+/g, "-")}`,
        kind: /createGateway/i.test(text) ? "ai_gateway" : "helicone_portkey",
        name: `${label} Usage Logs`,
        file: f.relPath,
        line: firstLineMatching(text, /helicone|portkey-ai|createGateway\s*\(/i),
        confidence: "medium",
        requiresPermission: true,
        detectedColumns: ["model", "tags/surface", "input_tokens", "output_tokens", "cost"],
        ...(qes.length > 0 ? { queryEntrypoints: qes } : {}),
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
        queryEntrypoints: [
          {
            kind: "local_file",
            file: lf.relPath,
            label: "Local trace file in workspace",
          },
        ],
        exportRecipe: `trimto audit . --traces "${lf.relPath}"`,
        notes: "Local LLM trace file detected inside workspace.",
      });
    }
  }

  return Array.from(found.values());
}

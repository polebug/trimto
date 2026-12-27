import type { PriceCatalog } from "../core/pricing.js";
import type { CanonicalLlmEvent, CanonicalToolEvent } from "../core/types.js";
import { normalizeLlmRecord, normalizeStatus, parseNumber, parseTimestampMs } from "./normalize.js";

function getPath(obj: Record<string, unknown>, path: string): unknown {
  if (path in obj) return obj[path];
  if (!path.includes(".")) return undefined;
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function pickStr(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = getPath(obj, k);
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

function pickNum(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const n = parseNumber(getPath(obj, k));
    if (n !== undefined) return n;
  }
  return undefined;
}

function pickBool(obj: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const k of keys) {
    const v = getPath(obj, k);
    if (typeof v === "boolean") return v;
    if (typeof v === "string") {
      if (v.toLowerCase() === "true") return true;
      if (v.toLowerCase() === "false") return false;
    }
  }
  return undefined;
}

function pickStrList(obj: Record<string, unknown>, keys: string[]): string[] | undefined {
  for (const k of keys) {
    const raw = getPath(obj, k);
    if (Array.isArray(raw)) {
      const names = raw
        .map((item) => {
          if (typeof item === "string") return item.trim();
          if (item && typeof item === "object") {
            const r = item as Record<string, unknown>;
            return pickStr(r, ["name", "toolName", "tool_name", "function.name"]);
          }
          return undefined;
        })
        .filter((x): x is string => Boolean(x));
      if (names.length > 0) return names;
    }
    if (typeof raw === "string" && raw.trim()) {
      const parts = raw
        .split(/[;,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length > 0) return parts;
    }
  }
  return undefined;
}

export function mapGenericRecord(
  obj: Record<string, unknown>,
  idx: number,
  catalog: PriceCatalog,
): { llm?: CanonicalLlmEvent; tool?: CanonicalToolEvent } {
  const kind = pickStr(obj, ["kind", "event_kind", "type", "event"])?.toLowerCase();
  if (kind === "tool_call" || kind === "tool" || kind === "tool-error" || kind === "tool_error") {
    const toolName = pickStr(obj, ["tool_name", "toolName", "name", "tool"]);
    if (!toolName) return {};
    const isErrFlag =
      kind === "tool-error" ||
      kind === "tool_error" ||
      pickBool(obj, ["isError", "is_error", "error"]) === true;
    const statusStr = pickStr(obj, ["outcome", "status"]) ?? (isErrFlag ? "error" : "ok");
    return {
      tool: {
        timestampMs: parseTimestampMs(
          getPath(obj, "occurred_at") ??
            getPath(obj, "occurredAt") ??
            getPath(obj, "timestamp") ??
            getPath(obj, "created_at"),
        ),
        traceId: pickStr(obj, ["run_id", "runId", "trace_id", "traceId"]),
        functionId: pickStr(obj, ["function_id", "functionId", "feature", "surface"]),
        toolCallId: pickStr(obj, ["tool_call_id", "toolCallId", "call_id", "callId"]),
        toolName,
        argsHash: pickStr(obj, ["args_hash", "argsHash", "input_hash", "inputHash"]),
        resultHash: pickStr(obj, ["result_hash", "resultHash", "output_hash", "outputHash"]),
        errorCode: pickStr(obj, ["error_code", "errorCode", "error_type", "errorType"]),
        enteredModelTokens: pickNum(obj, ["entered_model_tokens", "enteredModelTokens", "model_tokens"]),
        durationMs: pickNum(obj, ["duration_ms", "durationMs", "latency_ms"]),
        outputBytes: pickNum(obj, ["output_bytes", "outputBytes", "result_bytes"]),
        status: isErrFlag || normalizeStatus(statusStr) !== "ok" ? "error" : "ok",
      },
    };
  }

  // Handle PostHog nested `properties` wrapper seamlessly
  const src: Record<string, unknown> =
    obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)
      ? { ...obj, ...(obj.properties as Record<string, unknown>) }
      : obj;

  // Detect Gemini native `usageMetadata` or Gemini Interactions API payload
  const hasGeminiUsage =
    getPath(src, "usageMetadata.promptTokenCount") !== undefined ||
    getPath(src, "promptTokenCount") !== undefined ||
    getPath(src, "usageMetadata.candidatesTokenCount") !== undefined ||
    getPath(src, "candidatesTokenCount") !== undefined ||
    getPath(src, "total_thought_tokens") !== undefined;

  const modelId = pickStr(src, [
    "model_id",
    "modelId",
    "model",
    "modelVersion",
    "$ai_model",
    "gen_ai.response.model",
    "gen_ai.request.model",
    "request.model",
    "response.model",
  ]);
  const rawInputTokens = pickNum(src, [
    "input_tokens",
    "inputTokens",
    "prompt_tokens",
    "promptTokens",
    "$ai_input_tokens",
    "usage.input_tokens",
    "usage.inputTokens",
    "usage.prompt_tokens",
    "usageMetadata.promptTokenCount",
    "promptTokenCount",
    "usage.total_input_tokens",
    "total_input_tokens",
    "gen_ai.usage.input_tokens",
  ]);
  const explicitUncachedInputTokens = pickNum(src, [
    "uncached_input_tokens",
    "uncachedInputTokens",
    "no_cache_tokens",
    "usage.noCacheTokens",
    "usage.inputTokenDetails.noCacheTokens",
  ]);
  const cacheReadTokens = pickNum(src, [
    "cached_input_tokens",
    "cachedInputTokens",
    "cache_read_input_tokens",
    "cache_read_tokens",
    "cacheReadTokens",
    "$ai_cache_read_input_tokens",
    "usage.cache_read_input_tokens",
    "usage.input_tokens_details.cached_tokens",
    "input_tokens_details.cached_tokens",
    "usage.prompt_tokens_details.cached_tokens",
    "prompt_tokens_details.cached_tokens",
    "usage.inputTokenDetails.cacheReadTokens",
    "usageMetadata.cachedContentTokenCount",
    "cachedContentTokenCount",
    "usage.total_cached_tokens",
    "total_cached_tokens",
    "gen_ai.usage.cache_read.input_tokens",
  ]);
  const cacheWriteTotalTokens = pickNum(src, [
    "cache_write_input_tokens",
    "cacheWriteInputTokens",
    "cache_creation_input_tokens",
    "cache_write_tokens",
    "$ai_cache_creation_input_tokens",
    "usage.cache_creation_input_tokens",
    "usage.input_tokens_details.cache_write_tokens",
    "input_tokens_details.cache_write_tokens",
    "usage.inputTokenDetails.cacheWriteTokens",
  ]);
  const cacheWriteLongTokens = pickNum(src, [
    "cache_write_1h_input_tokens",
    "cacheWrite1hInputTokens",
    "ephemeral_1h_input_tokens",
    "usage.cache_creation.ephemeral_1h_input_tokens",
    "usage.input_tokens_details.cache_write_tokens_details.ttl_12h",
  ]);
  const cacheWriteShortTokens = pickNum(src, [
    "cache_write_5m_input_tokens",
    "cacheWrite5mInputTokens",
    "ephemeral_5m_input_tokens",
    "usage.cache_creation.ephemeral_5m_input_tokens",
    "usage.input_tokens_details.cache_write_tokens_details.ttl_30m",
  ]);
  const outputTokens = pickNum(src, [
    "output_tokens",
    "outputTokens",
    "completion_tokens",
    "completionTokens",
    "$ai_output_tokens",
    "usage.output_tokens",
    "usage.outputTokens",
    "usage.completion_tokens",
    "usageMetadata.candidatesTokenCount",
    "candidatesTokenCount",
    "usage.total_output_tokens",
    "total_output_tokens",
    "gen_ai.usage.output_tokens",
  ]);
  const reasoningTokens = pickNum(src, [
    "reasoning_tokens",
    "reasoningTokens",
    "thinking_tokens",
    "usage.output_tokens_details.reasoning_tokens",
    "output_tokens_details.reasoning_tokens",
    "usage.completion_tokens_details.reasoning_tokens",
    "completion_tokens_details.reasoning_tokens",
    "usage.outputTokenDetails.reasoningTokens",
    "usage.reasoningTokens",
    "usageMetadata.thoughtsTokenCount",
    "thoughtsTokenCount",
    "usage.total_thought_tokens",
    "total_thought_tokens",
  ]);
  const toolUsePromptTokens = pickNum(src, [
    "usageMetadata.toolUsePromptTokenCount",
    "toolUsePromptTokenCount",
    "usage.total_tool_use_tokens",
    "total_tool_use_tokens",
  ]);
  const reportedCostUsd = pickNum(src, [
    "cost_usd",
    "costUsd",
    "total_cost",
    "totalCost",
    "calculatedTotalCost",
    "$ai_total_cost_usd",
    "cost",
  ]);

  // If record has no tokens and no model, skip
  if (
    !modelId &&
    rawInputTokens === undefined &&
    outputTokens === undefined &&
    explicitUncachedInputTokens === undefined
  ) {
    return {};
  }

  const tsRaw =
    getPath(src, "occurred_at") ??
    getPath(src, "occurredAt") ??
    getPath(src, "timestamp") ??
    getPath(src, "startTime") ??
    getPath(src, "first_at_ms") ??
    getPath(src, "created_at") ??
    getPath(src, "createdAt");

  const incompleteReason = pickStr(src, [
    "incomplete_details.reason",
    "incompleteReason",
    "response.incomplete_details.reason",
  ]);

  const cacheMissReason = pickStr(src, [
    "cache_miss_reason",
    "cacheMissReason",
    "diagnostics.cache_miss_reason",
    "prompt_cache_diagnostics.reason",
    "prompt_cache_diagnostics.cache_miss_reason",
    "providerMetadata.anthropic.diagnostics.cache_miss_reason",
    "providerMetadata.openai.prompt_cache_diagnostics.reason",
  ]);

  const eligiblePrefixTokens = pickNum(src, [
    "eligible_prefix_tokens",
    "eligiblePrefixTokens",
    "diagnostics.eligible_prefix_tokens",
    "prompt_cache_diagnostics.eligible_prefix_tokens",
    "prompt_cache_diagnostics.matched_prefix_tokens",
  ]);

  const llm = normalizeLlmRecord(
    {
      eventId: pickStr(src, ["id", "event_id", "eventId", "gateway_generation_id", "gatewayGenerationId"]),
      providerRequestId: pickStr(src, [
        "provider_request_id",
        "providerRequestId",
        "request_id",
        "requestId",
        "response.id",
        "anthropic_request_id",
      ]),
      iterationIndex: pickNum(src, ["iteration_index", "iterationIndex", "iteration"]),
      timestampMs: parseTimestampMs(tsRaw),
      traceId: pickStr(src, ["run_id", "runId", "trace_id", "traceId", "$ai_trace_id", "call_id", "callId"]),
      sessionId: pickStr(src, [
        "session_id",
        "sessionId",
        "conversation_id",
        "conversationId",
        "thread_id",
        "threadId",
        "chat_id",
        "chatId",
        "$ai_session_id",
        "langfuse.session.id",
        "gen_ai.conversation.id",
        "app_user_id",
        "user_id",
        "userId",
        "distinct_id",
      ]),
      stepIndex: pickNum(src, ["step_index", "stepIndex", "turn_index", "turnIndex", "step"]),
      feature: pickStr(src, ["surface", "feature", "service", "workflow", "app", "agent"]),
      functionId: pickStr(src, ["function_id", "functionId", "operation", "span_name", "name", "$ai_span_name"]),
      provider: pickStr(src, ["provider", "$ai_provider", "gen_ai.provider.name", "gen_ai.system"]),
      modelId,
      rawInputTokens,
      explicitUncachedInputTokens,
      cacheReadTokens,
      cacheWriteTotalTokens,
      cacheWriteShortTokens,
      cacheWriteLongTokens,
      outputTokens,
      reasoningTokens,
      thoughtsSeparateFromOutput: hasGeminiUsage,
      toolUsePromptTokens,
      durationMs: pickNum(src, ["duration_ms", "durationMs", "latency_ms", "latencyMs", "$ai_latency"]),
      statusRaw: pickStr(src, ["outcome", "status", "finish_reason", "finishReason", "level"]),
      incompleteReason,
      errorCode: pickStr(src, ["error_code", "errorCode", "error", "$ai_error"]),
      reportedCostUsd,
      billingModeRaw: pickStr(src, ["billing_mode", "billingMode", "billing_plan", "billingPlan"]),
      deploymentId: pickStr(src, ["deployment_id", "deploymentId", "release_version", "git_sha"]),
      cacheMissReason,
      eligiblePrefixTokens,
      cacheScopeKey: pickStr(src, ["cache_scope_key", "cacheScopeKey", "prompt_cache_key", "promptCacheKey"]),
      prefixHash: pickStr(src, ["prefix_hash", "prefixHash"]),
      requestFingerprint: pickStr(src, ["request_fingerprint", "requestFingerprint"]),
      previousResponseId: pickStr(src, ["previous_response_id", "previousResponseId"]),
      backgroundCompletionWindowRaw: pickStr(src, [
        "completion_window",
        "completionWindow",
        "background_completion_window",
      ]),
      clientDisconnected: pickBool(src, ["client_disconnected", "clientDisconnected", "aborted_after_disconnect"]),
      toolErrorCount: pickNum(src, ["tool_error_count", "toolErrorCount"]),
      toolErrorNames: pickStrList(src, ["tool_error_names", "toolErrorNames", "tool_errors"]),
      toolCallNames: pickStrList(src, ["toolCallNames", "tool_calls", "toolCalls", "tools_called"]),
      serviceTierRaw: pickStr(src, ["service_tier", "serviceTier", "tier"]),
      serverToolCalls: pickNum(src, ["server_tool_calls", "web_search_calls"]),
    },
    `row-${idx + 1}`,
    catalog,
  );

  return llm ? { llm } : {};
}

export function parseCsv(content: string): Record<string, unknown>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== "")) rows.push(row);
  }
  if (rows.length < 2) return [];

  // Resilient to psql status lines (BEGIN / SET / COMMIT) if user ran psql without -q
  let headerRowIdx = 0;
  while (
    headerRowIdx < rows.length - 1 &&
    rows[headerRowIdx].length === 1 &&
    /^(?:BEGIN|SET|COMMIT|ROLLBACK)$/i.test(rows[headerRowIdx][0].trim())
  ) {
    headerRowIdx += 1;
  }
  const headers = rows[headerRowIdx].map((h) => h.trim().replace(/^\uFEFF/, ""));
  const out: Record<string, unknown>[] = [];
  for (let r = headerRowIdx + 1; r < rows.length; r++) {
    const rec: Record<string, unknown> = {};
    const cols = rows[r];
    if (cols.length === 1 && /^(?:COMMIT|ROLLBACK)$/i.test(cols[0].trim())) continue;
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c];
      if (h) rec[h] = cols[c] ?? "";
    }
    out.push(rec);
  }
  return out;
}

export function parseJsonlOrCsv(
  content: string,
  kind: "jsonl" | "csv",
  catalog: PriceCatalog,
): {
  llmEvents: CanonicalLlmEvent[];
  toolEvents: CanonicalToolEvent[];
  skippedRows: number;
} {
  const llmEvents: CanonicalLlmEvent[] = [];
  const toolEvents: CanonicalToolEvent[] = [];
  let skippedRows = 0;

  let records: Record<string, unknown>[] = [];
  if (kind === "csv") {
    records = parseCsv(content);
  } else {
    const trimmed = content.trim();
    if (trimmed.startsWith("[")) {
      const arr = JSON.parse(trimmed) as unknown[];
      records = arr.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
    } else if (trimmed.startsWith("{") && !trimmed.includes("\n")) {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (Array.isArray(parsed.data)) {
        records = parsed.data.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
      } else {
        records = [parsed];
      }
    } else {
      for (const line of content.split(/\r?\n/)) {
        const s = line.trim();
        if (!s) continue;
        try {
          const obj = JSON.parse(s) as unknown;
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            records.push(obj as Record<string, unknown>);
          } else {
            skippedRows += 1;
          }
        } catch {
          skippedRows += 1;
        }
      }
    }
  }

  for (let i = 0; i < records.length; i++) {
    const mapped = mapGenericRecord(records[i], i, catalog);
    if (mapped.llm) llmEvents.push(mapped.llm);
    else if (mapped.tool) toolEvents.push(mapped.tool);
    else skippedRows += 1;
  }

  return { llmEvents, toolEvents, skippedRows };
}

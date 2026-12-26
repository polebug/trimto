import type { PriceCatalog } from "../core/pricing.js";
import type { CanonicalLlmEvent, CanonicalToolEvent, TraceLoadResult } from "../core/types.js";
import { mapGenericRecord, parseCsv, parseJsonlOrCsv } from "./jsonl-csv.js";
import { normalizeLlmRecord, parseNumber, parseTimestampMs } from "./normalize.js";

export function detectPlatformFormat(
  content: string,
  filePath: string,
): TraceLoadResult["format"] | null {
  const head = content.slice(0, 4096);
  if (head.includes("$ai_generation") || head.includes("$ai_input_tokens")) return "posthog";
  if (head.includes('"calculatedTotalCost"') || head.includes('"type":"GENERATION"') || head.includes('"type": "GENERATION"')) {
    return "langfuse";
  }
  if (head.includes("helicone") || /helicone/i.test(filePath)) return "helicone";
  return null;
}

export function parseLangfuseExport(
  content: string,
  catalog: PriceCatalog,
): { llmEvents: CanonicalLlmEvent[]; toolEvents: CanonicalToolEvent[]; skippedRows: number } {
  const llmEvents: CanonicalLlmEvent[] = [];
  const toolEvents: CanonicalToolEvent[] = [];
  let skippedRows = 0;

  let items: Record<string, unknown>[] = [];
  const trimmed = content.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      items = parsed as Record<string, unknown>[];
    } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).data)) {
      items = (parsed as Record<string, unknown>).data as Record<string, unknown>[];
    }
  } else {
    items = parseCsv(content);
  }

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const type = String(it.type ?? "GENERATION").toUpperCase();
    if (type !== "GENERATION" && type !== "") continue;

    const usage = (it.usageDetails ?? it.usage ?? {}) as Record<string, unknown>;
    const startMs = parseTimestampMs(it.startTime ?? it.createdAt);
    const endMs = it.endTime ? parseTimestampMs(it.endTime) : undefined;
    const ev = normalizeLlmRecord(
      {
        eventId: typeof it.id === "string" ? it.id : undefined,
        timestampMs: startMs,
        traceId: typeof it.traceId === "string" ? it.traceId : undefined,
        sessionId: typeof it.sessionId === "string" ? it.sessionId : undefined,
        functionId: typeof it.name === "string" ? it.name : undefined,
        modelId: typeof it.model === "string" ? it.model : undefined,
        rawInputTokens: parseNumber(usage.input ?? usage.promptTokens ?? it.promptTokens),
        cacheReadTokens: parseNumber(usage.input_cache_read ?? usage.cacheReadInputTokens),
        cacheWriteTotalTokens: parseNumber(usage.input_cache_creation ?? usage.cacheCreationInputTokens),
        outputTokens: parseNumber(usage.output ?? usage.completionTokens ?? it.completionTokens),
        reasoningTokens: parseNumber(usage.reasoning ?? usage.reasoningTokens),
        durationMs: endMs !== undefined ? Math.max(0, endMs - startMs) : parseNumber(it.latency),
        statusRaw: typeof it.level === "string" && it.level === "ERROR" ? "error" : "ok",
        reportedCostUsd: parseNumber(it.calculatedTotalCost ?? it.totalCost),
      },
      `lf-${i + 1}`,
      catalog,
    );
    if (ev) llmEvents.push(ev);
    else skippedRows += 1;
  }

  return { llmEvents, toolEvents, skippedRows };
}

export function parsePostHogExport(
  content: string,
  isCsv: boolean,
  catalog: PriceCatalog,
): { llmEvents: CanonicalLlmEvent[]; toolEvents: CanonicalToolEvent[]; skippedRows: number } {
  const res = parseJsonlOrCsv(content, isCsv ? "csv" : "jsonl", catalog);
  return res;
}

export function parseHeliconeExport(
  content: string,
  isCsv: boolean,
  catalog: PriceCatalog,
): { llmEvents: CanonicalLlmEvent[]; toolEvents: CanonicalToolEvent[]; skippedRows: number } {
  const records = isCsv
    ? parseCsv(content)
    : content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as Record<string, unknown>];
          } catch {
            return [];
          }
        });

  const llmEvents: CanonicalLlmEvent[] = [];
  let skippedRows = 0;
  for (let i = 0; i < records.length; i++) {
    const mapped = mapGenericRecord(records[i], i, catalog);
    if (mapped.llm) llmEvents.push(mapped.llm);
    else skippedRows += 1;
  }
  return { llmEvents, toolEvents: [], skippedRows };
}

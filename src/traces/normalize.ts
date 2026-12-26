import { type PriceCatalog, resolveModelPrice } from "../core/pricing.js";
import type { CanonicalLlmEvent, LlmCallStatus } from "../core/types.js";

export interface RawLlmRecord {
  eventId?: string;
  timestampMs?: number;
  traceId?: string;
  sessionId?: string;
  stepIndex?: number;
  feature?: string;
  functionId?: string;
  provider?: string;
  modelId?: string;
  rawInputTokens?: number;
  explicitUncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTotalTokens?: number;
  cacheWriteShortTokens?: number;
  cacheWriteLongTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  durationMs?: number;
  statusRaw?: string;
  errorCode?: string;
  reportedCostUsd?: number;
  toolCallNames?: string[];
  serviceTierRaw?: string;
  serverToolCalls?: number;
  /** Override input semantics when known from exporter (e.g. OTel/AI-SDK is inclusive; raw Anthropic is disjoint). */
  inputSemanticsHint?: "inclusive" | "disjoint";
}

export function parseTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Detect seconds vs milliseconds vs nanoseconds
    if (raw > 1e16) return Math.round(raw / 1e6); // OTel unixNano
    if (raw > 1e12) return Math.round(raw);
    if (raw > 1e9) return Math.round(raw * 1000);
    return Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const s = raw.trim();
    if (/^\d{10,19}$/.test(s)) return parseTimestampMs(Number(s));
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export function parseNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function normalizeStatus(raw?: string): LlmCallStatus {
  if (!raw) return "ok";
  const s = raw.trim().toLowerCase();
  if (s === "ok" || s === "stop" || s === "end_turn" || s === "tool-calls" || s === "tool_calls" || s === "tool_use" || s === "completed" || s === "success") {
    return "ok";
  }
  if (s.includes("length") || s.includes("max_tokens")) return "length_limit";
  if (s.includes("timeout") || s.includes("abort")) return "timeout";
  if (s.includes("filter") || s.includes("refusal") || s.includes("safety")) return "content_filter";
  if (s.includes("err") || s.includes("fail")) return "error";
  return "ok";
}

export function normalizeServiceTier(raw?: string): CanonicalLlmEvent["serviceTier"] {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (s.includes("priority")) return "priority";
  if (s.includes("batch")) return "batch";
  if (s.includes("flex")) return "flex";
  if (s.includes("standard") || s.includes("default")) return "standard";
  return undefined;
}

export function normalizeLlmRecord(
  raw: RawLlmRecord,
  fallbackId: string,
  catalog: PriceCatalog,
): CanonicalLlmEvent | null {
  const modelId = (raw.modelId ?? "").trim();
  if (!modelId && raw.rawInputTokens === undefined && raw.outputTokens === undefined) {
    return null;
  }

  const rule = modelId ? resolveModelPrice(catalog, modelId) : null;
  const cacheRead = Math.max(0, Math.round(raw.cacheReadTokens ?? 0));
  const cwLong = Math.max(0, Math.round(raw.cacheWriteLongTokens ?? 0));
  const cwShort =
    raw.cacheWriteShortTokens !== undefined
      ? Math.max(0, Math.round(raw.cacheWriteShortTokens))
      : Math.max(0, Math.round((raw.cacheWriteTotalTokens ?? 0) - cwLong));
  const cwTotal = cwShort + cwLong;
  const rawIn = Math.max(0, Math.round(raw.rawInputTokens ?? 0));

  let uncachedInput: number;
  if (raw.explicitUncachedInputTokens !== undefined) {
    uncachedInput = Math.max(0, Math.round(raw.explicitUncachedInputTokens));
  } else {
    const semantics = raw.inputSemanticsHint ?? rule?.inputSemantics ?? "inclusive";
    if (semantics === "inclusive") {
      // Inclusive input_tokens includes cacheRead (and often cacheWrite in AI SDK)
      if (rawIn >= cacheRead + cwTotal) {
        uncachedInput = rawIn - cacheRead - cwTotal;
      } else if (rawIn >= cacheRead) {
        uncachedInput = rawIn - cacheRead;
      } else {
        uncachedInput = rawIn;
      }
    } else {
      // Raw Anthropic API: input_tokens is already disjoint uncached input
      uncachedInput = rawIn;
    }
  }

  const totalInputTokens = uncachedInput + cacheRead + cwTotal;
  const outputTokens = Math.max(0, Math.round(raw.outputTokens ?? 0));
  const reasoningTokens = Math.max(0, Math.round(raw.reasoningTokens ?? 0));

  return {
    eventId: raw.eventId?.trim() || fallbackId,
    timestampMs: raw.timestampMs ?? Date.now(),
    traceId: raw.traceId?.trim() || undefined,
    sessionId: raw.sessionId?.trim() || undefined,
    stepIndex: raw.stepIndex,
    feature: raw.feature?.trim() || undefined,
    functionId: raw.functionId?.trim() || undefined,
    provider: raw.provider?.trim() || rule?.provider || undefined,
    modelId: modelId || "unknown",
    inputTokens: uncachedInput,
    totalInputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteShortTokens: cwShort,
    cacheWriteLongTokens: cwLong,
    outputTokens,
    reasoningTokens,
    durationMs: raw.durationMs !== undefined ? Math.max(0, Math.round(raw.durationMs)) : undefined,
    status: normalizeStatus(raw.statusRaw),
    errorCode: raw.errorCode?.trim() || undefined,
    reportedCostUsd: raw.reportedCostUsd,
    toolCallNames: raw.toolCallNames && raw.toolCallNames.length > 0 ? raw.toolCallNames : undefined,
    serviceTier: normalizeServiceTier(raw.serviceTierRaw),
    serverToolCalls: raw.serverToolCalls,
  };
}

import { type PriceCatalog, resolveModelPrice } from "../core/pricing.js";
import type {
  BillingMode,
  CanonicalLlmEvent,
  LlmCallStatus,
  UsageCompleteness,
} from "../core/types.js";

export interface RawLlmRecord {
  eventId?: string;
  providerRequestId?: string;
  iterationIndex?: number;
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
  /** True for Gemini `usageMetadata` where `thoughtsTokenCount` is billed separately from `candidatesTokenCount`. */
  thoughtsSeparateFromOutput?: boolean;
  toolUsePromptTokens?: number;
  durationMs?: number;
  statusRaw?: string;
  incompleteReason?: string;
  errorCode?: string;
  reportedCostUsd?: number;
  billingModeRaw?: string;
  deploymentId?: string;
  cacheMissReason?: string;
  eligiblePrefixTokens?: number;
  cacheScopeKey?: string;
  prefixHash?: string;
  requestFingerprint?: string;
  previousResponseId?: string;
  backgroundCompletionWindowRaw?: string;
  clientDisconnected?: boolean;
  toolErrorCount?: number;
  toolErrorNames?: string[];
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

export function normalizeStatus(raw?: string, incompleteReason?: string): LlmCallStatus {
  const inc = (incompleteReason ?? "").trim().toLowerCase();
  if (inc.includes("max_output_tokens") || inc.includes("length")) return "length_limit";
  if (inc.includes("content_filter") || inc.includes("refusal")) return "content_filter";
  if (!raw) return "ok";
  const s = raw.trim().toLowerCase();
  if (
    s === "ok" ||
    s === "stop" ||
    s === "end_turn" ||
    s === "tool-calls" ||
    s === "tool_calls" ||
    s === "tool_use" ||
    s === "completed" ||
    s === "success"
  ) {
    return "ok";
  }
  if (s.includes("length") || s.includes("max_tokens") || s.includes("max_output_tokens")) {
    return "length_limit";
  }
  if (s.includes("timeout") || s.includes("abort") || s.includes("cancel")) return "timeout";
  if (s.includes("filter") || s.includes("refusal") || s.includes("safety")) return "content_filter";
  if (s.includes("err") || s.includes("fail") || s === "incomplete") return "error";
  return "ok";
}

export function normalizeServiceTier(raw?: string): CanonicalLlmEvent["serviceTier"] {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (s.includes("priority") || s.includes("fast") || s.includes("ultrafast")) return "priority";
  if (s.includes("batch")) return "batch";
  if (s.includes("flex")) return "flex";
  if (s.includes("standard") || s.includes("default") || s.includes("auto")) return "standard";
  return undefined;
}

export function normalizeBillingMode(raw?: string): BillingMode | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (
    s.includes("sub") ||
    s.includes("plan") ||
    s.includes("seat") ||
    s.includes("included") ||
    s.includes("pro_quota") ||
    s.includes("max_quota")
  ) {
    return "subscription";
  }
  if (s.includes("credit") || s.includes("grant") || s.includes("promo")) return "credit_grant";
  if (s.includes("payg") || s.includes("api") || s.includes("metered") || s.includes("usage") || s.includes("on_demand")) {
    return "payg";
  }
  return "unknown";
}

export function normalizeBackgroundWindow(raw?: string): "2h" | "8h" | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "2h" || s === "2_hours" || s === "2hours") return "2h";
  if (s === "8h" || s === "8_hours" || s === "8hours") return "8h";
  return undefined;
}

export function normalizeLlmRecord(
  raw: RawLlmRecord,
  fallbackId: string,
  catalog: PriceCatalog,
): CanonicalLlmEvent | null {
  const modelId = (raw.modelId ?? "").trim();
  const hasAnyInput = raw.rawInputTokens !== undefined || raw.explicitUncachedInputTokens !== undefined;
  const hasAnyOutput = raw.outputTokens !== undefined || raw.reasoningTokens !== undefined;
  if (!modelId && !hasAnyInput && !hasAnyOutput) {
    return null;
  }

  const rule = modelId ? resolveModelPrice(catalog, modelId, raw.provider) : null;
  const cacheReadAvailable = raw.cacheReadTokens !== undefined;
  const cacheWriteAvailable =
    raw.cacheWriteShortTokens !== undefined ||
    raw.cacheWriteLongTokens !== undefined ||
    raw.cacheWriteTotalTokens !== undefined;
  const reasoningAvailable = raw.reasoningTokens !== undefined;

  let usageCompleteness: UsageCompleteness = "complete";
  if (!hasAnyInput && !hasAnyOutput) {
    usageCompleteness = "missing";
  } else if (!hasAnyInput || !hasAnyOutput) {
    usageCompleteness = "partial";
  }

  const cacheRead = Math.max(0, Math.round(raw.cacheReadTokens ?? 0));
  const cwLong = Math.max(0, Math.round(raw.cacheWriteLongTokens ?? 0));
  const cwShort =
    raw.cacheWriteShortTokens !== undefined
      ? Math.max(0, Math.round(raw.cacheWriteShortTokens))
      : Math.max(0, Math.round((raw.cacheWriteTotalTokens ?? 0) - cwLong));
  const cwTotal = cwShort + cwLong;
  const rawIn = Math.max(0, Math.round(raw.rawInputTokens ?? 0));
  const toolUseIn = Math.max(0, Math.round(raw.toolUsePromptTokens ?? 0));

  let uncachedInput: number;
  if (raw.explicitUncachedInputTokens !== undefined) {
    uncachedInput = Math.max(0, Math.round(raw.explicitUncachedInputTokens)) + toolUseIn;
  } else {
    const semantics = raw.inputSemanticsHint ?? rule?.inputSemantics ?? "inclusive";
    if (semantics === "inclusive") {
      // Inclusive input_tokens includes cacheRead (and often cacheWrite in Responses / AI SDK)
      if (rawIn >= cacheRead + cwTotal) {
        uncachedInput = rawIn - cacheRead - cwTotal + toolUseIn;
      } else if (rawIn >= cacheRead) {
        uncachedInput = rawIn - cacheRead + toolUseIn;
      } else {
        uncachedInput = rawIn + toolUseIn;
      }
    } else {
      // Raw Anthropic API: input_tokens is already disjoint uncached input
      uncachedInput = rawIn + toolUseIn;
    }
  }

  const totalInputTokens = uncachedInput + cacheRead + cwTotal;
  const reasoningTokens = Math.max(0, Math.round(raw.reasoningTokens ?? 0));
  const baseOutput = Math.max(0, Math.round(raw.outputTokens ?? 0));
  // Gemini reports thoughtsTokenCount separately from candidatesTokenCount, while both bill at output rate.
  const outputTokens =
    raw.thoughtsSeparateFromOutput && reasoningTokens > 0
      ? baseOutput + reasoningTokens
      : baseOutput;

  return {
    eventId: raw.eventId?.trim() || fallbackId,
    providerRequestId: raw.providerRequestId?.trim() || undefined,
    iterationIndex: raw.iterationIndex,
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
    ...(toolUseIn > 0 ? { toolUsePromptTokens: toolUseIn } : {}),
    usageCompleteness,
    cacheReadAvailable,
    cacheWriteAvailable,
    reasoningAvailable,
    billingMode: normalizeBillingMode(raw.billingModeRaw),
    deploymentId: raw.deploymentId?.trim() || undefined,
    cacheMissReason: raw.cacheMissReason?.trim() || undefined,
    eligiblePrefixTokens:
      raw.eligiblePrefixTokens !== undefined && raw.eligiblePrefixTokens >= 0
        ? Math.round(raw.eligiblePrefixTokens)
        : undefined,
    cacheScopeKey: raw.cacheScopeKey?.trim() || undefined,
    prefixHash: raw.prefixHash?.trim() || undefined,
    requestFingerprint: raw.requestFingerprint?.trim() || undefined,
    previousResponseId: raw.previousResponseId?.trim() || undefined,
    backgroundCompletionWindow: normalizeBackgroundWindow(raw.backgroundCompletionWindowRaw),
    clientDisconnected: raw.clientDisconnected || undefined,
    toolErrorCount:
      raw.toolErrorCount !== undefined && raw.toolErrorCount > 0
        ? Math.round(raw.toolErrorCount)
        : undefined,
    toolErrorNames:
      raw.toolErrorNames && raw.toolErrorNames.length > 0 ? raw.toolErrorNames : undefined,
    durationMs: raw.durationMs !== undefined ? Math.max(0, Math.round(raw.durationMs)) : undefined,
    status: normalizeStatus(raw.statusRaw, raw.incompleteReason),
    errorCode: raw.errorCode?.trim() || undefined,
    reportedCostUsd: raw.reportedCostUsd,
    toolCallNames: raw.toolCallNames && raw.toolCallNames.length > 0 ? raw.toolCallNames : undefined,
    serviceTier: normalizeServiceTier(raw.serviceTierRaw),
    serverToolCalls: raw.serverToolCalls,
  };
}

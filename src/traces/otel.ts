import type { PriceCatalog } from "../core/pricing.js";
import type { CanonicalLlmEvent, CanonicalToolEvent } from "../core/types.js";
import { normalizeLlmRecord, parseNumber, parseTimestampMs } from "./normalize.js";

interface OtelAttr {
  key: string;
  value?: {
    stringValue?: string;
    intValue?: string | number;
    doubleValue?: number;
    boolValue?: boolean;
  };
}

interface RawOtelSpan {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: OtelAttr[] | Record<string, unknown>;
  status?: { code?: number | string; message?: string };
}

function unwrapAttrs(raw?: OtelAttr[] | Record<string, unknown>): Record<string, unknown> {
  if (!raw) return {};
  if (!Array.isArray(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const attr of raw) {
    if (!attr?.key || !attr.value) continue;
    const v = attr.value;
    if (v.stringValue !== undefined) out[attr.key] = v.stringValue;
    else if (v.intValue !== undefined) out[attr.key] = Number(v.intValue);
    else if (v.doubleValue !== undefined) out[attr.key] = v.doubleValue;
    else if (v.boolValue !== undefined) out[attr.key] = v.boolValue;
  }
  return out;
}

function collectSpans(root: unknown): Array<{ span: RawOtelSpan; serviceName?: string }> {
  const out: Array<{ span: RawOtelSpan; serviceName?: string }> = [];
  if (!root || typeof root !== "object") return out;

  if (Array.isArray(root)) {
    for (const item of root) out.push(...collectSpans(item));
    return out;
  }

  const obj = root as Record<string, unknown>;
  if (Array.isArray(obj.resourceSpans)) {
    for (const rs of obj.resourceSpans as Array<Record<string, unknown>>) {
      const resAttrs = unwrapAttrs(
        (rs.resource as Record<string, unknown> | undefined)?.attributes as OtelAttr[] | undefined,
      );
      const serviceName = typeof resAttrs["service.name"] === "string" ? resAttrs["service.name"] : undefined;
      const scopes = (rs.scopeSpans ?? rs.instrumentationLibrarySpans ?? []) as Array<Record<string, unknown>>;
      for (const ss of scopes) {
        const spans = (ss.spans ?? []) as RawOtelSpan[];
        for (const span of spans) out.push({ span, serviceName });
      }
    }
    return out;
  }

  if (Array.isArray(obj.spans)) {
    for (const span of obj.spans as RawOtelSpan[]) out.push({ span });
    return out;
  }

  if ("spanId" in obj || "attributes" in obj) {
    out.push({ span: obj as RawOtelSpan });
  }
  return out;
}

export function isOtelPayload(content: string): boolean {
  const head = content.slice(0, 4096);
  return (
    head.includes('"resourceSpans"') ||
    head.includes('"gen_ai.usage') ||
    head.includes('"ai.telemetry.functionId"')
  );
}

export function parseOtelJson(
  content: string,
  catalog: PriceCatalog,
): {
  llmEvents: CanonicalLlmEvent[];
  toolEvents: CanonicalToolEvent[];
  skippedRows: number;
} {
  const llmEvents: CanonicalLlmEvent[] = [];
  const toolEvents: CanonicalToolEvent[] = [];
  let skippedRows = 0;

  let parsedRoots: unknown[] = [];
  const trimmed = content.trim();
  if (trimmed.startsWith("{") && trimmed.includes("\n{")) {
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        parsedRoots.push(JSON.parse(line));
      } catch {
        skippedRows += 1;
      }
    }
  } else {
    parsedRoots = [JSON.parse(trimmed)];
  }

  const allSpans = parsedRoots.flatMap((r) => collectSpans(r));

  // Identify traces that contain inner `.doGenerate` / `.doStream` spans so outer AI SDK wrapper spans aren't double-counted.
  const tracesWithInnerProviderSpan = new Set<string>();
  for (const { span } of allSpans) {
    if (span.traceId && span.name && /\.do(?:Generate|Stream)$/.test(span.name)) {
      tracesWithInnerProviderSpan.add(span.traceId);
    }
  }

  for (let i = 0; i < allSpans.length; i++) {
    const { span, serviceName } = allSpans[i];
    const attrs = unwrapAttrs(span.attributes);
    const name = span.name ?? "";

    // Skip outer Vercel AI SDK wrapper span when child provider spans exist in the same trace
    if (
      span.traceId &&
      tracesWithInnerProviderSpan.has(span.traceId) &&
      /^ai\.(?:generateText|streamText|generateObject|streamObject)$/.test(name)
    ) {
      continue;
    }

    // Tool call spans
    if (name === "ai.toolCall" || attrs["gen_ai.operation.name"] === "execute_tool") {
      const toolName = String(attrs["ai.toolCall.name"] ?? attrs["gen_ai.tool.name"] ?? "").trim();
      if (toolName) {
        const startMs = parseTimestampMs(span.startTimeUnixNano);
        const endMs = span.endTimeUnixNano ? parseTimestampMs(span.endTimeUnixNano) : undefined;
        const resultStr = typeof attrs["ai.toolCall.result"] === "string" ? attrs["ai.toolCall.result"] : undefined;
        const isErr =
          span.status?.code === 2 ||
          span.status?.code === "STATUS_CODE_ERROR" ||
          attrs["ai.toolCall.isError"] === true ||
          attrs["mcp.tool.isError"] === true;
        toolEvents.push({
          timestampMs: startMs,
          traceId: span.traceId,
          functionId: typeof attrs["ai.telemetry.functionId"] === "string" ? attrs["ai.telemetry.functionId"] : undefined,
          toolCallId: typeof attrs["ai.toolCall.id"] === "string" ? attrs["ai.toolCall.id"] : undefined,
          toolName,
          argsHash: typeof attrs["ai.toolCall.args"] === "string" ? attrs["ai.toolCall.args"].slice(0, 120) : undefined,
          errorCode: isErr && typeof span.status?.message === "string" ? span.status.message : undefined,
          durationMs: endMs !== undefined ? Math.max(0, endMs - startMs) : undefined,
          outputBytes: resultStr ? Buffer.byteLength(resultStr, "utf8") : undefined,
          status: isErr ? "error" : "ok",
        });
      }
      continue;
    }

    const inputTok = parseNumber(
      attrs["gen_ai.usage.input_tokens"] ??
        attrs["gen_ai.usage.prompt_tokens"] ??
        attrs["ai.usage.promptTokens"],
    );
    const outputTok = parseNumber(
      attrs["gen_ai.usage.output_tokens"] ??
        attrs["gen_ai.usage.completion_tokens"] ??
        attrs["ai.usage.completionTokens"],
    );
    const modelId = String(
      attrs["gen_ai.response.model"] ??
        attrs["gen_ai.request.model"] ??
        attrs["ai.model.id"] ??
        "",
    ).trim();

    if (inputTok === undefined && outputTok === undefined && !modelId) {
      skippedRows += 1;
      continue;
    }

    const startMs = parseTimestampMs(span.startTimeUnixNano);
    const endMs = span.endTimeUnixNano ? parseTimestampMs(span.endTimeUnixNano) : undefined;
    const isErr = span.status?.code === 2 || span.status?.code === "STATUS_CODE_ERROR";

    const ev = normalizeLlmRecord(
      {
        eventId: span.spanId ?? `otel-${i + 1}`,
        providerRequestId:
          typeof attrs["gen_ai.response.id"] === "string" ? attrs["gen_ai.response.id"] : undefined,
        timestampMs: startMs,
        traceId: span.traceId,
        sessionId:
          typeof attrs["gen_ai.conversation.id"] === "string"
            ? attrs["gen_ai.conversation.id"]
            : typeof attrs["session.id"] === "string"
              ? attrs["session.id"]
              : typeof attrs["langfuse.session.id"] === "string"
                ? attrs["langfuse.session.id"]
                : typeof attrs["ai.telemetry.metadata.sessionId"] === "string"
                  ? attrs["ai.telemetry.metadata.sessionId"]
                  : undefined,
        feature: serviceName ?? (typeof attrs["ai.telemetry.metadata.surface"] === "string" ? attrs["ai.telemetry.metadata.surface"] : undefined),
        functionId:
          typeof attrs["ai.telemetry.functionId"] === "string"
            ? attrs["ai.telemetry.functionId"]
            : name || undefined,
        provider: String(attrs["gen_ai.provider.name"] ?? attrs["gen_ai.system"] ?? attrs["ai.model.provider"] ?? "").trim() || undefined,
        modelId,
        rawInputTokens: inputTok,
        cacheReadTokens: parseNumber(
          attrs["gen_ai.usage.cache_read.input_tokens"] ?? attrs["ai.usage.cachedInputTokens"],
        ),
        cacheWriteTotalTokens: parseNumber(attrs["gen_ai.usage.cache_creation.input_tokens"]),
        cacheWriteShortTokens: parseNumber(attrs["gen_ai.usage.cache_creation.ephemeral_5m_input_tokens"]),
        cacheWriteLongTokens: parseNumber(attrs["gen_ai.usage.cache_creation.ephemeral_1h_input_tokens"]),
        outputTokens: outputTok,
        reasoningTokens: parseNumber(
          attrs["gen_ai.usage.reasoning_tokens"] ?? attrs["ai.usage.reasoningTokens"],
        ),
        billingModeRaw:
          typeof attrs["ai.telemetry.metadata.billingMode"] === "string"
            ? attrs["ai.telemetry.metadata.billingMode"]
            : undefined,
        deploymentId:
          typeof attrs["service.version"] === "string"
            ? attrs["service.version"]
            : typeof attrs["deployment.id"] === "string"
              ? attrs["deployment.id"]
              : undefined,
        durationMs: endMs !== undefined ? Math.max(0, endMs - startMs) : undefined,
        statusRaw: isErr ? "error" : String(attrs["gen_ai.response.finish_reasons"] ?? attrs["ai.response.finishReason"] ?? "ok"),
        reportedCostUsd: parseNumber(attrs["gen_ai.usage.cost"] ?? attrs["ai.usage.costUsd"]),
        inputSemanticsHint: "inclusive",
      },
      `otel-${i + 1}`,
      catalog,
    );

    if (ev) llmEvents.push(ev);
    else skippedRows += 1;
  }

  return { llmEvents, toolEvents, skippedRows };
}

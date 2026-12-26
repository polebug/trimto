import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PriceCatalog } from "../core/pricing.js";
import type { TraceLoadResult } from "../core/types.js";
import { parseJsonlOrCsv } from "./jsonl-csv.js";
import { isOtelPayload, parseOtelJson } from "./otel.js";
import {
  detectPlatformFormat,
  parseHeliconeExport,
  parseLangfuseExport,
  parsePostHogExport,
} from "./platforms.js";

export interface LoadTracesOptions {
  readonly windowDays?: number;
  readonly nowMs?: number;
}

function looksLikeCsvText(content: string): boolean {
  const firstLine = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return false;
  if (firstLine.startsWith("{") || firstLine.startsWith("[")) return false;
  return firstLine.includes(",") && /(?:token|model|cost|timestamp|occurred_at|function|prompt|input|output)/i.test(firstLine);
}

export function loadTracesFromText(
  content: string,
  catalog: PriceCatalog,
  opts: LoadTracesOptions & {
    readonly sourceLabel?: string;
    readonly isCsvHint?: boolean;
  } = {},
): TraceLoadResult {
  const sourceLabel = opts.sourceLabel ?? "<pasted-logs>";
  const isCsv = opts.isCsvHint ?? looksLikeCsvText(content);

  let format: TraceLoadResult["format"];
  let parsed: {
    llmEvents: TraceLoadResult["llmEvents"];
    toolEvents: TraceLoadResult["toolEvents"];
    skippedRows: number;
  };

  if (!isCsv && isOtelPayload(content)) {
    format = "otel";
    parsed = parseOtelJson(content, catalog);
  } else {
    const plat = detectPlatformFormat(content, sourceLabel);
    if (plat === "langfuse") {
      format = "langfuse";
      parsed = parseLangfuseExport(content, catalog);
    } else if (plat === "posthog") {
      format = "posthog";
      parsed = parsePostHogExport(content, isCsv, catalog);
    } else if (plat === "helicone") {
      format = "helicone";
      parsed = parseHeliconeExport(content, isCsv, catalog);
    } else {
      format = isCsv ? "csv" : "jsonl";
      parsed = parseJsonlOrCsv(content, format, catalog);
    }
  }

  let llmEvents = parsed.llmEvents;
  let toolEvents = parsed.toolEvents;

  if (opts.windowDays && opts.windowDays > 0 && llmEvents.length > 0) {
    const maxTs = llmEvents.reduce((m, e) => Math.max(m, e.timestampMs), 0);
    const anchor = opts.nowMs ?? maxTs;
    const cutoff = anchor - opts.windowDays * 86_400_000;
    llmEvents = llmEvents.filter((e) => e.timestampMs >= cutoff);
    toolEvents = toolEvents.filter((e) => e.timestampMs >= cutoff);
  }

  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = 0;
  for (const e of llmEvents) {
    if (e.timestampMs < minTs) minTs = e.timestampMs;
    if (e.timestampMs > maxTs) maxTs = e.timestampMs;
  }

  const inferredDays =
    Number.isFinite(minTs) && maxTs > minTs
      ? Math.max(1, Math.ceil((maxTs - minTs) / 86_400_000))
      : opts.windowDays ?? 14;

  return {
    format,
    sourcePath: sourceLabel,
    llmEvents,
    toolEvents,
    skippedRows: parsed.skippedRows,
    windowStartMs: Number.isFinite(minTs) ? minTs : undefined,
    windowEndMs: maxTs > 0 ? maxTs : undefined,
    windowDays: opts.windowDays ?? inferredDays,
  };
}

export function loadTraces(
  filePath: string,
  catalog: PriceCatalog,
  opts: LoadTracesOptions = {},
): TraceLoadResult {
  const abs = resolve(filePath);
  const content = readFileSync(abs, "utf8");
  return loadTracesFromText(content, catalog, {
    ...opts,
    sourceLabel: abs,
    isCsvHint: abs.toLowerCase().endsWith(".csv"),
  });
}

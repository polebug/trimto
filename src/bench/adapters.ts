import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type PriceCatalog, priceEvent } from "../core/pricing.js";
import {
  type BenchCase,
  type BenchVariantConfig,
  type TokenTotals,
  type Value,
  known,
  unavailable,
} from "../core/types.js";
import { normalizeLlmRecord } from "../traces/normalize.js";

export interface VariantExecutionOutput {
  readonly text: string;
  readonly parsedJson?: unknown;
  readonly toolCalls?: string[];
  readonly modelUsed: string;
  readonly durationMs: number;
  readonly tokens: TokenTotals;
  readonly costMicroUsd: Value<number>;
  /** Auxiliary call cost (summarizer/router/lookup) reported by runner, in micro-USD. */
  readonly overheadCostMicroUsd?: number;
  readonly error?: string;
}

export type BenchExecutor = (
  variant: BenchVariantConfig,
  testCase: BenchCase,
  projectPath: string,
  timeoutSec: number,
  catalog: PriceCatalog,
) => Promise<VariantExecutionOutput>;

const ZERO_TOK: TokenTotals = {
  uncachedInput: 0,
  cacheRead: 0,
  cacheWriteShort: 0,
  cacheWriteLong: 0,
  output: 0,
  reasoning: 0,
};

function inferProvider(variant: BenchVariantConfig): "openai" | "anthropic" | "google" {
  if (variant.provider) return variant.provider;
  const m = (variant.model ?? "").toLowerCase();
  if (m.includes("claude")) return "anthropic";
  if (m.includes("gemini")) return "google";
  return "openai";
}

function userMessageFromInput(input: unknown): string {
  if (typeof input === "string") return input;
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    if (typeof o.message === "string") return o.message;
    if (typeof o.prompt === "string") return o.prompt;
  }
  return JSON.stringify(input);
}

export async function runCommandAdapter(
  variant: BenchVariantConfig,
  testCase: BenchCase,
  projectPath: string,
  timeoutSec: number,
  catalog: PriceCatalog,
): Promise<VariantExecutionOutput> {
  const started = performance.now();
  try {
    const stdout = execFileSync("sh", ["-c", variant.command!], {
      cwd: variant.cwd ? resolve(projectPath, variant.cwd) : projectPath,
      env: { ...process.env, ...(variant.env ?? {}) },
      input: JSON.stringify({
        caseId: testCase.id,
        input: testCase.input,
        variant: variant.name,
        model: variant.model,
      }),
      encoding: "utf8",
      timeout: timeoutSec * 1000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const measuredMs = Math.round(performance.now() - started);
    const trimmed = stdout.trim();
    const lines = trimmed.split(/\r?\n/).filter(Boolean);
    const lastJsonLine = [...lines].reverse().find((l) => l.trim().startsWith("{"));
    const parsed = JSON.parse(lastJsonLine ?? trimmed) as Record<string, unknown>;
    const durationMs = typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs) ? Math.round(parsed.durationMs) : measuredMs;
    const usage = (parsed.usage ?? {}) as Record<string, unknown>;
    const modelUsed = typeof parsed.model === "string" ? parsed.model : variant.model ?? "unknown";
    const ev = normalizeLlmRecord(
      {
        modelId: modelUsed,
        rawInputTokens: typeof usage.inputTokens === "number" ? usage.inputTokens : undefined,
        cacheReadTokens: typeof usage.cacheReadTokens === "number" ? usage.cacheReadTokens : undefined,
        cacheWriteShortTokens: typeof usage.cacheWriteTokens === "number" ? usage.cacheWriteTokens : undefined,
        outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : undefined,
        reasoningTokens: typeof usage.reasoningTokens === "number" ? usage.reasoningTokens : undefined,
        reportedCostUsd: typeof parsed.costUsd === "number" ? parsed.costUsd : undefined,
      },
      `bench-${testCase.id}`,
      catalog,
    );
    const priced = ev ? priceEvent(ev, catalog) : null;
    const overheadCostMicroUsd =
      typeof parsed.overheadCostUsd === "number" && Number.isFinite(parsed.overheadCostUsd) && parsed.overheadCostUsd > 0
        ? Math.round(parsed.overheadCostUsd * 1_000_000)
        : undefined;
    const outVal = parsed.output;
    const text = typeof outVal === "string" ? outVal : JSON.stringify(outVal ?? "");
    return {
      text,
      parsedJson: typeof outVal === "object" && outVal !== null ? outVal : undefined,
      toolCalls: Array.isArray(parsed.toolCalls) ? (parsed.toolCalls as string[]) : undefined,
      modelUsed,
      durationMs,
      tokens: ev
        ? {
            uncachedInput: ev.inputTokens,
            cacheRead: ev.cacheReadTokens,
            cacheWriteShort: ev.cacheWriteShortTokens,
            cacheWriteLong: ev.cacheWriteLongTokens,
            output: ev.outputTokens,
            reasoning: ev.reasoningTokens,
          }
        : ZERO_TOK,
      costMicroUsd: priced ? priced.costMicroUsd : unavailable("missing_usage"),
      ...(overheadCostMicroUsd !== undefined ? { overheadCostMicroUsd } : {}),
    };
  } catch (err) {
    const durationMs = Math.round(performance.now() - started);
    const msg = err instanceof Error ? err.message : String(err);
    return {
      text: "",
      modelUsed: variant.model ?? "unknown",
      durationMs,
      tokens: ZERO_TOK,
      costMicroUsd: unavailable("command_error"),
      error: msg.slice(0, 300),
    };
  }
}

export async function runReplayAdapter(
  variant: BenchVariantConfig,
  testCase: BenchCase,
  projectPath: string,
  timeoutSec: number,
  catalog: PriceCatalog,
): Promise<VariantExecutionOutput> {
  const started = performance.now();
  const provider = inferProvider(variant);
  const model = variant.model!;
  const systemPrompt = variant.systemPromptFile
    ? readFileSync(resolve(projectPath, variant.systemPromptFile), "utf8")
    : variant.systemPrompt;
  const userMsg = userMessageFromInput(testCase.input);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);

  try {
    if (provider === "anthropic") {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
      const body: Record<string, unknown> = {
        model,
        max_tokens: variant.maxOutputTokens ?? 1024,
        messages: [{ role: "user", content: userMsg }],
      };
      if (systemPrompt) {
        body.system = variant.cacheControl
          ? [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }]
          : systemPrompt;
      }
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const json = (await res.json()) as Record<string, unknown>;
      if (!res.ok) throw new Error(`Anthropic ${res.status}: ${JSON.stringify(json).slice(0, 200)}`);
      const content = Array.isArray(json.content) ? (json.content as Array<Record<string, unknown>>) : [];
      const text = content
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => String(b.text))
        .join("\n");
      const u = (json.usage ?? {}) as Record<string, number>;
      const ev = normalizeLlmRecord(
        {
          modelId: model,
          provider: "anthropic",
          rawInputTokens: u.input_tokens ?? 0,
          cacheReadTokens: u.cache_read_input_tokens ?? 0,
          cacheWriteTotalTokens: u.cache_creation_input_tokens ?? 0,
          outputTokens: u.output_tokens ?? 0,
          inputSemanticsHint: "disjoint",
        },
        `replay-${testCase.id}`,
        catalog,
      )!;
      const priced = priceEvent(ev, catalog);
      return {
        text,
        modelUsed: model,
        durationMs: Math.round(performance.now() - started),
        tokens: {
          uncachedInput: ev.inputTokens,
          cacheRead: ev.cacheReadTokens,
          cacheWriteShort: ev.cacheWriteShortTokens,
          cacheWriteLong: ev.cacheWriteLongTokens,
          output: ev.outputTokens,
          reasoning: ev.reasoningTokens,
        },
        costMicroUsd: priced.costMicroUsd,
      };
    }

    if (provider === "google") {
      const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_GENERATIVE_AI_API_KEY;
      if (!apiKey) throw new Error("GEMINI_API_KEY is not set");
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const body: Record<string, unknown> = {
        contents: [{ role: "user", parts: [{ text: userMsg }] }],
        ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
        ...(variant.maxOutputTokens ? { generationConfig: { maxOutputTokens: variant.maxOutputTokens } } : {}),
      };
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const json = (await res.json()) as Record<string, unknown>;
      if (!res.ok) throw new Error(`Gemini ${res.status}: ${JSON.stringify(json).slice(0, 200)}`);
      const cands = (json.candidates as Array<Record<string, unknown>> | undefined) ?? [];
      const parts = ((cands[0]?.content as Record<string, unknown> | undefined)?.parts as Array<Record<string, unknown>> | undefined) ?? [];
      const text = parts.map((p) => String(p.text ?? "")).join("");
      const u = (json.usageMetadata ?? {}) as Record<string, number>;
      const ev = normalizeLlmRecord(
        {
          modelId: model,
          provider: "google",
          rawInputTokens: u.promptTokenCount ?? 0,
          cacheReadTokens: u.cachedContentTokenCount ?? 0,
          outputTokens: u.candidatesTokenCount ?? 0,
          reasoningTokens: u.thoughtsTokenCount ?? 0,
          inputSemanticsHint: "inclusive",
        },
        `replay-${testCase.id}`,
        catalog,
      )!;
      const priced = priceEvent(ev, catalog);
      return {
        text,
        modelUsed: model,
        durationMs: Math.round(performance.now() - started),
        tokens: {
          uncachedInput: ev.inputTokens,
          cacheRead: ev.cacheReadTokens,
          cacheWriteShort: ev.cacheWriteShortTokens,
          cacheWriteLong: ev.cacheWriteLongTokens,
          output: ev.outputTokens,
          reasoning: ev.reasoningTokens,
        },
        costMicroUsd: priced.costMicroUsd,
      };
    }

    // Default: OpenAI chat completions
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
    const messages: Array<{ role: string; content: string }> = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: userMsg });
    const body: Record<string, unknown> = {
      model,
      messages,
      ...(variant.maxOutputTokens ? { max_completion_tokens: variant.maxOutputTokens } : {}),
      ...(variant.reasoningEffort ? { reasoning_effort: variant.reasoningEffort } : {}),
    };
    const res = await fetch(`${process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const json = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${JSON.stringify(json).slice(0, 200)}`);
    const choices = (json.choices as Array<Record<string, unknown>> | undefined) ?? [];
    const text = String((choices[0]?.message as Record<string, unknown> | undefined)?.content ?? "");
    const u = (json.usage ?? {}) as Record<string, unknown>;
    const promptDetails = (u.prompt_tokens_details ?? {}) as Record<string, number>;
    const compDetails = (u.completion_tokens_details ?? {}) as Record<string, number>;
    const ev = normalizeLlmRecord(
      {
        modelId: model,
        provider: "openai",
        rawInputTokens: Number(u.prompt_tokens ?? 0),
        cacheReadTokens: promptDetails.cached_tokens ?? 0,
        outputTokens: Number(u.completion_tokens ?? 0),
        reasoningTokens: compDetails.reasoning_tokens ?? 0,
        inputSemanticsHint: "inclusive",
      },
      `replay-${testCase.id}`,
      catalog,
    )!;
    const priced = priceEvent(ev, catalog);
    return {
      text,
      modelUsed: model,
      durationMs: Math.round(performance.now() - started),
      tokens: {
        uncachedInput: ev.inputTokens,
        cacheRead: ev.cacheReadTokens,
        cacheWriteShort: ev.cacheWriteShortTokens,
        cacheWriteLong: ev.cacheWriteLongTokens,
        output: ev.outputTokens,
        reasoning: ev.reasoningTokens,
      },
      costMicroUsd: priced.costMicroUsd,
    };
  } catch (err) {
    return {
      text: "",
      modelUsed: model,
      durationMs: Math.round(performance.now() - started),
      tokens: ZERO_TOK,
      costMicroUsd: unavailable("replay_error"),
      error: err instanceof Error ? err.message.slice(0, 300) : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export const defaultBenchExecutor: BenchExecutor = async (
  variant,
  testCase,
  projectPath,
  timeoutSec,
  catalog,
) => {
  if (variant.adapter === "command") {
    return runCommandAdapter(variant, testCase, projectPath, timeoutSec, catalog);
  }
  return runReplayAdapter(variant, testCase, projectPath, timeoutSec, catalog);
};

export function makeKnownZeroCost(): Value<number> {
  return known(0);
}

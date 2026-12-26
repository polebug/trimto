import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import YAML from "yaml";
import type { AuditReport, BenchCase, BenchConfig, BenchVariantConfig } from "../core/types.js";

function validateVariant(v: unknown, label: string): BenchVariantConfig {
  if (!v || typeof v !== "object") throw new Error(`Invalid ${label} variant configuration`);
  const obj = v as Record<string, unknown>;
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : label;
  const adapter = obj.adapter === "replay" ? "replay" : obj.adapter === "command" ? "command" : null;
  if (!adapter) throw new Error(`${label}.adapter must be "command" or "replay"`);
  if (adapter === "command" && (typeof obj.command !== "string" || !obj.command.trim())) {
    throw new Error(`${label}.command is required when adapter is "command"`);
  }
  if (adapter === "replay" && (typeof obj.model !== "string" || !obj.model.trim())) {
    throw new Error(`${label}.model is required when adapter is "replay"`);
  }
  return {
    name,
    description: typeof obj.description === "string" && obj.description.trim() ? obj.description.trim() : undefined,
    adapter,
    command: typeof obj.command === "string" ? obj.command : undefined,
    env: obj.env && typeof obj.env === "object" ? (obj.env as Record<string, string>) : undefined,
    cwd: typeof obj.cwd === "string" ? obj.cwd : undefined,
    provider:
      obj.provider === "openai" || obj.provider === "anthropic" || obj.provider === "google"
        ? obj.provider
        : undefined,
    model: typeof obj.model === "string" ? obj.model : undefined,
    systemPrompt: typeof obj.systemPrompt === "string" ? obj.systemPrompt : undefined,
    systemPromptFile: typeof obj.systemPromptFile === "string" ? obj.systemPromptFile : undefined,
    reasoningEffort: typeof obj.reasoningEffort === "string" ? obj.reasoningEffort : undefined,
    maxOutputTokens: typeof obj.maxOutputTokens === "number" ? obj.maxOutputTokens : undefined,
    cacheControl: typeof obj.cacheControl === "boolean" ? obj.cacheControl : undefined,
    overheadCostPerCallUsd:
      typeof obj.overheadCostPerCallUsd === "number" && Number.isFinite(obj.overheadCostPerCallUsd) && obj.overheadCostPerCallUsd >= 0
        ? obj.overheadCostPerCallUsd
        : undefined,
    invalidatesPrefixCache: typeof obj.invalidatesPrefixCache === "boolean" ? obj.invalidatesPrefixCache : undefined,
  };
}

export function loadBenchConfig(configPath: string): { config: BenchConfig; cases: BenchCase[] } {
  const abs = resolve(configPath);
  const raw = readFileSync(abs, "utf8");
  const parsed = (abs.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw)) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object") throw new Error(`Empty or invalid bench config: ${abs}`);

  const feature = typeof parsed.feature === "string" && parsed.feature.trim() ? parsed.feature.trim() : "feature";
  const budgetUsd = typeof parsed.budgetUsd === "number" && parsed.budgetUsd > 0 ? parsed.budgetUsd : 2.0;
  const baseline = validateVariant(parsed.baseline, "baseline");
  if (!Array.isArray(parsed.candidates) || parsed.candidates.length === 0) {
    throw new Error("At least one candidate variant is required in `candidates`");
  }
  const candidates = parsed.candidates.map((c, i) => validateVariant(c, `candidates[${i}]`));

  let cases: BenchCase[] = [];
  if (Array.isArray(parsed.cases)) {
    cases = parsed.cases as BenchCase[];
  } else if (typeof parsed.casesFile === "string" && parsed.casesFile.trim()) {
    const casesAbs = resolve(dirname(abs), parsed.casesFile.trim());
    const content = readFileSync(casesAbs, "utf8").trim();
    if (content.startsWith("[")) {
      cases = JSON.parse(content) as BenchCase[];
    } else {
      cases = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as BenchCase);
    }
  }
  if (cases.length === 0) {
    throw new Error("Bench config must provide at least one replay case via `cases` or `casesFile`");
  }

  return {
    config: {
      schemaVersion: "trimto.bench-config.v1",
      feature,
      functionId: typeof parsed.functionId === "string" ? parsed.functionId : undefined,
      targetRootKey: typeof parsed.targetRootKey === "string" ? parsed.targetRootKey : undefined,
      title: typeof parsed.title === "string" ? parsed.title : undefined,
      monthlyCalls: typeof parsed.monthlyCalls === "number" ? parsed.monthlyCalls : undefined,
      volumeUnit: parsed.volumeUnit === "runs" ? "runs" : parsed.volumeUnit === "calls" ? "calls" : undefined,
      eligibleShare:
        typeof parsed.eligibleShare === "number" && parsed.eligibleShare > 0 && parsed.eligibleShare <= 1
          ? parsed.eligibleShare
          : undefined,
      calibration:
        parsed.calibration && typeof parsed.calibration === "object"
          ? (parsed.calibration as BenchConfig["calibration"])
          : undefined,
      budgetUsd,
      timeoutSec: typeof parsed.timeoutSec === "number" ? parsed.timeoutSec : 60,
      baseline,
      candidates,
      casesFile: typeof parsed.casesFile === "string" ? parsed.casesFile : undefined,
      cases,
    },
    cases,
  };
}

export function scaffoldBenchConfig(
  projectPath: string,
  audit: AuditReport,
  outPath?: string,
): { configPath: string; casesPath: string } {
  const root = resolve(projectPath);
  const configPath = resolve(outPath ?? resolve(root, "trimto.yaml"));
  const casesPath = resolve(dirname(configPath), ".trimto/cases.jsonl");

  const topBench = audit.findings.find((f) => f.estimatedSavings.requiresBenchVerification);
  const topCallsite = audit.scan.callsites[0];
  const feature = topBench?.featureKey ?? topCallsite?.functionId ?? topCallsite?.surface ?? "my-ai-feature";
  const targetRootKey = topBench?.rootKey ?? "flagship_model_overprovisioning";
  const baseModel = topCallsite?.modelId ?? "gpt-4o";
  const candModel = baseModel.includes("claude")
    ? "claude-sonnet-4-5"
    : baseModel.includes("gemini")
      ? "gemini-2.5-flash"
      : "gpt-4o-mini";

  const featureBreakdown = audit.byFeature[feature];
  const monthScale = 30 / Math.max(1, audit.windowDays);
  const inferredMonthlyCalls =
    featureBreakdown && featureBreakdown.calls > 0
      ? Math.round(featureBreakdown.calls * monthScale)
      : 50000;
  const inferredEligibleShare =
    featureBreakdown &&
    featureBreakdown.costMicroUsd.kind === "known" &&
    featureBreakdown.costMicroUsd.value > 0 &&
    topBench?.currentSpendMicroUsd.kind === "known" &&
    topBench.currentSpendMicroUsd.value > 0
      ? Math.max(
          0.05,
          Math.min(1, Math.round((topBench.currentSpendMicroUsd.value / featureBreakdown.costMicroUsd.value) * 100) / 100),
        )
      : 1;

  const yamlText = `# TrimTo Replay A/B Benchmark Configuration
# Verify that prompt / model / reasoning / context optimizations save money with zero quality regressions.
# Run with \`trimto bench . --traces <file>\` to anchor monthly savings to real production spend, cache hit rate & eligible share.
schemaVersion: trimto.bench-config.v1
feature: ${feature}
${topCallsite?.functionId ? `functionId: ${topCallsite.functionId}\n` : ""}targetRootKey: ${targetRootKey}
title: "${feature} (${baseModel} -> ${candModel})"
monthlyCalls: ${inferredMonthlyCalls}
eligibleShare: ${inferredEligibleShare}
volumeUnit: calls
budgetUsd: 2.00
timeoutSec: 60
casesFile: .trimto/cases.jsonl

# Option A: "command" adapter runs your own local TS/Python entrypoint (receives case JSON on stdin; can return overheadCostUsd)
# Option B: "replay" adapter calls provider API directly with model/prompt overrides
baseline:
  name: baseline
  description: "Current production routing (${baseModel})"
  adapter: replay
  model: ${baseModel}
  systemPrompt: "You are a helpful, concise assistant returning valid JSON."

candidates:
  - name: mid-tier
    description: "Route to ${candModel} with identical prompt & schema contract"
    adapter: replay
    model: ${candModel}
    # overheadCostPerCallUsd: 0.0005  # Uncomment if variant adds summarizer / router / fallback lookup calls
    systemPrompt: "You are a helpful, concise assistant returning valid JSON."
`;

  const starterCases = [
    JSON.stringify({
      id: "case-critical-1",
      critical: true,
      input: { message: "Classify this support ticket into {category, priority}: Payment webhook timed out in production." },
      assertions: [
        { kind: "json_valid" },
        { kind: "json_schema", schema: { type: "object", required: ["category", "priority"] } },
      ],
    }),
    JSON.stringify({
      id: "case-standard-2",
      critical: false,
      input: { message: "Classify this support ticket into {category, priority}: How do I export a CSV report?" },
      assertions: [
        { kind: "json_valid" },
        { kind: "json_schema", schema: { type: "object", required: ["category", "priority"] } },
      ],
    }),
  ].join("\n");

  mkdirSync(dirname(configPath), { recursive: true });
  if (!existsSync(configPath)) writeFileSync(configPath, yamlText, "utf8");
  mkdirSync(dirname(casesPath), { recursive: true });
  if (!existsSync(casesPath)) writeFileSync(casesPath, `${starterCases}\n`, "utf8");

  return { configPath, casesPath };
}

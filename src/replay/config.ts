import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import YAML from "yaml";
import type { AuditReport, ReplayBuiltinRuleKind, ReplayConfig, ReplayPolicyConfig } from "../core/types.js";

const VALID_RULES = new Set<ReplayBuiltinRuleKind>([
  "baseline",
  "cache_ttl",
  "cold_compaction",
  "window_cut",
  "long_context_cap",
  "step_cap",
  "model_swap",
]);

function validatePolicy(raw: unknown, label: string): ReplayPolicyConfig {
  if (!raw || typeof raw !== "object") throw new Error(`Invalid replay policy: ${label}`);
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : label;
  const adapter = o.adapter === "command" ? "command" : o.adapter === "builtin" ? "builtin" : "builtin";
  if (adapter === "command" && (typeof o.command !== "string" || !o.command.trim())) {
    throw new Error(`${label}.command is required when adapter is "command"`);
  }
  const rule =
    typeof o.rule === "string" && VALID_RULES.has(o.rule as ReplayBuiltinRuleKind)
      ? (o.rule as ReplayBuiltinRuleKind)
      : adapter === "builtin"
        ? "baseline"
        : undefined;

  return {
    name,
    description: typeof o.description === "string" && o.description.trim() ? o.description.trim() : undefined,
    adapter,
    rule,
    command: typeof o.command === "string" ? o.command : undefined,
    env: o.env && typeof o.env === "object" ? (o.env as Record<string, string>) : undefined,
    cwd: typeof o.cwd === "string" ? o.cwd : undefined,
    cacheTtl: o.cacheTtl === "1h" ? "1h" : o.cacheTtl === "5m" ? "5m" : undefined,
    triggerTokens: typeof o.triggerTokens === "number" && o.triggerTokens > 0 ? o.triggerTokens : undefined,
    targetPrefixTokens:
      typeof o.targetPrefixTokens === "number" && o.targetPrefixTokens >= 0 ? o.targetPrefixTokens : undefined,
    summaryTokens: typeof o.summaryTokens === "number" && o.summaryTokens >= 0 ? o.summaryTokens : undefined,
    preserveWarmCache: typeof o.preserveWarmCache === "boolean" ? o.preserveWarmCache : undefined,
    maxSteps: typeof o.maxSteps === "number" && o.maxSteps > 0 ? o.maxSteps : undefined,
    model: typeof o.model === "string" && o.model.trim() ? o.model.trim() : undefined,
    overheadCostPerTriggerUsd:
      typeof o.overheadCostPerTriggerUsd === "number" && o.overheadCostPerTriggerUsd >= 0
        ? o.overheadCostPerTriggerUsd
        : undefined,
  };
}

export function loadReplayConfig(configPath: string): ReplayConfig {
  const abs = resolve(configPath);
  const raw = readFileSync(abs, "utf8");
  const parsed = (abs.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw)) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object") throw new Error(`Empty or invalid replay config: ${abs}`);
  if (!Array.isArray(parsed.candidates) || parsed.candidates.length === 0) {
    throw new Error("Replay config requires at least one candidate policy in `candidates`");
  }

  return {
    schemaVersion: "trimto.replay-config.v1",
    feature: typeof parsed.feature === "string" && parsed.feature.trim() ? parsed.feature.trim() : undefined,
    functionId:
      typeof parsed.functionId === "string" && parsed.functionId.trim() ? parsed.functionId.trim() : undefined,
    targetRootKey:
      typeof parsed.targetRootKey === "string" && parsed.targetRootKey.trim()
        ? parsed.targetRootKey.trim()
        : undefined,
    title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : undefined,
    defaultCacheTtl: parsed.defaultCacheTtl === "1h" ? "1h" : "5m",
    maxFitErrorPct:
      typeof parsed.maxFitErrorPct === "number" && parsed.maxFitErrorPct > 0 ? parsed.maxFitErrorPct : 15,
    minSavingsPct: typeof parsed.minSavingsPct === "number" ? parsed.minSavingsPct : 1.0,
    minDailySavingsUsd: typeof parsed.minDailySavingsUsd === "number" ? parsed.minDailySavingsUsd : 0.5,
    baseline: parsed.baseline ? validatePolicy(parsed.baseline, "baseline") : undefined,
    candidates: parsed.candidates.map((c, i) => validatePolicy(c, `candidates[${i}]`)),
  };
}

export function scaffoldReplayConfig(
  projectPath: string,
  audit: AuditReport,
  outPath?: string,
): { configPath: string } {
  const root = resolve(projectPath);
  const configPath = resolve(outPath ?? resolve(root, "trimto-replay.yaml"));

  const topStateful = audit.findings.find((f) =>
    [
      "cache_write_cost_dominance",
      "cache_ttl_1h_overpay",
      "long_context_pricing_cliff",
      "unbounded_agent_loop",
      "sliding_window_prefix_bust",
      "flagship_model_overprovisioning",
    ].includes(f.rootKey),
  );
  const feature = topStateful?.featureKey ?? Object.keys(audit.byFeature)[0] ?? "chat.main";
  const targetRootKey = topStateful?.rootKey ?? "cache_write_cost_dominance";

  const yamlText = `# TrimTo Multi-Day Chronological Cost Replay Configuration ($0 LLM cost)
# Replays 3-7 days of timestamped session traces through a stateful Prefix-Cache + TTL simulator.
# Run: trimto replay . --traces traces.csv --config trimto-replay.yaml
schemaVersion: trimto.replay-config.v1
feature: ${feature}
targetRootKey: ${targetRootKey}
title: "${feature} multi-day cache & compaction policy replay"
defaultCacheTtl: 5m
maxFitErrorPct: 15

# Baseline defaults to replaying observed trace behavior (verified against real cost_usd).
# Switch baseline/candidate to adapter: command to wire your actual production policy function.
candidates:
  - name: cold-window-cut
    description: "Cut cold window overflows directly without summary overhead (preserves warm cache)"
    adapter: builtin
    rule: window_cut
    triggerTokens: 40000
    targetPrefixTokens: 20000
    preserveWarmCache: true

  - name: cold-rolling-summary
    description: "Compact cold threads >= 16k tokens with rolling summary (checkpointed to preserve warm prefix)"
    adapter: builtin
    rule: cold_compaction
    triggerTokens: 16000
    targetPrefixTokens: 6000
    summaryTokens: 1400
    overheadCostPerTriggerUsd: 0.0025
    preserveWarmCache: true

  - name: ttl-1h-test
    description: "Test switching prompt cache TTL from 5m to 1h on actual inter-arrival gaps"
    adapter: builtin
    rule: cache_ttl
    cacheTtl: 1h
`;

  mkdirSync(dirname(configPath), { recursive: true });
  if (!existsSync(configPath)) writeFileSync(configPath, yamlText, "utf8");
  return { configPath };
}

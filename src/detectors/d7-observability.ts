import { type Finding, unavailable } from "../core/types.js";
import type { DetectorContext } from "./correlate.js";

export function detectObservabilityBlindSpots(ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];
  const callsites = ctx.scan.callsites;
  if (callsites.length === 0) return findings;

  const instrumented = callsites.filter((c) => c.hasTelemetry);
  const uninstrumented = callsites.filter((c) => !c.hasTelemetry);

  // D7.1 Uninstrumented callsites (high-signal governance blind spot when repo already tracks telemetry elsewhere, or 0% instrumented)
  if (uninstrumented.length > 0) {
    const partialGap = instrumented.length > 0;
    findings.push({
      id: "d7-uninstrumented-callsites",
      rootKey: "uninstrumented_callsites",
      category: "D7_OBSERVABILITY",
      severity: partialGap ? "medium" : "low",
      featureKey: "observability",
      title: partialGap
        ? `${uninstrumented.length}/${callsites.length} LLM callsite(s) omit telemetry / \`functionId\` attribution (dark spend)`
        : `None of the ${callsites.length} discovered LLM callsite(s) wire structured telemetry / \`functionId\``,
      currentSpendMicroUsd: unavailable("uninstrumented_dark_spend"),
      estimatedSavings: {
        microUsdRange: unavailable("governance_visibility_fix"),
        tokensRange: unavailable("governance_visibility_fix"),
        confidence: "high",
        requiresBenchVerification: false,
        formula: "static_telemetry_coverage_audit",
      },
      codeRefs: uninstrumented.slice(0, 6).map((c) => ({
        file: c.file,
        line: c.line,
        symbol: c.enclosingFunction,
      })),
      traceEvidenceRefs: uninstrumented
        .slice(0, 5)
        .map((c) => `${c.file}:${c.line} (${c.operation}, model=${c.modelId ?? "dynamic"}, telemetry=missing)`),
      totalMatches: uninstrumented.length,
      remediation: {
        summary: partialGap
          ? "Wire the repo's existing usage telemetry / `functionId` into the uninstrumented callsites so every dollar maps to a feature."
          : "Enable lightweight quantitative LLM telemetry (`functionId`, `modelId`, token buckets, `costUsd`) across callsites.",
        steps: [
          "Pass `telemetry: { functionId: '<feature.op>' }` (or OpenTelemetry / usage sink) to every LLM callsite",
          "Record `inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, and `reasoningTokens` without logging raw PII prompts",
        ],
      },
    });
  }

  // D7.2 Telemetry metadata stripping footgun (`recordInputs: false` / `recordOutputs: false`)
  const stripping = callsites.filter((c) => c.telemetryStripsMetadata);
  if (stripping.length > 0) {
    findings.push({
      id: "d7-telemetry-strips-cost",
      rootKey: "telemetry_strips_cost_metadata",
      category: "D7_OBSERVABILITY",
      severity: "medium",
      featureKey: "observability",
      title: `${stripping.length} callsite(s) set \`recordInputs/recordOutputs: false\`, which can strip gateway cost metadata`,
      currentSpendMicroUsd: unavailable("telemetry_config_defect"),
      estimatedSavings: {
        microUsdRange: unavailable("governance_visibility_fix"),
        tokensRange: unavailable("governance_visibility_fix"),
        confidence: "high",
        requiresBenchVerification: false,
        formula: "static_telemetry_config_check",
      },
      codeRefs: stripping.slice(0, 5).map((c) => ({ file: c.file, line: c.line, symbol: c.enclosingFunction })),
      traceEvidenceRefs: stripping.slice(0, 5).map((c) => `${c.file}:${c.line} (${c.operation})`),
      remediation: {
        summary: "Use a quantitative telemetry sink that drops prompt text inside the recorder instead of disabling SDK input/output metadata propagation.",
        steps: [
          "Keep SDK metadata propagation intact so gateway `cost` and Anthropic `cache_creation` breakdowns arrive intact",
          "Persist only numeric token counts and identifiers in your usage sink",
        ],
      },
    });
  }

  return findings;
}

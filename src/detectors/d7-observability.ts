import { type Finding, known, unavailable } from "../core/types.js";
import type { DetectorContext } from "./correlate.js";

/**
 * Produces Ledger Health & Observability findings (`isLedgerHealth: true`, `economicEvidence: "L"`).
 * These are surfaced in the dedicated upfront "Ledger Health" section rather than mixed into optimization savings!
 */
export function detectObservabilityBlindSpots(ctx: DetectorContext): Finding[] {
  const issues: Finding[] = [];
  const callsites = ctx.scan.callsites;
  const lh = ctx.ledger.ledgerHealth;

  // L0-02: Duplicate Telemetry Events Deduplicated
  if (lh.duplicateTelemetryEvents > 0) {
    issues.push({
      id: "l0-02-duplicate-telemetry",
      ruleId: "L0-02",
      rootKey: "duplicate_telemetry_events",
      uxLevel: "L0",
      economicEvidence: "L",
      isLedgerHealth: true,
      category: "D7_OBSERVABILITY",
      severity: lh.duplicateTelemetrySpendMicroUsd >= 5_000_000 ? "high" : "medium",
      featureKey: "ledger-health",
      title: `Deduplicated ${lh.duplicateTelemetryEvents} duplicate telemetry row(s) sharing identical \`providerRequestId\` (prevented ledger inflation)`,
      currentSpendMicroUsd:
        lh.duplicateTelemetrySpendMicroUsd > 0
          ? known(lh.duplicateTelemetrySpendMicroUsd)
          : unavailable("unpriced"),
      estimatedSavings: {
        microUsdRange: unavailable("ledger_correction_not_prod_savings"),
        tokensRange: unavailable("ledger_correction_not_prod_savings"),
        confidence: "high",
        requiresBenchVerification: false,
        formula: "ledger_dedup_delta(providerRequestId + iterationIndex)",
      },
      codeRefs: [],
      traceEvidenceRefs: [
        `${lh.duplicateTelemetryEvents} duplicate row(s) removed before aggregation`,
      ],
      totalMatches: lh.duplicateTelemetryEvents,
      remediation: {
        summary: "Fix telemetry exporter so parent/child spans or SDK totalUsage + per-step usage are not ingested twice.",
        steps: [
          "Deduplicate on `(provider_request_id, iteration_index)` in your ingestion pipeline",
          "Note: this is a ledger accuracy fix, not a production LLM bill reduction",
        ],
      },
    });
  }

  // L0-03: Unknown / Unpriced Models in Catalog
  const unknownModels = Array.from(
    new Set([...lh.unpricedModels, ...lh.pricingUnknownWithReportedCostModels]),
  ).sort();
  if (unknownModels.length > 0) {
    issues.push({
      id: "l0-03-unknown-model-pricing",
      ruleId: "L0-03",
      rootKey: "unknown_model_pricing",
      uxLevel: "L0",
      economicEvidence: "L",
      isLedgerHealth: true,
      category: "D7_OBSERVABILITY",
      severity: lh.unpricedModels.length > 0 ? "medium" : "low",
      featureKey: "ledger-health",
      title: `${unknownModels.length} model(s) not matched in price catalog (${unknownModels.slice(0, 3).join(", ")}${unknownModels.length > 3 ? "…" : ""}) — no synthetic surcharges fabricated`,
      currentSpendMicroUsd: unavailable("pricing_catalog_override_needed"),
      estimatedSavings: {
        microUsdRange: unavailable("ledger_correction_not_prod_savings"),
        tokensRange: unavailable("ledger_correction_not_prod_savings"),
        confidence: "high",
        requiresBenchVerification: false,
        formula: "catalog_match_coverage_audit",
      },
      codeRefs: [],
      traceEvidenceRefs: unknownModels.slice(0, 5).map((m) => `model=${m} (not in prices.json)`),
      totalMatches: unknownModels.length,
      remediation: {
        summary: "Add custom gateway aliases or private model rates to `~/.config/trimto/prices.json` for exact bucket-level attribution.",
        steps: [
          "Create `~/.config/trimto/prices.json` with your exact contract/gateway rates for custom model IDs",
          "TrimTo preserves authoritative `cost_usd` totals without fabricating synthetic bucket weights or long-context surcharges",
        ],
      },
    });
  }

  // L0-01: Non-Cash Subscription Calls Excluded
  if (lh.nonCashSubscriptionCalls > 0) {
    issues.push({
      id: "l0-01-non-cash-subscription",
      ruleId: "L0-01",
      rootKey: "non_cash_subscription_usage",
      uxLevel: "L0",
      economicEvidence: "L",
      isLedgerHealth: true,
      category: "D7_OBSERVABILITY",
      severity: "low",
      featureKey: "ledger-health",
      title: `${lh.nonCashSubscriptionCalls.toLocaleString("en-US")} fixed-quota subscription call(s) excluded from marginal cash savings`,
      currentSpendMicroUsd: known(0),
      estimatedSavings: {
        microUsdRange: unavailable("subscription_marginal_cash_zero"),
        tokensRange: unavailable("subscription_marginal_cash_zero"),
        confidence: "high",
        requiresBenchVerification: false,
        formula: "billingMode === 'subscription' -> marginal cash savings = $0",
      },
      codeRefs: [],
      traceEvidenceRefs: [`${lh.nonCashSubscriptionCalls} subscription-billed call(s)`],
      totalMatches: lh.nonCashSubscriptionCalls,
      remediation: {
        summary: "Subscription-included quota calls carry $0 marginal cash savings; track them separately from metered API spend.",
        steps: [
          "Only pay-as-you-go (`payg`) and billed overage calls enter cash savings pools",
        ],
      },
    });
  }

  if (callsites.length === 0) return issues;

  const instrumented = callsites.filter((c) => c.hasTelemetry);
  const uninstrumented = callsites.filter((c) => !c.hasTelemetry);

  // D7.1: Uninstrumented Callsites (Ledger Health Governance)
  if (uninstrumented.length > 0) {
    const partialGap = instrumented.length > 0;
    issues.push({
      id: "d7-uninstrumented-callsites",
      ruleId: "D7.1",
      rootKey: "uninstrumented_callsites",
      uxLevel: "L0",
      economicEvidence: "L",
      isLedgerHealth: true,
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

  // D7.2: Privacy-safe `recordInputs/recordOutputs: false` False-Positive Guard!
  // Vercel AI SDK separates prompt recording from numeric usage/providerMetadata.
  // NEVER flag `recordInputs: false` when runtime traces for that callsite report complete numeric usage!
  const stripping = callsites.filter((c) => c.telemetryStripsMetadata);
  if (stripping.length > 0) {
    const confirmedIncomplete = stripping.filter((cs) => {
      const grp = ctx.groups.find((g) => g.callsite?.id === cs.id);
      if (!grp || grp.pricedEvents.length === 0) {
        // Static-only: only warn if global traces don't exist at all
        return ctx.ledger.pricedEvents.length === 0;
      }
      // If runtime traces exist for this callsite and numeric usage is complete, it's privacy-safe, NOT broken!
      const allComplete = grp.pricedEvents.every(
        (pe) =>
          pe.event.usageCompleteness === "complete" &&
          pe.event.cacheReadAvailable !== false,
      );
      return !allComplete;
    });

    if (confirmedIncomplete.length > 0) {
      issues.push({
        id: "d7-telemetry-strips-cost",
        ruleId: "D7.2",
        rootKey: "telemetry_strips_cost_metadata",
        uxLevel: "L0",
        economicEvidence: "L",
        isLedgerHealth: true,
        category: "D7_OBSERVABILITY",
        severity: "low",
        featureKey: "observability",
        title: `${confirmedIncomplete.length} callsite(s) set \`recordInputs/recordOutputs: false\` without verified complete numeric usage telemetry`,
        currentSpendMicroUsd: unavailable("telemetry_config_check"),
        estimatedSavings: {
          microUsdRange: unavailable("governance_visibility_fix"),
          tokensRange: unavailable("governance_visibility_fix"),
          confidence: "medium",
          requiresBenchVerification: false,
          formula: "verified_missing_numeric_usage_check",
        },
        codeRefs: confirmedIncomplete.slice(0, 5).map((c) => ({ file: c.file, line: c.line, symbol: c.enclosingFunction })),
        traceEvidenceRefs: confirmedIncomplete.slice(0, 5).map((c) => `${c.file}:${c.line} (${c.operation})`),
        falsePositiveGuards: [
          "Suppressed automatically whenever runtime traces confirm complete numeric token & cache usage (Vercel AI SDK privacy-safe mode)",
        ],
        remediation: {
          summary: "Confirm your usage recorder still captures numeric `inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, and `costUsd` while keeping prompt text unlogged.",
          steps: [
            "Verify numeric usage and gateway `providerMetadata` populate in your trace sink",
            "Keep `recordInputs: false` for privacy once numeric usage fields are verified complete",
          ],
        },
      });
    }
  }

  return issues;
}

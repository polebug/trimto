import type { EconomicEvidenceKind, Finding, FindingCategory, UxSafetyLevel } from "../../core/types.js";
import type { DetectorContext } from "../../detectors/correlate.js";
import { detectCacheIssues } from "../../detectors/d1-cache.js";
import { detectLoopAndContextWaste } from "../../detectors/d2-loops-context.js";
import { detectToolAndPromptBloat } from "../../detectors/d3-tools-prompts.js";
import { detectModelAndReasoningWaste } from "../../detectors/d4-model-reasoning.js";
import { detectRetryAndBatchingWaste } from "../../detectors/d5-retries-batching.js";
import { detectCliffsAndTiers } from "../../detectors/d6-cliffs-tiers.js";
import { detectObservabilityBlindSpots } from "../../detectors/d7-observability.js";
import { getRootCauseCopy, getVerificationMeta } from "../../report/explain.js";
import { type TrimToRule, defineRule } from "../types.js";

type DomainRunner = (ctx: DetectorContext) => Finding[];

// Per-audit WeakMap memoization so wrapping domain detectors as individual TrimToRules
// executes each domain scan at most ONCE per DetectorContext (zero performance overhead).
const domainMemo = new WeakMap<DetectorContext, Map<DomainRunner, Finding[]>>();

function runDomainMemoized(ctx: DetectorContext, runner: DomainRunner): Finding[] {
  let byRunner = domainMemo.get(ctx);
  if (!byRunner) {
    byRunner = new Map();
    domainMemo.set(ctx, byRunner);
  }
  let res = byRunner.get(runner);
  if (!res) {
    res = runner(ctx);
    byRunner.set(runner, res);
  }
  return res;
}

interface CoreRuleSpec {
  readonly ruleId: string;
  readonly matchRuleIds?: readonly string[];
  readonly rootKey: string;
  readonly uxLevel: UxSafetyLevel;
  readonly defaultEvidence: EconomicEvidenceKind;
  readonly isLedgerHealth?: boolean;
  readonly category: FindingCategory;
  readonly providers: readonly string[];
  readonly runner: DomainRunner;
  readonly falsePositiveGuards: readonly string[];
  readonly qualityRisks?: readonly string[];
  readonly titleEn?: string;
  readonly titleZh?: string;
}

function makeCoreRule(spec: CoreRuleSpec): TrimToRule {
  const enCopy = getRootCauseCopy(spec.rootKey, "en", spec.rootKey);
  const zhCopy = getRootCauseCopy(spec.rootKey, "zh", spec.rootKey);
  const reqBench = spec.uxLevel !== "L0" || spec.rootKey === "oversized_tool_output";
  const enVerify = getVerificationMeta(spec.rootKey, "en", spec.uxLevel, reqBench).note;
  const zhVerify = getVerificationMeta(spec.rootKey, "zh", spec.uxLevel, reqBench).note;
  const matchSet = new Set(spec.matchRuleIds ?? [spec.ruleId]);

  return defineRule({
    ruleId: spec.ruleId,
    rootKey: spec.rootKey,
    uxLevel: spec.uxLevel,
    defaultEvidence: spec.defaultEvidence,
    ...(spec.isLedgerHealth ? { isLedgerHealth: true } : {}),
    category: spec.category,
    providers: spec.providers,
    copy: {
      en: {
        title: spec.titleEn ?? enCopy.title,
        mechanism: enCopy.mechanism,
        actionSummary: enCopy.actionSummary,
        steps: enCopy.steps,
        verifyNote: enVerify,
      },
      zh: {
        title: spec.titleZh ?? zhCopy.title,
        mechanism: zhCopy.mechanism,
        actionSummary: zhCopy.actionSummary,
        steps: zhCopy.steps,
        verifyNote: zhVerify,
      },
    },
    falsePositiveGuards: spec.falsePositiveGuards,
    qualityRisks: spec.qualityRisks ?? [],
    evaluate(ctx) {
      return runDomainMemoized(ctx, spec.runner).filter(
        (f) => f.rootKey === spec.rootKey && (!f.ruleId || matchSet.has(f.ruleId)),
      );
    },
  });
}

export const CORE_BUILTIN_RULES: readonly TrimToRule[] = [
  // ── Ledger Health (L) ──
  makeCoreRule({
    ruleId: "L0-01",
    rootKey: "non_cash_subscription_usage",
    uxLevel: "L0",
    defaultEvidence: "L",
    isLedgerHealth: true,
    category: "D7_OBSERVABILITY",
    providers: ["all"],
    runner: detectObservabilityBlindSpots,
    falsePositiveGuards: ["Only excludes calls explicitly marked billingMode='subscription'"],
  }),
  makeCoreRule({
    ruleId: "L0-02",
    rootKey: "duplicate_telemetry_events",
    uxLevel: "L0",
    defaultEvidence: "L",
    isLedgerHealth: true,
    category: "D7_OBSERVABILITY",
    providers: ["all"],
    runner: detectObservabilityBlindSpots,
    falsePositiveGuards: ["Deduplicates strictly on identical (providerRequestId, iterationIndex)"],
  }),
  makeCoreRule({
    ruleId: "L0-03",
    rootKey: "unknown_model_pricing",
    uxLevel: "L0",
    defaultEvidence: "L",
    isLedgerHealth: true,
    category: "D7_OBSERVABILITY",
    providers: ["all"],
    runner: detectObservabilityBlindSpots,
    falsePositiveGuards: ["Preserves authoritative reportedCostUsd without fabricating synthetic surcharges"],
  }),
  makeCoreRule({
    ruleId: "D7.1",
    rootKey: "uninstrumented_callsites",
    uxLevel: "L0",
    defaultEvidence: "L",
    isLedgerHealth: true,
    category: "D7_OBSERVABILITY",
    providers: ["all"],
    runner: detectObservabilityBlindSpots,
    falsePositiveGuards: ["Recognizes explicit telemetry, helper spreads, and usage providerOptions"],
  }),
  makeCoreRule({
    ruleId: "D7.2",
    rootKey: "telemetry_strips_cost_metadata",
    uxLevel: "L0",
    defaultEvidence: "L",
    isLedgerHealth: true,
    category: "D7_OBSERVABILITY",
    providers: ["all"],
    runner: detectObservabilityBlindSpots,
    falsePositiveGuards: ["Suppressed whenever runtime traces report complete numeric usage (privacy-safe mode)"],
  }),

  // ── L0: Zero UX Impact / Quality-Improving ──
  makeCoreRule({
    ruleId: "L0-05",
    rootKey: "exact_duplicate_request",
    uxLevel: "L0",
    defaultEvidence: "E",
    category: "D5_RETRIES_BATCHING",
    providers: ["all"],
    runner: detectRetryAndBatchingWaste,
    falsePositiveGuards: ["Requires identical requestFingerprint and modelId within 60s; counts duplicates 2..N only"],
  }),
  makeCoreRule({
    ruleId: "L0-07",
    rootKey: "cancelled_stream_billing",
    uxLevel: "L0",
    defaultEvidence: "A",
    category: "D5_RETRIES_BATCHING",
    providers: ["all"],
    runner: detectRetryAndBatchingWaste,
    falsePositiveGuards: ["Requires explicit clientDisconnected signal; excludes background persistence jobs"],
  }),
  makeCoreRule({
    ruleId: "L0-08",
    rootKey: "missing_anthropic_cache_control",
    uxLevel: "L0",
    defaultEvidence: "S",
    category: "D1_CACHE",
    providers: ["anthropic"],
    runner: detectCacheIssues,
    falsePositiveGuards: ["Suppressed whenever runtime traces show cacheReadTokens > 0", "Deducts 1.25x cold-write overhead in timeline sim"],
  }),
  makeCoreRule({
    ruleId: "L0-14",
    rootKey: "mid_run_cache_zeroing",
    uxLevel: "L0",
    defaultEvidence: "S",
    category: "D1_CACHE",
    providers: ["anthropic", "openai"],
    runner: detectCacheIssues,
    falsePositiveGuards: ["Requires identical modelId and cacheScopeKey within <290s of prior warm step"],
  }),
  makeCoreRule({
    ruleId: "L0-15",
    rootKey: "warm_5m_cache_miss",
    uxLevel: "L0",
    defaultEvidence: "S",
    category: "D1_CACHE",
    providers: ["anthropic", "openai"],
    runner: detectCacheIssues,
    falsePositiveGuards: ["Requires identical sessionId, modelId, and cacheScopeKey with cross-run gap <290s"],
  }),
  makeCoreRule({
    ruleId: "L0-16",
    rootKey: "cache_ttl_1h_overpay",
    uxLevel: "L0",
    defaultEvidence: "S",
    category: "D1_CACHE",
    providers: ["anthropic"],
    runner: detectCacheIssues,
    falsePositiveGuards: ["Bidirectional chronological simulation across isolated (session, model, scope); never recommends cost-increasing switches"],
  }),
  makeCoreRule({
    ruleId: "L0-17",
    rootKey: "cache_write_never_reused",
    uxLevel: "L0",
    defaultEvidence: "S",
    category: "D1_CACHE",
    providers: ["anthropic"],
    runner: detectCacheIssues,
    falsePositiveGuards: ["Simulates 5m, 1h, and off timelines across isolated scopes before recommending cache removal"],
  }),
  makeCoreRule({
    ruleId: "L0-19",
    rootKey: "openai_cache_key_misconfig",
    uxLevel: "L0",
    defaultEvidence: "A",
    category: "D1_CACHE",
    providers: ["openai"],
    runner: detectCacheIssues,
    falsePositiveGuards: ["Triggers only when prompt_cache_key evaluates per-request UUID/timestamp/random expressions"],
  }),
  makeCoreRule({
    ruleId: "L0-24",
    rootKey: "pretty_json_prompt_bloat",
    uxLevel: "L0",
    defaultEvidence: "A",
    category: "D2_LOOPS_CONTEXT",
    providers: ["all"],
    runner: detectLoopAndContextWaste,
    falsePositiveGuards: ["Targets only JSON.stringify with explicit positive indentation passed directly to LLM context"],
  }),
  makeCoreRule({
    ruleId: "L0-29",
    rootKey: "oversized_tool_output",
    uxLevel: "L0",
    defaultEvidence: "A",
    category: "D2_LOOPS_CONTEXT",
    providers: ["all"],
    runner: detectLoopAndContextWaste,
    falsePositiveGuards: ["Cross-checks tool outputBytes against observed model input token delta", "Exempts tools defining toModelOutput"],
  }),
  makeCoreRule({
    ruleId: "L0-32",
    matchRuleIds: ["L0-32"],
    rootKey: "retry_amplification",
    uxLevel: "L0",
    defaultEvidence: "E",
    category: "D5_RETRIES_BATCHING",
    providers: ["all"],
    runner: detectRetryAndBatchingWaste,
    falsePositiveGuards: ["Strictly excludes length_limit truncations (owned by L1-23)", "Preserves first failure attempt"],
  }),
  makeCoreRule({
    ruleId: "L0-36",
    matchRuleIds: ["L0-36"],
    rootKey: "retry_amplification",
    uxLevel: "L0",
    defaultEvidence: "A",
    category: "D5_RETRIES_BATCHING",
    providers: ["all"],
    runner: detectRetryAndBatchingWaste,
    titleEn: "Stacked Retry Layers Multiplying Failed Calls",
    titleZh: "多层重试叠加放大无效费用",
    falsePositiveGuards: ["Requires outer retry loop stacked on SDK maxRetries >= 2 or repeated error storms", "Excludes length_limit truncations"],
  }),
  makeCoreRule({
    ruleId: "L0-33",
    rootKey: "inner_tool_error_storm",
    uxLevel: "L0",
    defaultEvidence: "E",
    category: "D2_LOOPS_CONTEXT",
    providers: ["all"],
    runner: detectLoopAndContextWaste,
    falsePositiveGuards: ["Always preserves first tool error for model self-correction; counts repeated identical error steps"],
  }),
  makeCoreRule({
    ruleId: "L0-34",
    rootKey: "no_progress_tool_loop",
    uxLevel: "L0",
    defaultEvidence: "A",
    category: "D2_LOOPS_CONTEXT",
    providers: ["all"],
    runner: detectLoopAndContextWaste,
    falsePositiveGuards: ["Requires identical (traceId, toolName, argsHash, resultHash) repeated >=3 times"],
  }),
  makeCoreRule({
    ruleId: "L0-38",
    rootKey: "provider_batch_eligible",
    uxLevel: "L0",
    defaultEvidence: "E",
    category: "D5_RETRIES_BATCHING",
    providers: ["openai", "anthropic", "google"],
    runner: detectRetryAndBatchingWaste,
    falsePositiveGuards: ["Triggers only on offline/cron/worker callsites; excludes non-discounted server tool fees"],
  }),
  makeCoreRule({
    ruleId: "L0-40",
    rootKey: "priority_tier_surcharge",
    uxLevel: "L0",
    defaultEvidence: "E",
    category: "D6_CLIFFS_TIERS",
    providers: ["openai", "anthropic"],
    runner: detectCliffsAndTiers,
    falsePositiveGuards: ["Claims exact counterfactual E only on offline workers; interactive calls emit A pending SLA check"],
  }),
  makeCoreRule({
    ruleId: "L0-41",
    rootKey: "responses_background_discount",
    uxLevel: "L0",
    defaultEvidence: "E",
    category: "D6_CLIFFS_TIERS",
    providers: ["openai"],
    runner: detectCliffsAndTiers,
    falsePositiveGuards: ["Applies only to offline OpenAI Responses calls with background: true lacking 2h/8h completion_window"],
  }),

  // ── L1: Low-Risk Architectural Tradeoff (Requires Replay/Bench) ──
  makeCoreRule({
    ruleId: "L1-01",
    rootKey: "volatile_prefix_cache_killer",
    uxLevel: "L1",
    defaultEvidence: "A",
    category: "D1_CACHE",
    providers: ["all"],
    runner: detectCacheIssues,
    falsePositiveGuards: ["Suppressed when runtime cacheHitRate >= 70%", "Never applies synthetic percentage savings multipliers"],
  }),
  makeCoreRule({
    ruleId: "L1-03",
    rootKey: "dynamic_tool_masking",
    uxLevel: "L1",
    defaultEvidence: "A",
    category: "D3_TOOLS_PROMPTS",
    providers: ["openai", "anthropic"],
    runner: detectToolAndPromptBloat,
    falsePositiveGuards: ["Requires prepareStep mutating tools without activeTools/allowed_tools"],
  }),
  makeCoreRule({
    ruleId: "L1-04",
    rootKey: "eager_tool_schema_bloat",
    uxLevel: "L1",
    defaultEvidence: "A",
    category: "D3_TOOLS_PROMPTS",
    providers: ["all"],
    runner: detectToolAndPromptBloat,
    falsePositiveGuards: ["Suppressed when runtime traces confirm all bound tools are actively called (0 unused)", "Exempts defer_loading, toolSearch(), and Code Mode"],
  }),
  makeCoreRule({
    ruleId: "L1-09",
    rootKey: "oversized_static_prompt",
    uxLevel: "L1",
    defaultEvidence: "A",
    category: "D3_TOOLS_PROMPTS",
    providers: ["all"],
    runner: detectToolAndPromptBloat,
    falsePositiveGuards: ["Reports addressable spend pool only; advises skipping well-cached prompts <1% of spend"],
  }),
  makeCoreRule({
    ruleId: "L1-14",
    rootKey: "unbatched_loop_llm_calls",
    uxLevel: "L1",
    defaultEvidence: "A",
    category: "D5_RETRIES_BATCHING",
    providers: ["all"],
    runner: detectRetryAndBatchingWaste,
    falsePositiveGuards: ["Exempts chunked/batched loops and embedMany; reports addressable pool only"],
  }),
  makeCoreRule({
    ruleId: "L1-23",
    rootKey: "output_length_truncation",
    uxLevel: "L1",
    defaultEvidence: "A",
    category: "D5_RETRIES_BATCHING",
    providers: ["all"],
    runner: detectRetryAndBatchingWaste,
    falsePositiveGuards: ["Isolated exclusively to status='length_limit' with zero overlap against retry_amplification"],
  }),
  makeCoreRule({
    ruleId: "L1-24",
    rootKey: "long_context_pricing_cliff",
    uxLevel: "L1",
    defaultEvidence: "A",
    category: "D6_CLIFFS_TIERS",
    providers: ["openai", "anthropic", "google"],
    runner: detectCliffsAndTiers,
    falsePositiveGuards: ["Triggers strictly on models with verified catalog pricing cliffs (never Claude 4.6 1M flat-rate or unknown models)"],
  }),

  // ── L2: UX / Quality-Sensitive (Strictly Ranked Last + Explicit Risks + Pool Only) ──
  makeCoreRule({
    ruleId: "L2-01",
    rootKey: "flagship_model_overprovisioning",
    uxLevel: "L2",
    defaultEvidence: "A",
    category: "D4_MODEL_REASONING",
    providers: ["all"],
    runner: detectModelAndReasoningWaste,
    falsePositiveGuards: ["Excludes $0 subscription calls", "Suppressed when latest deployment or 48h window already migrated (<5% flagship)"],
    qualityRisks: [
      "Downgrading from flagship can reduce reasoning depth, tool selection accuracy, edge-case robustness, and safety adherence",
      "Weaker models that require extra turns or user retries can increase real Cost per Successful Task (CPP)",
    ],
  }),
  makeCoreRule({
    ruleId: "L2-03",
    matchRuleIds: ["L2-03"],
    rootKey: "excessive_reasoning_budget",
    uxLevel: "L2",
    defaultEvidence: "A",
    category: "D4_MODEL_REASONING",
    providers: ["openai"],
    runner: detectModelAndReasoningWaste,
    titleEn: "OpenAI Reasoning Effort Spend Pool (L2 — Quality-Sensitive)",
    titleZh: "OpenAI 推理预算支出池（L2 · 质量敏感）",
    falsePositiveGuards: ["Excludes $0 subscription calls; requires >=3x reasoning-to-visible ratio or explicit high effort on OpenAI models"],
    qualityRisks: [
      "Lowering OpenAI reasoning.effort can cause shallow planning, missed edge cases, and higher tool failure rates",
      "Measure full-task Cost per Successful Task (CPP) via trimto bench before shipping",
    ],
  }),
  makeCoreRule({
    ruleId: "L2-04",
    matchRuleIds: ["L2-04"],
    rootKey: "excessive_reasoning_budget",
    uxLevel: "L2",
    defaultEvidence: "A",
    category: "D4_MODEL_REASONING",
    providers: ["anthropic"],
    runner: detectModelAndReasoningWaste,
    titleEn: "Anthropic Claude Thinking Budget Spend Pool (L2 — Quality-Sensitive)",
    titleZh: "Anthropic Claude 思考预算支出池（L2 · 质量敏感）",
    falsePositiveGuards: ["Excludes $0 subscription calls; targets Anthropic thinking.budget_tokens / output_config.effort with high reasoning spend"],
    qualityRisks: [
      "Reducing Claude thinking budget can degrade complex reasoning and multi-tool orchestration",
      "Changing thinking configuration can affect prefix cache continuity — always measure full-task CPP",
    ],
  }),
  makeCoreRule({
    ruleId: "L2-05",
    matchRuleIds: ["L2-05"],
    rootKey: "excessive_reasoning_budget",
    uxLevel: "L2",
    defaultEvidence: "A",
    category: "D4_MODEL_REASONING",
    providers: ["google"],
    runner: detectModelAndReasoningWaste,
    titleEn: "Google Gemini Thinking Budget Spend Pool (L2 — Quality-Sensitive)",
    titleZh: "Google Gemini 思考预算支出池（L2 · 质量敏感）",
    falsePositiveGuards: ["Excludes $0 subscription calls; targets Gemini thinkingBudget / thinkingLevel with high thoughtsTokenCount"],
    qualityRisks: [
      "Lowering Gemini thinkingBudget / thinkingLevel can reduce accuracy on reasoning-heavy tasks",
      "Improperly stripping thoughtSignature in multi-turn Gemini tool calls can cause API errors",
    ],
  }),
  makeCoreRule({
    ruleId: "L2-06",
    rootKey: "verbosity_reduction",
    uxLevel: "L2",
    defaultEvidence: "A",
    category: "D4_MODEL_REASONING",
    providers: ["openai"],
    runner: detectModelAndReasoningWaste,
    falsePositiveGuards: ["Kept separate from native Structured Outputs; triggers only on explicit high/verbose setting"],
    qualityRisks: ["Lowering verbosity removes explanations, citations, examples, or nuance users expect"],
  }),
  makeCoreRule({
    ruleId: "L2-09",
    rootKey: "sliding_window_prefix_bust",
    uxLevel: "L2",
    defaultEvidence: "A",
    category: "D1_CACHE",
    providers: ["all"],
    runner: detectCacheIssues,
    falsePositiveGuards: ["Checks only the actual messages/history expression passed into the LLM call"],
    qualityRisks: [
      "Dropping earlier turns can erase user constraints, preferences, or multi-turn task state",
      "Truncating inside a warm TTL window busts prefix cache and can INCREASE total spend",
    ],
  }),
  makeCoreRule({
    ruleId: "L2-10",
    rootKey: "cache_write_cost_dominance",
    uxLevel: "L2",
    defaultEvidence: "A",
    category: "D1_CACHE",
    providers: ["anthropic"],
    runner: detectCacheIssues,
    falsePositiveGuards: ["Reports cold cache-write spend pool only; never assumes warm rolling summaries save money"],
    qualityRisks: [
      "Lossy history compaction/truncation can drop earlier constraints or user preferences",
      "Rolling summaries applied on warm turns bust prefix cache and often increase total spend",
    ],
  }),
  makeCoreRule({
    ruleId: "L2-15",
    rootKey: "unbounded_agent_loop",
    uxLevel: "L2",
    defaultEvidence: "A",
    category: "D2_LOOPS_CONTEXT",
    providers: ["all"],
    runner: detectLoopAndContextWaste,
    falsePositiveGuards: ["Separates cleanly completed runs from error loops; emits Addressable Spend Pool only"],
    qualityRisks: [
      "Lowering maxSteps on cleanly completing tasks terminates complex legitimate requests early and triggers retries",
    ],
  }),
  makeCoreRule({
    ruleId: "L2-16",
    rootKey: "server_tool_fees",
    uxLevel: "L2",
    defaultEvidence: "A",
    category: "D6_CLIFFS_TIERS",
    providers: ["openai", "anthropic", "google"],
    runner: detectCliffsAndTiers,
    falsePositiveGuards: ["Reports addressable fee pool only; never assumes live search calls are unnecessary"],
    qualityRisks: [
      "Reducing or stale-caching live web search can degrade factual accuracy, freshness, and source citations",
    ],
  }),
];

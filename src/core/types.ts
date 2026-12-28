export type Value<T> =
  | { readonly kind: "known"; readonly value: T }
  | { readonly kind: "unavailable"; readonly reason: string };

export function known<T>(value: T): Value<T> {
  return { kind: "known", value };
}

export function unavailable<T>(reason: string): Value<T> {
  return { kind: "unavailable", reason };
}

export type CodeLanguage = "ts" | "js" | "py";

export type SdkKind =
  | "vercel-ai-sdk"
  | "openai"
  | "anthropic"
  | "google-genai"
  | "litellm"
  | "langchain"
  | "pydantic-ai"
  | "direct-http"
  | "cli-agent"
  | "unknown";

export type ModelTier = "flagship" | "mid" | "light" | "unknown";

export interface PromptVolatilityHit {
  readonly pattern: string;
  readonly positionRatio: number; // 0.0 = start of prompt, 1.0 = end
  readonly lineOffset: number;
  readonly snippet: string;
}

export interface PromptAnalysis {
  readonly sourceFile?: string;
  readonly sourceLine?: number;
  readonly estimatedBytes: number;
  readonly estimatedTokens: number;
  readonly isDynamic: boolean;
  readonly volatilePrefixHits: PromptVolatilityHit[];
  readonly hasExplicitCacheControl: boolean;
  readonly duplicateBlockTokens: number;
  readonly largeSections: Array<{
    readonly heading: string;
    readonly bytes: number;
    readonly estimatedTokens: number;
    readonly startLine: number;
    readonly endLine: number;
  }>;
}

export interface CodeCallsite {
  readonly id: string; // stable "<relPath>:<line>"
  readonly file: string; // repo-relative posix path
  readonly line: number;
  readonly language: CodeLanguage;
  readonly sdk: SdkKind;
  readonly operation: string; // e.g. "streamText", "generateText", "chat.completions.create"
  readonly enclosingFunction?: string;
  readonly modelId?: string;
  readonly modelRawExpr?: string;
  readonly surface?: string;
  readonly functionId?: string;
  readonly hasTelemetry: boolean;
  readonly telemetryStripsMetadata: boolean;
  readonly hasCacheControl: boolean;
  readonly cacheTtl?: "5m" | "1h";
  readonly reasoningEffort?: string; // "low" | "medium" | "high" | "xhigh" | numeric budget
  readonly thinkingBudgetTokens?: number;
  readonly maxTokens?: number;
  readonly hasMaxTokens: boolean;
  readonly maxSteps?: number;
  readonly hasStepCap: boolean;
  readonly maxRetries?: number;
  readonly insideLoop: boolean;
  readonly loopKind?: "retry_loop" | "batched_loop" | "item_loop" | "while_loop";
  readonly boundToolCount: number;
  readonly boundToolNames: string[];
  readonly usesDeferredTools: boolean;
  readonly usesCodeMode: boolean;
  readonly hasUnboundedToolPayload: boolean;
  readonly hasSlidingHistorySlice: boolean;
  readonly hasStructuredOutput: boolean;
  readonly hasAbortSignal?: boolean;
  readonly usesPrettyJsonInPrompt?: boolean;
  readonly usesBackgroundMode?: boolean;
  readonly promptCacheKeyExpr?: string;
  readonly hasToModelOutput?: boolean;
  readonly dynamicToolsFilter?: boolean;
  readonly verbosity?: string;
  readonly explicitCacheRetention?: string;
  readonly serviceTierExpr?: string;
  readonly isOfflineWorker?: boolean;
  readonly prompt?: PromptAnalysis;
  readonly rawSnippet: string;
}

export type LogSourceKind =
  | "database_table"
  | "otel_telemetry"
  | "langfuse"
  | "posthog"
  | "helicone_portkey"
  | "ai_gateway"
  | "local_file";

export interface LogQueryEntrypoint {
  readonly kind: "db_client" | "sdk_init" | "env_template" | "script" | "local_file";
  readonly file: string;
  readonly line?: number;
  readonly label: string;
  readonly envVarNames?: string[];
}

export interface LogSourceCandidate {
  readonly id: string;
  readonly kind: LogSourceKind;
  readonly name: string;
  readonly file: string;
  readonly line?: number;
  readonly confidence: "high" | "medium";
  readonly requiresPermission: boolean;
  readonly detectedColumns: string[];
  readonly queryEntrypoints?: LogQueryEntrypoint[];
  readonly exportRecipe: string;
  readonly notes: string;
}

export interface RepoScanResult {
  readonly schemaVersion: "trimto.scan.v1";
  readonly scannedAt: string;
  readonly projectPath: string;
  readonly filesScanned: number;
  readonly languageCounts: Record<CodeLanguage, number>;
  readonly pythonScannerMode: "ast" | "fallback" | "skipped";
  readonly callsites: CodeCallsite[];
  readonly logSources: LogSourceCandidate[];
  readonly toolHandlersWithUnboundedOutput: Array<{
    readonly file: string;
    readonly line: number;
    readonly toolName: string;
    readonly reason: string;
  }>;
  readonly elapsedMs: number;
}

export type LlmCallStatus = "ok" | "error" | "timeout" | "length_limit" | "content_filter";

export type BillingMode = "payg" | "subscription" | "credit_grant" | "unknown";

export type UsageCompleteness = "complete" | "partial" | "missing";

export type UxSafetyLevel = "L0" | "L1" | "L2";

export type EconomicEvidenceKind = "E" | "S" | "A" | "B" | "L";

export interface CostClaim {
  readonly eventId: string;
  readonly bucket:
    | "uncachedInput"
    | "cacheRead"
    | "cacheWriteShort"
    | "cacheWriteLong"
    | "output"
    | "longContextSurcharge"
    | "tierSurcharge"
    | "serverTool"
    | "total";
  readonly amountMicroUsd: number;
}

export interface CanonicalLlmEvent {
  readonly eventId: string;
  readonly providerRequestId?: string;
  readonly iterationIndex?: number;
  readonly timestampMs: number;
  readonly traceId?: string;
  readonly sessionId?: string;
  readonly stepIndex?: number;
  readonly feature?: string;
  readonly functionId?: string;
  readonly provider?: string;
  readonly modelId: string;
  readonly inputTokens: number; // Always normalized to DISJOINT uncached input tokens internally
  readonly totalInputTokens: number; // uncached + cacheRead + cacheWrite
  readonly cacheReadTokens: number;
  readonly cacheWriteShortTokens: number;
  readonly cacheWriteLongTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly toolUsePromptTokens?: number;
  readonly usageCompleteness?: UsageCompleteness;
  readonly cacheReadAvailable?: boolean;
  readonly cacheWriteAvailable?: boolean;
  readonly reasoningAvailable?: boolean;
  readonly billingMode?: BillingMode;
  readonly deploymentId?: string;
  readonly cacheMissReason?: string;
  readonly eligiblePrefixTokens?: number;
  readonly cacheScopeKey?: string;
  readonly prefixHash?: string;
  readonly requestFingerprint?: string;
  readonly previousResponseId?: string;
  readonly backgroundCompletionWindow?: "2h" | "8h";
  readonly clientDisconnected?: boolean;
  readonly toolErrorCount?: number;
  readonly toolErrorNames?: string[];
  readonly durationMs?: number;
  readonly status: LlmCallStatus;
  readonly errorCode?: string;
  readonly reportedCostUsd?: number;
  readonly toolCallNames?: string[];
  readonly serviceTier?: "standard" | "priority" | "batch" | "flex";
  readonly serverToolCalls?: number;
}

export interface CanonicalToolEvent {
  readonly timestampMs: number;
  readonly traceId?: string;
  readonly functionId?: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly argsHash?: string;
  readonly resultHash?: string;
  readonly errorCode?: string;
  readonly enteredModelTokens?: number;
  readonly durationMs?: number;
  readonly outputBytes?: number;
  readonly status: "ok" | "error";
}

export interface TraceLoadResult {
  readonly format: "jsonl" | "csv" | "otel" | "langfuse" | "posthog" | "helicone";
  readonly sourcePath: string;
  readonly llmEvents: CanonicalLlmEvent[];
  readonly toolEvents: CanonicalToolEvent[];
  readonly skippedRows: number;
  readonly windowStartMs?: number;
  readonly windowEndMs?: number;
  readonly windowDays: number;
}

export interface TokenTotals {
  readonly uncachedInput: number;
  readonly cacheRead: number;
  readonly cacheWriteShort: number;
  readonly cacheWriteLong: number;
  readonly output: number;
  readonly reasoning: number;
}

export interface CostBucketsMicroUsd {
  readonly uncachedInput: number;
  readonly cacheRead: number;
  readonly cacheWriteShort: number;
  readonly cacheWriteLong: number;
  readonly output: number;
  readonly longContextSurcharge: number;
  readonly tierSurcharge: number;
  readonly serverTool: number;
  readonly unallocated?: number;
}

export interface BucketBreakdown {
  readonly calls: number;
  readonly traces: number;
  readonly tokens: TokenTotals;
  readonly costMicroUsd: Value<number>;
  readonly costBucketsMicroUsd: CostBucketsMicroUsd;
  readonly unpricedModels: string[];
  readonly errorCalls: number;
  readonly avgDurationMs?: number;
}

export interface OutlierRunSummary {
  readonly traceId: string;
  readonly feature: string;
  readonly functionId?: string;
  readonly modelId: string;
  readonly startedAtMs: number;
  readonly steps: number;
  readonly peakInputTokens: number;
  readonly totalTokens: number;
  readonly costMicroUsd: Value<number>;
  readonly shareOfFeatureCost: number;
  readonly flags: string[];
}

export interface CallsiteJoin {
  readonly callsite?: CodeCallsite;
  readonly featureKey: string;
  readonly functionId?: string;
  readonly matchConfidence: "exact" | "high" | "medium" | "runtime_only" | "static_only";
  readonly events: CanonicalLlmEvent[];
  readonly toolEvents: CanonicalToolEvent[];
  readonly breakdown?: BucketBreakdown;
}

export type FindingCategory =
  | "D1_CACHE"
  | "D2_LOOPS_CONTEXT"
  | "D3_TOOLS_PROMPTS"
  | "D4_MODEL_REASONING"
  | "D5_RETRIES_BATCHING"
  | "D6_CLIFFS_TIERS"
  | "D7_OBSERVABILITY";

export interface FindingCodeRef {
  readonly file: string;
  readonly line: number;
  readonly symbol?: string;
}

export interface Finding {
  readonly id: string;
  readonly ruleId?: string; // v2 taxonomy ID, e.g. "L0-08", "L0-33", "L1-01", "L2-01"
  readonly rootKey: string; // Groups same root cause across features/callsites
  readonly uxLevel?: UxSafetyLevel; // "L0" (zero UX impact) -> "L1" (arch tradeoff) -> "L2" (quality-sensitive)
  readonly economicEvidence?: EconomicEvidenceKind; // "E" | "S" | "A" | "B" | "L"
  readonly isLedgerHealth?: boolean; // Ledger integrity / billing / telemetry health item (not savings)
  readonly category: FindingCategory;
  readonly severity: "high" | "medium" | "low";
  readonly featureKey: string; // Business feature / functionId / file stem
  readonly title: string;
  readonly currentSpendMicroUsd: Value<number>;
  readonly addressableSpendMicroUsd?: Value<number>;
  readonly estimatedSavings: {
    readonly microUsdRange: Value<[number, number]>;
    readonly tokensRange: Value<[number, number]>;
    readonly confidence: "high" | "medium" | "low";
    readonly requiresBenchVerification: boolean;
    readonly formula: string;
  };
  readonly codeRefs: FindingCodeRef[];
  readonly traceEvidenceRefs: string[];
  readonly totalMatches?: number;
  readonly qualityRisks?: string[];
  readonly falsePositiveGuards?: string[];
  readonly costClaims?: CostClaim[];
  readonly remediation: {
    readonly summary: string;
    readonly steps: string[];
    readonly codeHint?: string;
    readonly benchHint?: string;
  };
  readonly metrics?: Record<string, number | string | boolean>;
}

export interface LedgerHealthSummary {
  readonly duplicateTelemetryEvents: number;
  readonly duplicateTelemetrySpendMicroUsd: number;
  readonly unpricedModels: string[];
  readonly pricingUnknownWithReportedCostModels: string[];
  readonly nonCashSubscriptionCalls: number;
  readonly missingUsageFieldCalls: number;
  readonly uninstrumentedCallsites: number;
  readonly totalCallsites: number;
  readonly issues: Finding[];
}

export interface SteadyStateSummary {
  readonly recentDays: number;
  readonly windowDailySpendMicroUsd: Value<number>;
  readonly recentDailySpendMicroUsd: Value<number>;
  readonly subscriptionCallsExcluded: number;
  readonly eligibleCacheHitRate?: Value<number>;
}

export interface AuditReport {
  readonly schemaVersion: "trimto.audit.v2";
  readonly generatedAt: string;
  readonly projectPath: string;
  readonly mode: "full" | "static_only";
  readonly windowDays: number;
  readonly traceSource?: {
    readonly path: string;
    readonly format: TraceLoadResult["format"];
    readonly eventsLoaded: number;
    readonly toolEventsLoaded: number;
    readonly skippedRows: number;
  };
  readonly scan: RepoScanResult;
  readonly overall: BucketBreakdown;
  readonly byFeature: Record<string, BucketBreakdown>;
  readonly byModel: Record<string, BucketBreakdown>;
  readonly outlierRuns: OutlierRunSummary[];
  readonly ledgerHealth?: LedgerHealthSummary;
  readonly steadyState?: SteadyStateSummary;
  readonly findings: Finding[];
  /** Optional completed Replay A/B verification runs merged into this unified report. */
  readonly verifications?: BenchResult[];
  /** Optional multi-day chronological timeline replay results (trimto replay) merged into this report. */
  readonly replays?: ReplayResult[];
}

// ── Replay A/B Benchmark Types (M2) ──

export type BenchVerdictKind =
  | "IMPROVED"
  | "NEUTRAL_OR_TRADEOFF"
  | "REGRESSED"
  | "INCOMPLETE";

export interface BenchAssertion {
  readonly kind:
    | "contains"
    | "not_contains"
    | "regex"
    | "exact"
    | "json_valid"
    | "json_schema"
    | "tool_called"
    | "tool_not_called"
    | "max_output_tokens"
    | "custom_command";
  readonly value?: string | number;
  readonly schema?: Record<string, unknown>;
  readonly command?: string;
}

export interface BenchCase {
  readonly id: string;
  readonly critical?: boolean;
  readonly input: unknown;
  readonly assertions: BenchAssertion[];
}

export type BenchCalibrationFlag =
  | "SAMPLE_SKEW"
  | "COLD_CACHE_BIAS"
  | "UNACCOUNTED_OVERHEAD"
  | "SMALL_SAMPLE"
  | "UNANCHORED";

export interface BenchProductionCalibration {
  readonly source: "traces" | "config";
  readonly volumeUnit: "calls" | "runs";
  readonly prodMonthlyFeatureSpendMicroUsd: number;
  readonly affectedMonthlySpendMicroUsd: number;
  readonly eligibleShare: number;
  readonly prodMonthlyVolume: number;
  readonly prodAvgCostPerUnitMicroUsd: number;
  readonly prodCacheHitRate: number;
  readonly prodCostWeights: {
    readonly uncachedInput: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly output: number;
    readonly other: number;
  };
  readonly anchorBasis?: string;
}

export interface BenchCalibratedMonthlyEstimate {
  readonly affectedMonthlyBaselineMicroUsd: number;
  readonly afterMonthlyRangeMicroUsd: [number, number];
  readonly savingsRangeMicroUsd: [number, number];
  readonly effectiveReductionPctRange: [number, number];
  readonly sampleSkewRatio: number | null;
  readonly flags: BenchCalibrationFlag[];
}

export interface BenchVariantConfig {
  readonly name: string;
  readonly description?: string;
  readonly adapter: "command" | "replay";
  readonly command?: string; // Runs command with input JSON on stdin, expects JSON output on stdout
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  readonly provider?: "openai" | "anthropic" | "google";
  readonly model?: string;
  readonly systemPrompt?: string;
  readonly systemPromptFile?: string;
  readonly reasoningEffort?: string;
  readonly maxOutputTokens?: number;
  readonly cacheControl?: boolean;
  /** Optional amortized auxiliary LLM cost per unit (summarizer, router, fallback lookup) in USD. */
  readonly overheadCostPerCallUsd?: number;
  /** True when this variant mutates the prompt prefix (e.g., rolling summary / compaction). */
  readonly invalidatesPrefixCache?: boolean;
}

export interface BenchConfig {
  readonly schemaVersion?: string;
  readonly feature: string;
  readonly functionId?: string;
  readonly targetRootKey?: string;
  readonly title?: string;
  readonly monthlyCalls?: number;
  readonly volumeUnit?: "calls" | "runs";
  /** Share of feature traffic (0..1] eligible for this fix when running without trace calibration. */
  readonly eligibleShare?: number;
  readonly calibration?: BenchProductionCalibration;
  readonly budgetUsd: number;
  readonly timeoutSec?: number;
  readonly baseline: BenchVariantConfig;
  readonly candidates: BenchVariantConfig[];
  readonly casesFile?: string;
  readonly cases?: BenchCase[];
}

export interface BenchCaseOutcome {
  readonly caseId: string;
  readonly critical: boolean;
  readonly passed: boolean;
  readonly failedAssertions: string[];
  readonly durationMs: number;
  readonly tokens: TokenTotals;
  readonly costMicroUsd: Value<number>;
  /** Auxiliary call cost (summarizer/router/fallback lookup) already included in costMicroUsd. */
  readonly overheadCostMicroUsd?: number;
  readonly error?: string;
  readonly outputPreview?: string;
}

export interface BenchVariantSummary {
  readonly name: string;
  readonly description?: string;
  readonly modelLabel: string;
  readonly passed: number;
  readonly total: number;
  readonly passRate: number;
  readonly criticalPassed: number;
  readonly criticalTotal: number;
  readonly totalTokens: number;
  readonly totalCostMicroUsd: Value<number>;
  readonly costPerPassedMicroUsd: Value<number>;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly outcomes: BenchCaseOutcome[];
}

export interface BenchVariantVerdict {
  readonly variantName: string;
  readonly verdict: BenchVerdictKind;
  readonly reasons: string[];
  readonly passDelta: number;
  readonly costPerPassedDeltaPct: number | null;
  readonly projectedMonthlyBaselineMicroUsd: Value<number>;
  readonly projectedMonthlyCandidateMicroUsd: Value<number>;
  readonly projectedMonthlySavingsMicroUsd: Value<number>;
  /** Production-calibrated monthly savings range anchored to real trace spend, cache hit rate & overhead. */
  readonly calibratedMonthly?: BenchCalibratedMonthlyEstimate;
  /** Anti-exaggeration reality flags surfaced for this candidate. */
  readonly calibrationFlags?: BenchCalibrationFlag[];
}

export interface BenchResult {
  readonly schemaVersion: "trimto.bench.v2";
  readonly runId: string;
  readonly generatedAt: string;
  readonly projectPath: string;
  readonly feature: string;
  readonly functionId?: string;
  readonly targetRootKey?: string;
  readonly title?: string;
  readonly monthlyCalls?: number;
  readonly calibration?: BenchProductionCalibration;
  readonly budgetUsd: number;
  readonly budgetTripped: boolean;
  readonly totalSpendMicroUsd: number;
  readonly baseline: BenchVariantSummary;
  readonly candidates: BenchVariantSummary[];
  readonly verdicts: BenchVariantVerdict[];
}

// ── Multi-Day Chronological Timeline Cost Replay Types (`trimto replay`) ──

export type ReplayVerdictKind =
  | "COST_VERIFIED"
  | "ZERO_IMPACT"
  | "COST_REGRESSION"
  | "MODEL_MISMATCH";

export type ReplayCapability = "cross_session" | "intra_run" | "single_event";

export type ReplayBuiltinRuleKind =
  | "baseline"
  | "cache_ttl"
  | "cold_compaction"
  | "window_cut"
  | "long_context_cap"
  | "step_cap"
  | "model_swap";

export interface ReplayPolicyConfig {
  readonly name: string;
  readonly description?: string;
  readonly adapter: "builtin" | "command";
  /** For adapter="builtin": built-in counterfactual policy rule. */
  readonly rule?: ReplayBuiltinRuleKind;
  /** For adapter="command": local script piped chronological session JSONL on stdin, outputting per-event decisions JSONL on stdout. */
  readonly command?: string;
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  /** Rule parameters (all optional, used by builtin rules). */
  readonly cacheTtl?: "5m" | "1h";
  readonly triggerTokens?: number;
  readonly targetPrefixTokens?: number;
  readonly summaryTokens?: number;
  readonly preserveWarmCache?: boolean;
  readonly maxSteps?: number;
  readonly model?: string;
  readonly overheadCostPerTriggerUsd?: number;
}

export interface ReplayConfig {
  readonly schemaVersion?: string;
  readonly feature?: string;
  readonly functionId?: string;
  readonly targetRootKey?: string;
  readonly title?: string;
  readonly defaultCacheTtl?: "5m" | "1h";
  /** Maximum acceptable |simulatedBaseline - actualProd| / actualProd before marking MODEL_MISMATCH (default 15%). */
  readonly maxFitErrorPct?: number;
  readonly minSavingsPct?: number;
  readonly minDailySavingsUsd?: number;
  readonly baseline?: ReplayPolicyConfig;
  readonly candidates: ReplayPolicyConfig[];
}

export interface ReplayVariantSummary {
  readonly name: string;
  readonly description?: string;
  readonly adapter: "builtin" | "command";
  readonly eventsReplayed: number;
  readonly sessionsReplayed: number;
  readonly triggeredEvents: number;
  readonly warmHits: number;
  readonly warmPrefixEvictions: number;
  readonly coldMisses: number;
  readonly cliffEvents: number;
  readonly totalCostMicroUsd: number;
  readonly dailyCostMicroUsd: number;
  readonly bucketsMicroUsd: {
    readonly uncachedInput: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly output: number;
    readonly cliffSurcharge: number;
    readonly overhead: number;
  };
  readonly warmPrefixEvictionCostMicroUsd: number;
}

export interface ReplayVariantVerdict {
  readonly variantName: string;
  readonly verdict: ReplayVerdictKind;
  readonly dailyDeltaMicroUsd: number; // negative = savings, positive = regression
  readonly dailyDeltaPct: number; // negative = savings, positive = regression
  readonly monthlyDeltaMicroUsd: number;
  readonly cacheWriteDailyDeltaMicroUsd: number;
  readonly overheadDailyDeltaMicroUsd: number;
  readonly warmPrefixEvictionDelta: number;
  readonly reasons: string[];
}

export interface ReplayResult {
  readonly schemaVersion: "trimto.replay.v1";
  readonly runId: string;
  readonly generatedAt: string;
  readonly projectPath: string;
  readonly traceSourcePath: string;
  readonly feature: string;
  readonly functionId?: string;
  readonly targetRootKey?: string;
  readonly title?: string;
  readonly capability: ReplayCapability;
  readonly daysCovered: number;
  readonly eventsReplayed: number;
  readonly sessionsReplayed: number;
  /** Actual observed daily spend from trace `cost_usd` (or catalog fallback) for baseline calibration. */
  readonly actualDailySpendMicroUsd: Value<number>;
  /** Percentage difference between simulated Baseline daily cost and actual observed daily spend. */
  readonly baselineFitErrorPct: number | null;
  readonly maxFitErrorPct: number;
  readonly baseline: ReplayVariantSummary;
  readonly candidates: ReplayVariantSummary[];
  readonly verdicts: ReplayVariantVerdict[];
}

// ── Pre-Merge Code Diff Guard Types (`trimto check`) ──

export type CodeCheckVerdict = "PASS" | "WARN" | "REGRESSION";

export interface CodeCheckFindingDelta {
  readonly status: "resolved" | "new" | "unchanged";
  readonly rootKey: string;
  readonly severity: Finding["severity"];
  readonly featureKey: string;
  readonly title: string;
  readonly file?: string;
  readonly line?: number;
  readonly summary: string;
}

export interface CodeCheckModelShift {
  readonly file: string;
  readonly line: number;
  readonly featureKey: string;
  readonly beforeModel: string;
  readonly afterModel: string;
  readonly direction: "pricier" | "cheaper" | "changed";
  readonly costMultiplier: number | null;
}

export interface CodeCheckResult {
  readonly schemaVersion: "trimto.check.v1";
  readonly generatedAt: string;
  readonly projectPath: string;
  readonly baseRef: string;
  readonly changedCodeFiles: string[];
  readonly verdict: CodeCheckVerdict;
  readonly resolved: CodeCheckFindingDelta[];
  readonly regressions: CodeCheckFindingDelta[];
  readonly unchanged: CodeCheckFindingDelta[];
  readonly modelShifts: CodeCheckModelShift[];
  readonly reasons: string[];
  readonly elapsedMs: number;
}

// ── Post-Deploy Production Verification Types (`trimto compare`) ──

export type CompareVerdictKind =
  | "SAVINGS_REALIZED"
  | "BELOW_EXPECTATION"
  | "NO_CHANGE"
  | "PROD_REGRESSION"
  | "INSUFFICIENT_DATA";

export type CompareFlag =
  | "INSUFFICIENT_CALLS"
  | "INSUFFICIENT_DURATION"
  | "MIX_SHIFT_WARNING"
  | "STEP_INFLATION"
  | "ERROR_RATE_SPIKE"
  | "LATENCY_REGRESSION"
  | "CACHE_HIT_DROP";

export interface CompareWindowMetrics {
  readonly label: string;
  readonly spanDays: number;
  readonly spanHours: number;
  readonly calls: number;
  readonly runs: number;
  readonly sessions: number;
  readonly totalCostMicroUsd: number;
  readonly dailyCostMicroUsd: number;
  readonly costPer1kCallsMicroUsd: number;
  readonly costPerRunMicroUsd: number;
  readonly costPerSessionMicroUsd: number | null;
  readonly cacheHitRate: number;
  readonly cacheWritePer1kCallsMicroUsd: number;
  readonly cliffRate: number;
  readonly avgInputTokens: number;
  readonly avgOutputTokens: number;
  readonly avgStepsPerRun: number;
  readonly errorRate: number;
  readonly p50LatencyMs: number | null;
  readonly p95LatencyMs: number | null;
  readonly bucketsPer1kCallsMicroUsd: {
    readonly uncachedInput: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly output: number;
    readonly cliffSurcharge: number;
  };
}

export interface CompareFeatureDelta {
  readonly feature: string;
  readonly beforeCalls: number;
  readonly afterCalls: number;
  readonly beforeShare: number;
  readonly afterShare: number;
  readonly beforeDailyMicroUsd: number;
  readonly afterDailyMicroUsd: number;
  readonly beforePer1kMicroUsd: number;
  readonly afterPer1kMicroUsd: number;
  readonly unitCostDeltaPct: number;
  readonly cacheHitDeltaPp: number;
  readonly cacheWritePer1kDeltaPct: number | null;
  readonly avgStepsDeltaPct: number | null;
  readonly errorRateDeltaPp: number;
}

export interface CompareResult {
  readonly schemaVersion: "trimto.compare.v1";
  readonly generatedAt: string;
  readonly beforeSource: string;
  readonly afterSource: string;
  readonly splitAtIso?: string;
  readonly featureFilter?: string;
  readonly expectedDeltaPct?: number;
  readonly expectedSourceLabel?: string;
  readonly verdict: CompareVerdictKind;
  readonly flags: CompareFlag[];
  readonly before: CompareWindowMetrics;
  readonly after: CompareWindowMetrics;
  /** Raw $/1k calls delta % (after vs before). */
  readonly rawUnitCostDeltaPct: number;
  /** Laspeyres mix-adjusted $/1k calls delta % holding before-window feature weights constant. */
  readonly mixAdjustedUnitCostDeltaPct: number | null;
  /** Effective headline unit-cost delta % used for verdict (mix-adjusted when mix shift >= 20%, else raw). */
  readonly effectiveUnitCostDeltaPct: number;
  readonly featureMixShiftPct: number;
  readonly modelMixShiftPct: number;
  readonly annualizedDeltaMicroUsd: number; // projected 30d delta at post-deploy traffic volume
  readonly byFeature: CompareFeatureDelta[];
  readonly reasons: string[];
}

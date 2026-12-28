import type { EconomicEvidenceKind, Finding, UxSafetyLevel } from "../core/types.js";
import { evidenceOf, uxLevelOf } from "../detectors/ranking.js";
import { lookupRegisteredRuleCopy } from "../rules/copy-store.js";

export type ReportLang = "en" | "zh";

export interface RootCauseCopy {
  readonly title: string;
  readonly mechanism: string;
  readonly actionSummary: string;
  readonly steps: string[];
}

export type VerificationGate = "replay_required" | "infra";

export interface GroupedRootCause {
  readonly refNum: string;
  readonly rootKey: string;
  readonly uxLevel: UxSafetyLevel;
  readonly economicEvidence: EconomicEvidenceKind;
  readonly ruleIds: string[];
  readonly track: "direct" | "bench";
  readonly verificationGate: VerificationGate;
  readonly verifyNote: string;
  readonly title: string;
  readonly mechanism: string;
  readonly actionSummary: string;
  readonly steps: string[];
  readonly qualityRisks: string[];
  readonly severity: Finding["severity"];
  readonly features: string[];
  readonly totalSpendMicroUsd: number | null;
  readonly savingsRangeMicroUsd: [number, number] | null;
  readonly findings: Finding[];
}

const VERIFY_NOTES_EN: Record<string, string> = {
  missing_anthropic_cache_control:
    "Zero prompt text change — confirm cache_read_input_tokens rises in telemetry after deploy.",
  mid_run_cache_zeroing:
    "Zero semantic change — verify cache_read continuity stays monotonic across intra-run steps via provider cache diagnostics & trimto replay.",
  warm_5m_cache_miss:
    "Zero semantic change — run provider cache diagnostics across two <5m consecutive runs to fix prefix drift and confirm cache hit lift.",
  cache_ttl_1h_overpay:
    "Zero behavior change — verify net cache_write + cache_read spend drops on trimto replay & trimto compare.",
  cache_write_never_reused:
    "Zero behavior change — remove breakpoints on one-shot prefixes and confirm write surcharge disappears.",
  openai_cache_key_misconfig:
    "Zero prompt text change — switch to a stable prefix-family key and confirm cached_tokens rises.",
  pretty_json_prompt_bloat:
    "Zero semantic change — compact JSON parses identically; verify token drop directly.",
  inner_tool_error_storm:
    "Improves UX & speed — fix failing tools and circuit-break repeated identical tool errors while keeping the first error for recovery.",
  no_progress_tool_loop:
    "Improves UX & speed — deduplicate repeated identical tool calls and verify task completion improves.",
  exact_duplicate_request:
    "Zero UX change — verify idempotency lock prevents double-billing on retried triggers/webhooks.",
  cancelled_stream_billing:
    "Zero UX change — verify AbortSignal stops generation when interactive clients disconnect.",
  retry_amplification:
    "Zero prompt change — verify unit/integration tests for transient 429/5xx handling and fast-fail on terminal errors.",
  provider_batch_eligible:
    "Zero accuracy change — identical per-item requests routed through Provider Batch API (24h window, 50% token discount).",
  priority_tier_surcharge:
    "Zero quality change — confirm latency SLA permits standard or async tier.",
  responses_background_discount:
    "Zero quality change — verify async job SLA fits 2h (30% off) or 8h (40% off) completion window.",
  oversized_tool_output:
    "Lossless toModelOutput projection (compact JSON / UI-only dead fields / TOON or TSV with Decode(Encode(X))===X) — verify via trimto replay (window stability) & trimto bench (format comprehension).",
  volatile_prefix_cache_killer:
    "Verify after moving dynamic fields to the tail via trimto replay (prefixHash) and trimto bench (instruction adherence).",
  dynamic_tool_masking:
    "Verify on your provider that keeping schemas fixed with allowed_tools preserves cache hits without exposing unauthorized tools.",
  eager_tool_schema_bloat:
    "Verify via trimto bench that deferred Tool Search / defer_loading discovers required tools without adding extra search turns that offset savings.",
  oversized_static_prompt:
    "Verify via trimto bench that progressive skill splitting holds edge-case adherence and lowers net Cost per Successful Task (CPP).",
  unbatched_loop_llm_calls:
    "Verify via trimto bench that bounded item batching preserves per-item recall and schema validity.",
  output_length_truncation:
    "Verify that chunking/pipeline fixes eliminate length_limit errors without dropping required output fields.",
  long_context_pricing_cliff:
    "Verify via trimto replay + trimto bench that keeping context below the verified cliff preserves warm cache and accuracy.",
  cache_write_cost_dominance:
    "L2 quality & cache risk — must pass Dual-Gate trimto replay (warm cache preserved) + trimto bench (zero critical multi-turn recall drops).",
  sliding_window_prefix_bust:
    "L2 memory & cache risk — replace per-turn front-slicing with cold-boundary cuts verified on trimto replay + trimto bench.",
  unbounded_agent_loop:
    "L2 completion risk — cleanly finishing long runs are not waste; verify step/budget caps on complex tasks with trimto bench.",
  flagship_model_overprovisioning:
    "L2 model-capability risk — must pass paired trimto bench on real cases (zero critical drops AND lower Cost per Successful Task).",
  excessive_reasoning_budget:
    "L2 reasoning-depth risk — must pass paired trimto bench proving real billed cost drops without extra turns or missed edge cases.",
  verbosity_reduction:
    "L2 UX-detail risk — verify via trimto bench that shorter responses retain all explanations/citations users expect.",
  server_tool_fees:
    "L2 freshness/factuality risk — verify cached search TTL keeps factual accuracy and citations intact.",
};

const VERIFY_NOTES_ZH: Record<string, string> = {
  missing_anthropic_cache_control:
    "零提示词正文变更（L0）— 上线后核对 cache_read_input_tokens 上升即可。",
  mid_run_cache_zeroing:
    "零语义变更（L0）— 用厂商原生缓存诊断 API 与 trimto replay 定位首分歧块，修复运行中缓存归零。",
  warm_5m_cache_miss:
    "零语义变更（L0）— 对比两条 <5m 相邻请求的原生缓存诊断结果，稳定前缀与工具序列化顺序。",
  cache_ttl_1h_overpay:
    "零行为变更（L0）— 按时间线模拟切换至更优 TTL 后，核对缓存写入 + 读取总费下降即可。",
  cache_write_never_reused:
    "零行为变更（L0）— 去掉一次性前缀的缓存断点，直接消除无效写入溢价。",
  openai_cache_key_misconfig:
    "零提示词变更（L0）— 将随机 prompt_cache_key 改为按前缀族稳定键并核对 cached_tokens 上升。",
  pretty_json_prompt_bloat:
    "零语义变更（L0）— 去掉缩进空白解析结果 100% 等价，直接复核分词差额。",
  inner_tool_error_storm:
    "改善体验与速度（L0）— 修复高报错工具并对同参重复失败加熔断（保留首次报错供模型纠偏）。",
  no_progress_tool_loop:
    "改善体验与速度（L0）— 对同参同结果只读工具去重或提前收敛循环。",
  exact_duplicate_request:
    "零体验影响（L0）— 通过幂等键/singleflight 避免同一请求被重复计费。",
  cancelled_stream_billing:
    "零体验影响（L0）— 透传 AbortSignal，客户端断开后及时中止流式计费。",
  retry_amplification:
    "零提示词变更（L0）— 收敛单层重试，对 4xx/Schema/内容拦截等终止错误立即快速失败。",
  provider_batch_eligible:
    "零准确率风险（L0）— 逐条独立请求切至厂商 Batch API（24h 窗口立省 50% Token 费）。",
  priority_tier_surcharge:
    "零质量影响（L0）— 核对离线任务 SLA 后切回标准/Batch 通道。",
  responses_background_discount:
    "零质量影响（L0）— 核对离线窗口满足 2h（省 30%）或 8h（省 40%）后配置 completion_window。",
  oversized_tool_output:
    "须在 toModelOutput 做无损投影（紧缩 JSON / UI 专用死字段 / 满足可逆校验的 TOON 或 TSV），并用 trimto replay 核验不破坏历史窗口切点 + trimto bench 核验模型理解等价。",
  volatile_prefix_cache_killer:
    "架构调整（L1）— 动态变量后置后用 trimto replay (prefixHash) 验缓存命中提升，用 trimto bench 验指令遵循度。",
  dynamic_tool_masking:
    "架构调整（L1）— 固定工具定义并改用 allowed_tools/activeTools，须验证目标厂商缓存行为且独立做服务端鉴权。",
  eager_tool_schema_bloat:
    "架构调整（L1）— 用 trimto bench 验证延迟工具检索（Tool Search / defer_loading）召回率不降且不因额外搜索轮次反贵。",
  oversized_static_prompt:
    "架构调整（L1）— 用 trimto bench 验证 Skill 渐进披露在边界规则上 0 退化且净 CPP 下降。",
  unbatched_loop_llm_calls:
    "架构调整（L1）— 用 trimto bench 验证有界合批不稀释逐条召回率与 Schema 合法性。",
  output_length_truncation:
    "架构调整（L1）— 通过分块或原生结构化输出消除截断，严禁盲目压低合理 max_output_tokens。",
  long_context_pricing_cliff:
    "架构调整（L1）— 用 trimto replay + trimto bench 验证留在断崖线内时不破坏热缓存且精度不掉。",
  cache_write_cost_dominance:
    "L2 质量与缓存双风险 — 必须通过双门禁：trimto replay 证明不击穿热缓存 + trimto bench 证明核心多轮记忆 0 退化。",
  sliding_window_prefix_bust:
    "L2 记忆与缓存风险 — 避免热窗内逐轮切片，改冷边界裁剪前须经 replay + bench 验证。",
  unbounded_agent_loop:
    "L2 完成率风险 — 正常收尾的长步数任务不是浪费；下调步数上限前须用 trimto bench 验证复杂任务完成率。",
  flagship_model_overprovisioning:
    "L2 模型能力风险 — 必须通过配对 trimto bench 实测：核心用例 0 退化且单次成功任务成本（CPP）净下降。",
  excessive_reasoning_budget:
    "L2 推理深度风险 — 必须通过配对 trimto bench 实测：实付费用确实下降且不引入多步返工或边界漏判。",
  verbosity_reduction:
    "L2 体验细节风险 — 须用 trimto bench 确认缩短输出不会丢失用户需要的解释与依据。",
  server_tool_fees:
    "L2 时效与事实风险 — 须验证搜索缓存 TTL 不影响事实准确率与来源完整性。",
};

export function getVerificationMeta(
  rootKey: string,
  lang: ReportLang,
  uxLevel: UxSafetyLevel = "L1",
  requiresBench = true,
): { gate: VerificationGate; note: string } {
  const gate: VerificationGate = uxLevel === "L0" && !requiresBench ? "infra" : "replay_required";
  const reg = lookupRegisteredRuleCopy(rootKey, lang);
  if (reg?.verifyNote) return { gate, note: reg.verifyNote };
  const table = lang === "zh" ? VERIFY_NOTES_ZH : VERIFY_NOTES_EN;
  const note =
    table[rootKey] ??
    (lang === "zh"
      ? "上线前建议通过 trimto replay / trimto bench 或小流量灰度验证真实净省钱且质量无下滑。"
      : "Verify net cost reduction and zero quality regression via trimto replay / trimto bench before full rollout.");
  return { gate, note };
}

const ROOT_COPY_EN: Record<string, RootCauseCopy> = {
  missing_anthropic_cache_control: {
    title: "Missing Explicit Cache Breakpoints on Large Anthropic Prompts",
    mechanism:
      "Anthropic models require explicit `cacheControl: { type: 'ephemeral' }` markers to cache static system prompts and tool schemas.",
    actionSummary:
      "Add `cacheControl: { type: 'ephemeral' }` breakpoints on the static system block and final tool definition.",
    steps: [
      "Attach `providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } }` on static system and tool blocks",
      "Ensure the cached prefix meets Anthropic's minimum token threshold (1,024–4,096 tokens by model)",
    ],
  },
  mid_run_cache_zeroing: {
    title: "Mid-Run Cache Zeroing Dropping Warm Prefix Within <5 Minutes",
    mechanism:
      "An earlier step in the same run had warm cache reads, but a subsequent step within <5m dropped cache reads to <20% and rewrote the prefix at full/1.25× cost.",
    actionSummary:
      "Use native provider cache diagnostics to find the exact diverging block and keep mid-run system/tool/history prefixes immutable.",
    steps: [
      "Query Anthropic `diagnostics.previous_message_id` or OpenAI `prompt_cache_options.comparison_response_id` on a zeroing pair",
      "Keep system prompts, tool ordering, and earlier messages append-only during an active run",
    ],
  },
  warm_5m_cache_miss: {
    title: "Warm <5m Cross-Run Cache Misses on Same Session & Scope",
    mechanism:
      "Consecutive runs in the same session and model scope arrived within <5 minutes of a warm prefix yet missed >75% of eligible cached tokens.",
    actionSummary:
      "Pin deterministic prefix/tool serialization and stable cache routing keys so consecutive <5m turns hit warm cache.",
    steps: [
      "Compare two <5m consecutive requests via native provider cache diagnostics to pinpoint the first diverging byte",
      "Sort tool definitions deterministically and move per-turn dynamic metadata strictly after cached static blocks",
    ],
  },
  cache_ttl_1h_overpay: {
    title: "Suboptimal Cache Write TTL Based on Chronological Inter-Request Gaps",
    mechanism:
      "Chronological simulation across isolated `(session, model, scope)` timelines shows switching ephemeral TTL reduces total cache_write + cache_read spend.",
    actionSummary:
      "Align ephemeral cache TTL (`5m` vs `1h`) with observed inter-request return gaps verified by timeline simulation.",
    steps: [
      "Update cache breakpoint TTL to the timeline-optimal tier",
      "Verify net cache_write + cache_read reduction on `trimto replay` and post-deploy `trimto compare`",
    ],
  },
  cache_write_never_reused: {
    title: "Cache Writes Never Reused Within TTL Window",
    mechanism:
      "Prefixes paid 1.25×/2.0× cache-write surcharges but received 0 reads before TTL expiration.",
    actionSummary:
      "Remove ephemeral cache breakpoints on one-shot prefixes that do not repeat within their TTL.",
    steps: [
      "Disable cache breakpoints on one-shot/non-repeating workflows while keeping them on multi-step sessions",
    ],
  },
  openai_cache_key_misconfig: {
    title: "Randomized OpenAI `prompt_cache_key` Preventing Cache Reuse",
    mechanism:
      "Setting `prompt_cache_key` to a per-request UUID, timestamp, or trace ID defeats cache routing affinity.",
    actionSummary:
      "Key `prompt_cache_key` stably by static prefix/workflow family instead of per-request random values.",
    steps: [
      "Replace UUID/timestamp `prompt_cache_key` with a stable prefix-family identifier",
      "Confirm `input_tokens_details.cached_tokens` rises after deploy",
    ],
  },
  pretty_json_prompt_bloat: {
    title: "Pretty-Printed `JSON.stringify(..., null, 2)` Bloat in Model Input",
    mechanism:
      "Formatting JSON with 2-space indentation adds purely cosmetic whitespace tokens while parsing identically.",
    actionSummary:
      "Switch to compact `JSON.stringify(value)` (or verified lossless TOON/TSV for uniform tables) in `toModelOutput`.",
    steps: [
      "Remove indentation arguments from `JSON.stringify` sent into prompts or tool outputs",
    ],
  },
  inner_tool_error_storm: {
    title: "Inner Tool Error Storm Burning LLM Loop Steps on Repeated Failures",
    mechanism:
      "Tool execution failures (`tool-error` / MCP `isError`) return into the agent loop while model HTTP status stays `ok`, causing repeated futile retries.",
    actionSummary:
      "Fix failing tool implementations/schemas and circuit-break identical tool failures after 2 attempts while preserving the 1st error.",
    steps: [
      "Inspect the top failing tool's error rate, parameters, and upstream failures",
      "Keep the 1st structured error in context for self-correction; short-circuit identical repeated `(tool, args)` errors",
    ],
  },
  no_progress_tool_loop: {
    title: "No-Progress Identical Tool Loop Repeating ≥3× Without State Change",
    mechanism:
      "The agent invoked the exact same tool with identical arguments and received identical results ≥3 times in one run.",
    actionSummary:
      "Memoize idempotent read-only tool calls per run and stop the loop when tool state stops progressing.",
    steps: [
      "Cache identical read-only `(toolName, argsHash)` results within a run",
      "Add a no-progress guard in `stopWhen` so the agent finalizes instead of looping",
    ],
  },
  exact_duplicate_request: {
    title: "Exact Duplicate Billed Requests Within 60s",
    mechanism:
      "Requests carrying identical fingerprints and models were billed multiple times within 60 seconds (e.g., duplicate webhooks or concurrent double-triggers).",
    actionSummary:
      "Add idempotency keys / in-flight singleflight deduplication before calling the LLM SDK.",
    steps: [
      "Deduplicate concurrent identical requests via an in-flight Promise map or KV lock",
      "Make webhook/event handlers idempotent before triggering generation",
    ],
  },
  cancelled_stream_billing: {
    title: "Streaming Calls Continuing to Generate After Client Disconnect",
    mechanism:
      "Without propagating `AbortSignal`, provider generation runs to completion and bills output tokens even after the client disconnects.",
    actionSummary:
      "Propagate `req.signal` / `AbortSignal` to interactive streaming calls.",
    steps: [
      "Pass `abortSignal: req.signal` (or `{ signal }`) into streaming SDK calls",
    ],
  },
  provider_batch_eligible: {
    title: "Offline / Async Workload Running Synchronously (Eligible for 50% Batch API)",
    mechanism:
      "Non-interactive cron/worker/backfill jobs running on standard synchronous APIs forego automatic 50% Batch API discounts.",
    actionSummary:
      "Submit identical per-item requests via Provider Batch API (50% token discount, 0% accuracy impact).",
    steps: [
      "Route offline jobs to OpenAI, Anthropic, or Gemini Batch API (24h window)",
      "Keep items as independent batch requests rather than merging unrelated prompts",
    ],
  },
  responses_background_discount: {
    title: "OpenAI Responses Background Job Missing Discounted 2h/8h Completion Window",
    mechanism:
      "Async `background: true` jobs can specify `completion_window` of `2h` (30% off) or `8h` (40% off) on supported models.",
    actionSummary:
      "Configure `completion_window: '2h'` or `'8h'` on offline background jobs whose SLA permits it.",
    steps: [
      "Set `completion_window` matching job SLA and verify fallback handling",
    ],
  },
  oversized_tool_output: {
    title: "Oversized Tool Outputs Entering Model Context (Lossless `toModelOutput` Opportunity)",
    mechanism:
      "Verified large tool outputs entering model input are written and re-read across downstream agent steps.",
    actionSummary:
      "Apply lossless projection at `toModelOutput` (compact JSON, explicit UI-only dead-field stripping, MCP double-payload dedup, or round-trip verified TOON/TSV) without mutating `execute`.",
    steps: [
      "Keep raw tool `execute` semantics intact and transform strictly inside `toModelOutput`",
      "Strip explicit UI-only dead fields (unused URLs, duplicate wrappers) and deduplicate MCP `content`/`structuredContent`",
      "Verify cache window boundaries in `trimto replay` and format comprehension in `trimto bench`",
    ],
  },
  volatile_prefix_cache_killer: {
    title: "Volatile Variables in System Prompt Prefix Breaking Prompt Cache",
    mechanism:
      "Prompt caching requires a byte-identical prefix. Interpolating timestamps, UUIDs, or per-tenant IDs near the top invalidates cache hits.",
    actionSummary:
      "Pin static instructions and schemas at the top; move volatile metadata to the tail or user turn and verify via replay + bench.",
    steps: [
      "Keep static rules, role instructions, and output schemas verbatim at the top of `system` / `instructions`",
      "Move per-request metadata (date, tenant/user/store IDs, dynamic state) to the end or `user` turn",
      "Verify cache hit lift via `trimto replay` (prefixHash) and adherence via `trimto bench`",
    ],
  },
  dynamic_tool_masking: {
    title: "`prepareStep` Mutating Tool Definitions Instead of Masking Allowed Tools",
    mechanism:
      "Dynamically adding or removing tool definitions between steps changes the prompt prefix and busts prefix caching.",
    actionSummary:
      "Keep tool schemas fixed and deterministically sorted; constrain step choices via `activeTools` / `allowed_tools`.",
    steps: [
      "Define a stable tool set and mask allowed tools per step (verifying provider cache behavior)",
      "Always enforce tool authorization independently on the server",
    ],
  },
  eager_tool_schema_bloat: {
    title: "Large Toolsets Eagerly Bound With Unused Tools (MCP Tool Search / `defer_loading`)",
    mechanism:
      "Injecting full schemas for unused tools on every request inflates baseline input tokens.",
    actionSummary:
      "Move secondary tools behind deferred Tool Search (`defer_loading` / `toolSearch()`) and verify discovery recall + net turns on `trimto bench`.",
    steps: [
      "Keep core high-frequency tools eagerly bound; defer secondary tools behind Tool Search",
      "Remove confirmed 0-call tools from this workflow",
      "Verify net Cost per Successful Task (including search turns) on `trimto bench`",
    ],
  },
  oversized_static_prompt: {
    title: "Monolithic Static System Prompt / Skill Loaded on Every Call",
    mechanism:
      "Bundling multiple independent workflow guides into one always-loaded system prompt adds input overhead on every step.",
    actionSummary:
      "Split independent guides into progressive on-demand skills while keeping core safety rules permanent; verify via `trimto bench`.",
    steps: [
      "Check ROI against total spend first — well-cached static prompts may represent <1% of bill",
      "Split distinct workflow sections into indexed on-demand skills",
      "Verify rule adherence and net CPP via `trimto bench`",
    ],
  },
  retry_amplification: {
    title: "Terminal Error Retries & Stacked Retry Layers Multiplying Failed Spend",
    mechanism:
      "Retrying deterministic 4xx/schema/content-filter errors or stacking manual loops on SDK `maxRetries` multiplies wasted spend (excludes length truncations).",
    actionSummary:
      "Consolidate retries into one layer and fail fast on non-transient errors.",
    steps: [
      "Remove outer retry loops where SDK `maxRetries` already handles transient 429/5xx (or set `maxRetries: 0`)",
      "Abort immediately on deterministic 4xx, schema, or content-filter errors",
    ],
  },
  unbatched_loop_llm_calls: {
    title: "Per-Item LLM Calls Inside Loops Without Chunking or Batching",
    mechanism:
      "Calling an LLM once per array item repeats fixed prompt overhead N times.",
    actionSummary:
      "Prefer Provider Batch API (L0-38) for offline jobs, or benchmark bounded chunks on `trimto bench`.",
    steps: [
      "Check if Provider Batch API (50% off, zero accuracy risk) fits first",
      "Benchmark bounded item chunks (5–20 items) on `trimto bench` for per-item recall",
    ],
  },
  output_length_truncation: {
    title: "Calls Hitting `length_limit` Truncation (Incomplete Output Pipeline)",
    mechanism:
      "Hitting output limits mid-generation discards work or triggers expensive regenerations.",
    actionSummary:
      "Chunk oversized inputs or use native Structured Outputs rather than blindly lowering `max_output_tokens`.",
    steps: [
      "Check whether hidden reasoning tokens are crowding visible output inside `max_output_tokens`",
      "Split oversized generation tasks and adopt native Structured Outputs (`text.format` / `output_config.format`)",
    ],
  },
  long_context_pricing_cliff: {
    title: "Requests Crossing Verified Long-Context Pricing Cliffs",
    mechanism:
      "Crossing a model's verified pricing cliff (>200k / >272k where applicable) doubles the unit rate across the entire prompt.",
    actionSummary:
      "Stay below the verified cliff using lossless `toModelOutput` projection, indexed retrieval, or replay-verified cold-boundary caps.",
    steps: [
      "Apply L0 lossless `toModelOutput` projection first",
      "Validate any pre-cliff compaction via Dual-Gate `trimto replay` + `trimto bench`",
    ],
  },
  priority_tier_surcharge: {
    title: "Priority-Tier Surcharge (+50%) Paid on Eligible Workloads",
    mechanism:
      "Priority/fast inference adds a +50% surcharge; offline workloads qualify for standard rates or 50% Batch discounts.",
    actionSummary:
      "Move non-interactive workloads off Priority tier onto standard or Batch API.",
    steps: [
      "Reserve Priority tier strictly for interactive user latency SLAs",
      "Route offline jobs to Provider Batch API or Responses 2h/8h background windows",
    ],
  },
  cache_write_cost_dominance: {
    title: "Cold History Cache-Write Pool (L2 — Requires Dual-Gate Replay + Bench)",
    mechanism:
      "Cache-write tokens bill at 1.25×–2.0× (12.5× cache-read). Cold step-0 history rewrites represent a large addressable pool, but warm-turn rolling summaries often REGRESS total cost.",
    actionSummary:
      "Fix L0 cache bugs first, then test cold-only window cuts vs structured compaction through Dual-Gate `trimto replay` + `trimto bench`.",
    steps: [
      "Resolve any L0-14 / L0-15 / L0-16 cache bugs first",
      "Run `trimto replay` ($0) verifying candidate reduces $/day without warm-prefix evictions",
      "Run `trimto bench` verifying 0 critical multi-turn recall drops before rollout",
    ],
  },
  sliding_window_prefix_bust: {
    title: "Per-Turn History Front-Slicing Mutating Cached Prefix (L2)",
    mechanism:
      "Dropping oldest messages every turn via `slice(-N)` shifts the prefix (breaking warm cache) and drops earlier context.",
    actionSummary:
      "Replace per-turn front-slicing with cold-boundary window cuts verified on `trimto replay` + `trimto bench`.",
    steps: [
      "Pin static prefix behind a cache breakpoint and trigger cuts strictly on cold steps",
      "Verify multi-turn recall on critical cases with `trimto bench`",
    ],
  },
  unbounded_agent_loop: {
    title: "High-Step Multi-Step Runs / High Step Cap Pool (L2 — Quality-Sensitive)",
    mechanism:
      "Multi-step runs accumulate context linearly per step; however, cleanly completing complex tasks are legitimate work, not guaranteed waste.",
    actionSummary:
      "Fix L0 tool error storms first, add a generous failure circuit breaker, and test subagent isolation or step bounds via `trimto bench`.",
    steps: [
      "Resolve L0-33 tool error storms and L0-34 no-progress loops first",
      "Offload broad search into isolated subagents (L1-08) before cutting step limits",
      "Verify complex task completion rate via `trimto bench` before tightening caps",
    ],
  },
  flagship_model_overprovisioning: {
    title: "Flagship Model Spend Pool (L2 — Quality-Sensitive Tiering Candidate)",
    mechanism:
      "Pay-as-you-go traffic routed to flagship models represents an addressable spend pool; actual savings depend on whether a mid-tier model holds critical quality AND Cost per Successful Task (CPP).",
    actionSummary:
      "Run paired `trimto bench` comparing flagship vs mid-tier on real cases with critical-case hard veto before changing routing.",
    steps: [
      "Collect 10–30 representative + critical edge cases into `.trimto/cases.jsonl`",
      "Run paired `trimto bench` checking pass rate, critical veto, and full-task CPP",
      "Ship only if verdict is `IMPROVED` with zero critical regressions",
    ],
  },
  excessive_reasoning_budget: {
    title: "Reasoning / Thinking Token Spend Pool (L2 — Quality-Sensitive)",
    mechanism:
      "Hidden reasoning/thinking tokens bill at output rates across turns; lowering effort can save spend but risks shallow planning or extra recovery turns.",
    actionSummary:
      "Benchmark lower reasoning/thinking budgets on paired `trimto bench` measuring full-task CPP and edge-case accuracy.",
    steps: [
      "Compare `medium` / `low` vs current effort on paired `trimto bench`",
      "Keep high thinking budgets on complex planning steps; only adjust verified routine turns",
    ],
  },
  verbosity_reduction: {
    title: "High Output Verbosity Spend Pool (L2 — UX-Sensitive)",
    mechanism:
      "Explicit high verbosity settings increase output tokens; lowering verbosity may remove explanations or detail users rely on.",
    actionSummary:
      "Test lower `verbosity` via `trimto bench` (independently of native Structured Outputs).",
    steps: [
      "Benchmark `verbosity: 'medium'` vs `'high'` on user-facing quality assertions",
    ],
  },
  server_tool_fees: {
    title: "Server-Side Web-Search / Grounding Fee Pool (L2 — Freshness-Sensitive)",
    mechanism:
      "Live server web search incurs per-call fees; aggressively reducing or over-caching search can hurt freshness and factual accuracy.",
    actionSummary:
      "Cache strictly identical queries with domain-safe TTLs and verify factual accuracy via `trimto bench`.",
    steps: [
      "Deduplicate identical normalized queries in KV/Redis with short freshness-safe TTL",
      "Verify citation and factual accuracy before disabling search on any workflow",
    ],
  },
  duplicate_telemetry_events: {
    title: "Duplicate Telemetry Events Deduplicated (Ledger Health)",
    mechanism:
      "Multiple telemetry rows carried the same `providerRequestId` (e.g. parent+child spans or totalUsage + step usage).",
    actionSummary:
      "Deduplicate ingestion on `(providerRequestId, iterationIndex)` so billing reports stay accurate.",
    steps: ["Fix exporter deduplication; this corrects reporting inflation rather than reducing vendor invoices"],
  },
  unknown_model_pricing: {
    title: "Unlisted / Custom Model IDs Missing From Price Catalog (Ledger Health)",
    mechanism:
      "Models not matched in `prices.json` preserve reported totals without fabricating synthetic bucket weights or surcharges.",
    actionSummary:
      "Add custom gateway/contract model rates to `~/.config/trimto/prices.json`.",
    steps: ["Configure exact unit rates in `~/.config/trimto/prices.json` for full bucket attribution"],
  },
  non_cash_subscription_usage: {
    title: "Fixed-Quota Subscription Calls Excluded From Cash Savings (Ledger Health)",
    mechanism:
      "Calls billed under fixed-seat/subscription quotas have $0 marginal cash savings.",
    actionSummary:
      "Track subscription quota consumption separately from metered pay-as-you-go API spend.",
    steps: ["Focus cash optimization on metered `payg` and overage traffic"],
  },
  uninstrumented_callsites: {
    title: "LLM Callsites Missing Telemetry / `functionId` Attribution (Ledger Health)",
    mechanism:
      "Callsites without structured telemetry or `functionId` create dark spend that cannot be attributed to a feature.",
    actionSummary:
      "Wire lightweight quantitative telemetry (`functionId`, token buckets, `costUsd`) into every callsite.",
    steps: [
      "Pass `telemetry: { functionId: '<feature.op>' }` on every callsite",
      "Record numeric token/cost metrics without storing raw prompt PII",
    ],
  },
  telemetry_strips_cost_metadata: {
    title: "Telemetry `recordInputs/Outputs: false` Without Verified Numeric Usage (Ledger Health)",
    mechanism:
      "Check that privacy-safe prompt omission does not also drop numeric token or gateway cost metadata.",
    actionSummary:
      "Confirm numeric token buckets and `costUsd` populate in your trace sink while keeping prompts unlogged.",
    steps: [
      "Verify `inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, and `costUsd` arrive intact",
    ],
  },
};

const ROOT_COPY_ZH: Record<string, RootCauseCopy> = {
  missing_anthropic_cache_control: {
    title: "大段 Anthropic 静态提示词/工具未配置显式缓存断点",
    mechanism:
      "Anthropic 模型需要显式标记 `cacheControl: { type: 'ephemeral' }` 才会缓存静态系统提示词和工具定义。",
    actionSummary:
      "在静态 system 块和最后一个工具定义上添加 `cacheControl: { type: 'ephemeral' }` 缓存断点。",
    steps: [
      "为静态系统提示词与工具列表加上 `providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } }`",
      "确认静态前缀达到 Anthropic 最小缓存门槛（1,024–4,096 Token）",
    ],
  },
  mid_run_cache_zeroing: {
    title: "运行中缓存归零（Mid-run Cache Zeroing：<5 分钟内热缓存骤降）",
    mechanism:
      "同一次运行的相邻步骤间隔不足 5 分钟、模型与作用域未变，但前一步已有热缓存读取、下一步缓存读取骤降至 <20% 并触发高价重写。",
    actionSummary:
      "用厂商原生缓存诊断 API 定位首个分歧块，确保运行期间 system、工具定义和历史消息保持只追加不变。",
    steps: [
      "用 Anthropic `diagnostics.previous_message_id` 或 OpenAI `prompt_cache_options.comparison_response_id` 定位精确分歧位置",
      "禁止在步骤钩子中重建 system 提示词、打乱工具顺序或改写已发历史消息",
    ],
  },
  warm_5m_cache_miss: {
    title: "同会话 <5 分钟热缓存大面积未命中（Warm <5m Miss）",
    mechanism:
      "同一会话且同一模型作用域内，相邻两次调用间隔不足 5 分钟，但仍丢失 >75% 本可复用的合格缓存前缀。",
    actionSummary:
      "固定跨轮前缀与工具定义序列化顺序及缓存路由键，消除非语义漂移。",
    steps: [
      "对两条 <5 分钟相邻请求跑原生缓存诊断，定位首字节漂移源",
      "工具列表按确定性顺序排序，动态上下文一律置于静态缓存段之后",
    ],
  },
  cache_ttl_1h_overpay: {
    title: "缓存写入 TTL 与真实跨请求复用间隔不匹配",
    mechanism:
      "按隔离后的 `(session, model, scope)` 真实时间戳模拟 5m / 1h / 关闭缓存，发现切换 TTL 可净降低缓存写入 + 读取总费。",
    actionSummary:
      "按时间线模拟结果将缓存 TTL 调整为更优档位（双向支持 1h→5m 或 5m→1h）。",
    steps: [
      "调整缓存断点 TTL 至时间线最优档位",
      "通过 `trimto replay` 与上线后 `trimto compare` 核验净费用下降",
    ],
  },
  cache_write_never_reused: {
    title: "缓存写入后在有效期内从未被复用",
    mechanism:
      "前缀支付了 1.25×/2.0× 缓存写入溢价，但在 TTL 过期前没有任何后续读取命中。",
    actionSummary:
      "对一次性不重复的前缀移除缓存断点，避免白付写入溢价。",
    steps: [
      "仅在存在多步或跨轮复用的工作流保留缓存断点，一次性调用关闭写入",
    ],
  },
  openai_cache_key_misconfig: {
    title: "OpenAI `prompt_cache_key` 使用每请求随机值导致路由缓存失效",
    mechanism:
      "将 `prompt_cache_key` 设为 UUID、时间戳或 traceId 会破坏同前缀请求的缓存路由亲和性。",
    actionSummary:
      "将 `prompt_cache_key` 改为按静态前缀族稳定生成的固定键。",
    steps: [
      "用工作流/提示词版本哈希替换每次随机生成的 `prompt_cache_key`",
      "上线后核对 `input_tokens_details.cached_tokens` 命中率提升",
    ],
  },
  pretty_json_prompt_bloat: {
    title: "向模型传入缩进格式化的 `JSON.stringify(..., null, 2)` 冗余空白",
    mechanism:
      "缩进空格和换行不增加任何语义信息，去掉后解析出的 JSON 100% 等价。",
    actionSummary:
      "改为紧凑 `JSON.stringify(val)`，或在 `toModelOutput` 对均质数组采用可逆校验的 TOON/TSV。",
    steps: [
      "移除进入提示词或工具输出中的 `JSON.stringify` 缩进参数",
    ],
  },
  inner_tool_error_storm: {
    title: "工具内部报错风暴（Inner Tool Error Storm）拖累多步循环空转",
    mechanism:
      "工具执行报错（`tool-error` / MCP `isError`）返回给模型后主调用状态仍为 `ok`，导致模型反复带错重试烧掉大量步骤成本。",
    actionSummary:
      "修复高频报错工具的参数/实现，保留首次报错供模型纠偏，对同参重复报错在 2 次后熔断。",
    steps: [
      "排查报错率最高工具的入参校验、权限或上游异常根因",
      "首次报错返回清晰结构化纠偏提示；同一 `(toolName, argsHash)` 连续失败 ≥2 次直接熔断",
    ],
  },
  no_progress_tool_loop: {
    title: "无进展工具死循环（同工具同参同结果连续重复 ≥3 次）",
    mechanism:
      "单次运行中模型对同一工具传入完全相同参数并拿到完全相同结果超过 3 次，无任何任务状态推进。",
    actionSummary:
      "对单次运行内幂等只读工具做结果缓存并在无进展时触发终止守卫。",
    steps: [
      "按 `(runId, toolName, argsHash)` 缓存只读工具结果",
      "在 `stopWhen` 中加入重复结果检测并引导模型收敛作答",
    ],
  },
  exact_duplicate_request: {
    title: "60 秒内完全重复请求造成重复计费",
    mechanism:
      "相同请求指纹与模型在 60 秒内被重复计费多次（常见于 Webhook 重投或并发重复触发）。",
    actionSummary:
      "在调用 LLM SDK 前增加幂等键或 in-flight singleflight 合并去重。",
    steps: [
      "按逻辑任务 ID / 请求指纹做并发合并（singleflight）或 KV 幂等锁",
      "事件/Webhook 消费端先做幂等校验再触发生成",
    ],
  },
  cancelled_stream_billing: {
    title: "客户端断连后流式生成未中止继续计费",
    mechanism:
      "未透传 `AbortSignal` 导致用户取消或关闭页面后服务端仍持续生成并扣费。",
    actionSummary:
      "向交互式流式调用透传 `req.signal` / `AbortSignal`。",
    steps: [
      "为 `streamText` / 流式 SDK 调用传入 `abortSignal` / `signal`",
    ],
  },
  provider_batch_eligible: {
    title: "离线/异步任务走同步接口（符合厂商 Batch API 50% 无损折扣）",
    mechanism:
      "cron / worker / 离线批处理走同步标准接口，白白放弃厂商官方 50% Token 折扣。",
    actionSummary:
      "将单条独立请求提交至厂商 Batch API（24h 窗口立省 50%，零准确率风险）。",
    steps: [
      "切至 OpenAI / Anthropic / Gemini Batch API 异步通道",
      "保持每条任务独立请求，不强行拼成单条大 Prompt",
    ],
  },
  responses_background_discount: {
    title: "OpenAI Responses 后台任务未配置 2h/8h 折扣完成窗口",
    mechanism:
      "支持型号的 `background: true` 离线任务配置 `completion_window` 为 `2h`（省 30%）或 `8h`（省 40%）可自动享折。",
    actionSummary:
      "在满足时效的离线后台任务上显式指定 `completion_window: '2h'` 或 `'8h'`。",
    steps: [
      "按业务 SLA 配置 `completion_window` 并补齐超时回退逻辑",
    ],
  },
  oversized_tool_output: {
    title: "超大工具输出进入模型上下文（适合在 `toModelOutput` 做无损投影）",
    mechanism:
      "经核实进入模型输入的大体积工具结果会在后续每一步循环中被重复写入与读取。",
    actionSummary:
      "在 `toModelOutput` 边界做无损瘦身（紧凑 JSON、剔除 UI 专用死字段、MCP 双份去重、或可逆校验的 TOON/TSV），不要粗暴改写 `execute` 或盲目硬截断。",
    steps: [
      "把转换严格放在 `toModelOutput`，保持 `execute` 与历史结构语义不变",
      "剔除明确仅供 UI 的死字段、去重 MCP `content`/`structuredContent` 双份负载",
      "对均质表格数据验证可逆 TOON/TSV（`Decode(Encode(X))===X`），并经 `trimto replay` + `trimto bench` 验收",
    ],
  },
  volatile_prefix_cache_killer: {
    title: "系统提示词头部混入动态变量导致 Prompt 缓存失效",
    mechanism:
      "Prompt 缓存要求前缀逐字节一致。把时间戳、UUID 或租户 ID 插在头部会使后续调用无法命中缓存。",
    actionSummary:
      "将固定指令和 Schema 置顶，动态变量移至末尾或 `user` 消息，并用 replay + bench 验真。",
    steps: [
      "将固定指令、角色规则和输出 Schema 原样置顶",
      "把日期、租户/用户 ID 等动态字段移到末尾或 `user` 消息",
      "用 `trimto replay` (prefixHash) 验缓存命中上升、用 `trimto bench` 验指令遵循度",
    ],
  },
  dynamic_tool_masking: {
    title: "`prepareStep` 动态增删工具列表破坏前缀缓存（应改用 Mask 模式）",
    mechanism:
      "每步动态修改工具定义数组会改变请求前缀，击穿已建好的 Prompt 缓存。",
    actionSummary:
      "保持工具定义列表固定有序，改用厂商支持的 `activeTools` / `allowed_tools` 做步骤级约束。",
    steps: [
      "固定并按确定性排序注册工具定义，在每步通过允许列表约束动作",
      "服务端独立校验工具权限，绝不向未授权请求暴露敏感工具",
    ],
  },
  eager_tool_schema_bloat: {
    title: "全量注入大量含 0 调用工具的 Schema（可评估 MCP Tool Search / `defer_loading`）",
    mechanism:
      "每次请求全量注入未使用的工具 JSON/Zod 定义会抬高每轮基线输入。",
    actionSummary:
      "将低频工具迁至延迟加载（`defer_loading` / `toolSearch()`）并移除 0 调用工具，经 `trimto bench` 核验净轮次成本。",
    steps: [
      "仅高频核心与错误恢复工具保持全量注入，其余改为按需检索发现",
      "移除统计周期内确认 0 调用的冗余工具",
      "用 `trimto bench` 验证工具发现召回率及含搜索轮次后的净 CPP",
    ],
  },
  oversized_static_prompt: {
    title: "单体超大静态提示词/Skill 每轮全量加载",
    mechanism:
      "把多套独立工作流说明书打包进一个常驻系统提示词会在每步产生额外固定输入。",
    actionSummary:
      "拆分为索引 + 按需渐进披露 Skill（核心安全规则保持常驻），经 `trimto bench` 回归验收。",
    steps: [
      "先对照总账单占比判断是否值得改造（高缓存静态提示词往往占比 <1%）",
      "把独立分支流程拆为按需加载的 Skill",
      "用 `trimto bench` 验证边界规则遵循度与净 CPP",
    ],
  },
  retry_amplification: {
    title: "终止错误重复提交与多层重试叠加放大无效费用",
    mechanism:
      "对 4xx/Schema/内容拦截等确定性错误原样重发，或在 SDK `maxRetries` 外叠套手写循环，会成倍放大无效支出（已与输出截断隔离去重）。",
    actionSummary:
      "统一收敛到单层重试，对非瞬态确定性错误立即快速失败。",
    steps: [
      "去掉外层手写重试循环（或在自定义循环内设 `maxRetries: 0`）",
      "对 4xx / Schema / 内容拦截错误立即中止，不再原样重发",
    ],
  },
  unbatched_loop_llm_calls: {
    title: "循环内逐条调用 LLM 未做分块合批",
    mechanism:
      "在循环中逐条调模型会把系统提示词重复支付 N 次。",
    actionSummary:
      "离线任务优先走厂商 Batch API（L0-38 零精度风险）；交互任务用 `trimto bench` 验证有界合批。",
    steps: [
      "离线批处理优先使用 Provider Batch API（半价且独立推理）",
      "交互式循环在 `trimto bench` 实测 5–20 条有界合批的逐条召回率",
    ],
  },
  output_length_truncation: {
    title: "输出触发 `length_limit` 截断（需重构分块或结构化生成管线）",
    mechanism:
      "生成到一半撞上输出上限会导致结果不可用或触发整轮重跑（已与重试风暴严格隔离不双算）。",
    actionSummary:
      "对超大输入分块并采用原生结构化输出，严禁盲目压低合理 `max_output_tokens`。",
    steps: [
      "排查隐藏思考 Token 是否挤占了 `max_output_tokens` 可见输出空间",
      "拆单分块并改用原生结构化输出（`text.format` / `output_config.format`）",
    ],
  },
  long_context_pricing_cliff: {
    title: "请求跨过经核实的长上下文价格断崖",
    mechanism:
      "跨过该模型官方价格断崖（仅针对真实存在 200k/272k 阶梯加价的型号，不对 4.6 平价 1M 或未知模型误报）会使整段输入按 2× 计费。",
    actionSummary:
      "优先用 L0 `toModelOutput` 无损瘦身或检索裁剪留在断崖线内，任何压缩策略须经 `trimto replay` + `trimto bench` 验证。",
    steps: [
      "先通过 L0 无损 `toModelOutput` 投影缩减大工具输出",
      "用 `trimto replay` 确认前置窗口裁剪不击穿热缓存，再用 `trimto bench` 验质量",
    ],
  },
  priority_tier_surcharge: {
    title: "高价优先通道溢价（Priority +50%）",
    mechanism:
      "优先通道加收 50% 溢价，离线/异步任务迁至标准或 Batch 通道可无损消除溢价。",
    actionSummary:
      "将非实时任务迁出优先通道，改为标准通道或异步 Batch / 后台折扣窗口。",
    steps: [
      "仅前台交互 SLA 保留 Priority 通道",
      "离线任务迁至 Batch API（50% 折）或 Responses 2h/8h 窗口",
    ],
  },
  cache_write_cost_dominance: {
    title: "冷历史缓存写入支出池（L2 — 须双门禁 Replay + Bench 实测）",
    mechanism:
      "缓存写入单价是缓存读取的 12.5×。冷历史重写构成可观的可优化支出池，但热窗内滚动摘要往往会击穿缓存导致费用反升。",
    actionSummary:
      "先修完 L0 缓存 Bug，再通过 `trimto replay` + `trimto bench` 对比冷边界窗口裁剪与结构化压缩。",
    steps: [
      "先排查并修复 L0-14 / L0-15 / L0-16 无损缓存问题",
      "用 `trimto replay`（$0）实测确认日均费用净下降且不引发热窗击穿",
      "用 `trimto bench` 确认核心多轮记忆用例 0 退化后再灰度上线",
    ],
  },
  sliding_window_prefix_bust: {
    title: "每轮截断历史消息头部（L2 — 记忆与热缓存双风险）",
    mechanism:
      "每轮用 `slice(-N)` 裁掉旧消息既会丢前文约束，又会在热窗内打碎缓存前缀。",
    actionSummary:
      "改为冷边界（TTL 过期后）再触发裁剪，并经 `trimto replay` + `trimto bench` 验证。",
    steps: [
      "固定系统提示词与工具前缀，避免在热缓存窗口内切片",
      "用 `trimto bench` 验证跨轮约束记忆不退化",
    ],
  },
  unbounded_agent_loop: {
    title: "高步数多步运行 / 步数上限支出池（L2 — 影响复杂任务完成率）",
    mechanism:
      "多步循环每步重放历史上下文，但正常完成的长步数复杂任务并不是浪费。",
    actionSummary:
      "先解决 L0 工具报错风暴，优先考虑子代理上下文隔离，下调步数上限前须用 `trimto bench` 验完成率。",
    steps: [
      "先修复 L0-33 工具报错风暴与 L0-34 无进展循环",
      "优先用只读子代理隔离大范围探索，避免误杀健康复杂任务",
      "调整 `maxSteps` 前须用 `trimto bench` 核验复杂任务完成率",
    ],
  },
  flagship_model_overprovisioning: {
    title: "旗舰模型支出池（L2 — 涉及能力与答案质量风险）",
    mechanism:
      "按量付费的旗舰模型流量属于可优化支出池；能否真省钱取决于降档后核心质量是否持平且单次成功任务成本（CPP）净降。",
    actionSummary:
      "用真实脱敏样本跑配对 `trimto bench`（带核心用例一票否决），通过后再考虑切换路由。",
    steps: [
      "整理 10–30 条含核心边界用例的真实样本写入 `.trimto/cases.jsonl`",
      "运行配对 `trimto bench` 核对通过率、延迟与单次成功任务成本（CPP）",
      "仅在结论为 `IMPROVED` 且核心用例 0 退化时上线",
    ],
  },
  excessive_reasoning_budget: {
    title: "推理/思考 Token 支出池（L2 — 涉及推理深度与边界准确性风险）",
    mechanism:
      "隐藏思考 Token 按高价 Output 计费；调低预算可能省钱，但也可能引发规划不足或工具失败返工。",
    actionSummary:
      "通过配对 `trimto bench` 实测降低推理档位后的全任务 CPP 与边界准确率。",
    steps: [
      "在真实任务上配对对比 `medium` / `low` 与当前档位",
      "复杂规划节点保留高档预算，仅调整实测无退化的常规轮次",
    ],
  },
  verbosity_reduction: {
    title: "高输出详尽度（Verbosity）支出池（L2 — 影响回答信息量）",
    mechanism:
      "高档 `verbosity` 增加输出 Token，但下调可能削减用户需要的解释、例证与细节。",
    actionSummary:
      "与原生结构化输出分开评估，经 `trimto bench` 验证信息完整性后再调整。",
    steps: [
      "在面向用户的质量断言上对比 `medium` 与 `high` 详尽度",
    ],
  },
  server_tool_fees: {
    title: "服务端联网搜索费用池（L2 — 影响时效性与事实准确度）",
    mechanism:
      "联网搜索按次计费；过度缓存或削减搜索会降低时效性与事实来源完整度。",
    actionSummary:
      "对完全一致的归一化查询加短时效 KV 缓存，并经 `trimto bench` 验证事实准确度。",
    steps: [
      "在 Redis/KV 层按业务可接受新鲜度 TTL 去重完全相同搜索词",
      "核验事实准确率与来源引用完整后再决定是否关闭搜索",
    ],
  },
  duplicate_telemetry_events: {
    title: "已去重重复遥测事件（账本健康）",
    mechanism:
      "日志中存在相同 `providerRequestId` 重复上报（如父子 Span 或总量与分步重复入库）。",
    actionSummary:
      "在采集链路按 `(providerRequestId, iterationIndex)` 去重，防止账单虚高。",
    steps: ["修正遥测去重逻辑（属账本纠错，不计入生产省钱）"],
  },
  unknown_model_pricing: {
    title: "存在未收录价目表的自定义/未知模型（账本健康）",
    mechanism:
      "价目表未精确命中的模型保留原始账单总额，不再捏造合成断崖附加费或分桶权重。",
    actionSummary:
      "在 `~/.config/trimto/prices.json` 补充自定义网关/合同模型单价。",
    steps: ["补充 `~/.config/trimto/prices.json` 以获得精确分桶归因"],
  },
  non_cash_subscription_usage: {
    title: "固定套餐/订阅额度调用已从现金省钱中剔除（账本健康）",
    mechanism:
      "固定订阅额度内调用的边际现金节省为 $0，不混入按量 API 现金优化池。",
    actionSummary:
      "区分订阅额度消耗与按量付费（payg）/超额账单，现金降本聚焦后者。",
    steps: ["按量付费流量继续参与成本优化计算"],
  },
  uninstrumented_callsites: {
    title: "部分 LLM 调用点缺少遥测与 `functionId` 归因（账本健康）",
    mechanism:
      "未接入定量埋点或缺少 `functionId` 的调用点会形成无法归属到业务模块的黑盒花费。",
    actionSummary:
      "为所有 LLM 调用点补齐定量 Token/Cost 埋点与 `functionId`（不落库原文）。",
    steps: [
      "为每个调用点传入 `telemetry: { functionId: '<模块.动作>' }`",
      "仅记录数值 Token 桶与 `costUsd`，避免记录敏感原文",
    ],
  },
  telemetry_strips_cost_metadata: {
    title: "遥测关闭输入/输出记录且未核实数值 usage 完整性（账本健康）",
    mechanism:
      "需确认隐私脱敏配置未顺带丢弃数值 Token 或网关成本元数据。",
    actionSummary:
      "核对数值 Token 与 `costUsd` 正常落库，保留原文脱敏配置即可。",
    steps: [
      "确认 `inputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `outputTokens` / `costUsd` 完整上报",
    ],
  },
};

export function getRootCauseCopy(rootKey: string, lang: ReportLang, fallbackTitle: string): RootCauseCopy {
  const reg = lookupRegisteredRuleCopy(rootKey, lang);
  if (reg) {
    return {
      title: reg.title,
      mechanism: reg.mechanism,
      actionSummary: reg.actionSummary,
      steps: [...reg.steps],
    };
  }
  const table = lang === "zh" ? ROOT_COPY_ZH : ROOT_COPY_EN;
  return (
    table[rootKey] ?? {
      title: fallbackTitle,
      mechanism: fallbackTitle,
      actionSummary: lang === "zh" ? "按证据定位代码热点并验证优化效果。" : "Inspect code hotspot and verify targeted fix.",
      steps: [],
    }
  );
}

export function uxLevelBadgeText(ux: UxSafetyLevel, lang: ReportLang): string {
  const zh = lang === "zh";
  if (ux === "L0") return zh ? "L0 · 零体验风险" : "L0 · ZERO UX RISK";
  if (ux === "L1") return zh ? "L1 · 架构待验" : "L1 · ARCH VERIFY";
  return zh ? "L2 · 质量敏感" : "L2 · QUALITY RISK";
}

export function evidenceBadgeText(ev: EconomicEvidenceKind, lang: ReportLang): string {
  const zh = lang === "zh";
  switch (ev) {
    case "E":
      return zh ? "确定性反事实 (E)" : "Exact (E)";
    case "S":
      return zh ? "时间线模拟 (S)" : "Timeline Sim (S)";
    case "B":
      return zh ? "配对实测 (B)" : "Bench Verified (B)";
    case "A":
      return zh ? "支出池待验 (A)" : "Spend Pool (A)";
    case "L":
      return zh ? "账本健康 (L)" : "Ledger Health";
  }
}

export function localizeFindingTitle(f: Finding, lang: ReportLang): string {
  if (lang !== "zh") return f.title;
  const t = f.title;
  let m: RegExpExecArray | null;
  if ((m = /^Cache hit rate is only ([\d.]+)% across (\d+) calls \(median ([\d.]+)k input\) with volatile prefix tokens$/.exec(t))) {
    return `${m[2]} 次调用缓存命中率仅 ${m[1]}%（中位输入 ${m[3]}k），且前缀存在动态变量`;
  }
  if ((m = /^Dynamic\/volatile variable \((.+)\) interpolated in system prompt prefix \(~([\d,]+) est\. tokens\)$/.exec(t))) {
    return `系统提示词前缀混入动态变量（${m[1]}，静态估算 ~${m[2]} Token）`;
  }
  if ((m = /^Anthropic callsite has 0% cache reads across (\d+) calls \(missing `cacheControl`\)$/.exec(t))) {
    return `Anthropic 调用点在 ${m[1]} 次请求中缓存命中率为 0%（缺少 \`cacheControl\`）`;
  }
  if ((m = /^Anthropic callsite \(~([\d,]+) prompt tok, (\d+) tool\(s\)\) omits explicit `cacheControl`$/.exec(t))) {
    return `Anthropic 调用点（~${m[1]} 提示词 Token，${m[2]} 个工具）未配置 \`cacheControl\``;
  }
  if ((m = /^Mid-run cache zeroing on ([\d,]+) step\(s\) dropped warm cache reads <20% within <5m$/.exec(t))) {
    return `运行中缓存归零：${m[1]} 个步骤在 <5 分钟内热缓存读取骤降至 <20%`;
  }
  if ((m = /^([\d.]+)% \((\d+)\/(\d+)\) of warm <5m cross-run calls missed eligible prefix cache$/.exec(t))) {
    return `同会话 <5 分钟跨轮调用中 ${m[1]}%（${m[2]}/${m[3]}）未命中合格前缀缓存`;
  }
  if ((m = /^Inner tool error storm: ([\d,]+)\/([\d,]+) tool calls failed \((.+?) at ([\d.]+)% error rate\)$/.exec(t))) {
    return `工具内部报错风暴：${m[1]}/${m[2]} 次工具调用失败（\`${m[3]}\` 失败率 ${m[4]}%）`;
  }
  if ((m = /^(\d+) exact duplicate billed request\(s\) sent with identical fingerprint within 60s$/.exec(t))) {
    return `60 秒内发现 ${m[1]} 次相同指纹的完全重复计费请求`;
  }
  if ((m = /^Cache writes consume ([\d.]+)% of spend \((\d+)% on step-0 cold history, avg ([\d.]+)k tok\/run across ([\d,]+) runs\)$/.exec(t))) {
    return `缓存写入占该模块花费 ${m[1]}%（其中 ${m[2]}% 来自第 0 步冷历史重写，${m[4]} 次运行均写 ${m[3]}k Token）`;
  }
  if ((m = /^([\d,]+) large mid-run input jump\(s\) \(≥4k tok\/step across ([\d,]+) runs\) re-read downstream$/.exec(t))) {
    return `${m[1]} 次运行中输入跃升（≥4k Token/步，涉及 ${m[2]} 次运行）在后续步骤反复重读`;
  }
  if ((m = /^(\d+) multi-step run\(s\) exceeded 12 steps or 4× growth \((\d+)% finished cleanly — review step\/subagent budget\)$/.exec(t))) {
    return `${m[1]} 次多步运行超过 12 步或 4× 增长（其中 ${m[2]}% 正常收尾 — 请审慎评估步数/子代理隔离）`;
  }
  if ((m = /^(\d+)\/(\d+) eagerly bound tools had 0 calls \(no deferred tool search\)$/.exec(t))) {
    return `全量绑定的 ${m[2]} 个工具中有 ${m[1]} 个为 0 调用（未开启延迟加载）`;
  }
  if ((m = /^(\d+) tools eagerly bound on every request without deferred loading \/ tool search$/.exec(t))) {
    return `每次请求全量注入 ${m[1]} 个工具定义（未启用延迟加载 / Tool Search）`;
  }
  if ((m = /^(\d+)% of pay-as-you-go calls \((\d+)\) ran on flagship `([^`]+)` \(median (\d+) out-tok\)$/.exec(t))) {
    return `${m[1]}% 的按量调用（${m[2]} 次）跑在旗舰模型 \`${m[3]}\`（中位输出 ${m[4]} Token）`;
  }
  if ((m = /^Flagship model `([^`]+)` hardcoded on scoped task \(`([^`]+)`\)$/.exec(t))) {
    return `边界清晰任务 \`${m[2]}\` 硬编码使用旗舰模型 \`${m[1]}\``;
  }
  if ((m = /^Reasoning\/thinking tokens are ([\d.]+)× visible output \((\d+)% of output spend\)$/.exec(t))) {
    return `思考 Token 为可见输出的 ${m[1]}×（占输出花费 ${m[2]}%）`;
  }
  if ((m = /^(\d+) model\(s\) not matched in price catalog \((.+)\) — no synthetic surcharges fabricated$/.exec(t))) {
    return `${m[1]} 个模型未匹配价目表（${m[2]}）— 保留真实账单总额且不捏造合成附加费`;
  }
  if ((m = /^Deduplicated (\d+) duplicate telemetry row\(s\) sharing identical `providerRequestId` \(prevented ledger inflation\)$/.exec(t))) {
    return `已去重 ${m[1]} 条重复上报的 \`providerRequestId\` 遥测记录（防止账单虚高）`;
  }
  if ((m = /^([\d,]+) fixed-quota subscription call\(s\) excluded from marginal cash savings$/.exec(t))) {
    return `已从现金省钱池剔除 ${m[1]} 次固定订阅额度调用（边际现金节省为 $0）`;
  }
  if ((m = /^(\d+)\/(\d+) LLM callsite\(s\) omit telemetry \/ `functionId` attribution \(dark spend\)$/.exec(t))) {
    return `${m[1]}/${m[2]} 个模型调用点未给日志打上模块名（\`functionId\`），线上花费无法自动对应到具体代码位置`;
  }
  if ((m = /^None of the (\d+) discovered LLM callsite\(s\) wire structured telemetry/.exec(t))) {
    return `已扫描到的 ${m[1]} 个模型调用点均未给日志打上模块名（\`functionId\`）`;
  }
  return t;
}

export function splitEvidenceRef(raw: string): { ref: string; detail: string } {
  const s = raw.trim();
  const m1 = /^([^\s(]+)\s*\((.+)\)$/.exec(s);
  if (m1) return { ref: m1[1], detail: m1[2].replace(/,\s+/g, " · ") };
  const m2 = /^([^\s]+)\s+(.+?)\s*\((.+)\)$/.exec(s);
  if (m2) return { ref: m2[1], detail: `${m2[2]} · ${m2[3].replace(/,\s+/g, " · ")}` };
  return { ref: s, detail: "" };
}

const UX_RANK: Record<UxSafetyLevel, number> = { L0: 0, L1: 1, L2: 2 };
const EV_RANK: Record<EconomicEvidenceKind, number> = { E: 0, B: 1, S: 2, A: 3, L: 4 };
const SEV_RANK: Record<Finding["severity"], number> = { high: 3, medium: 2, low: 1 };

export function groupFindingsByRootCause(
  findings: Finding[],
  totalSpendMicroUsd: number,
  lang: ReportLang,
): {
  allMajor: GroupedRootCause[];
  majorDirect: GroupedRootCause[];
  minorDirect: GroupedRootCause[];
  benchGroups: GroupedRootCause[];
} {
  const optimizationOnly = findings.filter((f) => !f.isLedgerHealth);
  const byRoot = new Map<string, Finding[]>();
  for (const f of optimizationOnly) {
    const key = f.rootKey;
    const list = byRoot.get(key) ?? [];
    list.push(f);
    byRoot.set(key, list);
  }

  const rawGroups: Omit<GroupedRootCause, "refNum">[] = [];
  for (const [, items] of byRoot) {
    const first = items[0];
    // Safest UX level in group determines priority (if all L2 -> L2; if any L0 -> L0)
    let bestUx: UxSafetyLevel = "L2";
    let bestEv: EconomicEvidenceKind = "L";
    let bestSev: Finding["severity"] = "low";
    let anyRequiresBench = false;
    let hasSpend = false;
    let spendSum = 0;
    let hasSav = false;
    let savLo = 0;
    let savHi = 0;
    const ruleIdSet = new Set<string>();
    const riskSet = new Set<string>();

    for (const f of items) {
      const ux = uxLevelOf(f);
      const ev = evidenceOf(f);
      if (UX_RANK[ux] < UX_RANK[bestUx]) bestUx = ux;
      if (EV_RANK[ev] < EV_RANK[bestEv]) bestEv = ev;
      if (SEV_RANK[f.severity] > SEV_RANK[bestSev]) bestSev = f.severity;
      if (f.estimatedSavings.requiresBenchVerification) anyRequiresBench = true;
      if (f.ruleId) ruleIdSet.add(f.ruleId);
      for (const r of f.qualityRisks ?? []) riskSet.add(r);

      const spendVal = f.addressableSpendMicroUsd ?? f.currentSpendMicroUsd;
      if (spendVal.kind === "known") {
        hasSpend = true;
        spendSum += spendVal.value;
      }
      if (f.estimatedSavings.microUsdRange.kind === "known") {
        hasSav = true;
        savLo += f.estimatedSavings.microUsdRange.value[0];
        savHi += f.estimatedSavings.microUsdRange.value[1];
      }
    }

    const track: "direct" | "bench" = anyRequiresBench || bestUx !== "L0" ? "bench" : "direct";
    const copy = getRootCauseCopy(first.rootKey, lang, first.title);
    const features = Array.from(new Set(items.map((i) => i.featureKey)));
    const verifyMeta = getVerificationMeta(first.rootKey, lang, bestUx, anyRequiresBench);

    rawGroups.push({
      rootKey: first.rootKey,
      uxLevel: bestUx,
      economicEvidence: bestEv,
      ruleIds: Array.from(ruleIdSet).sort(),
      track,
      verificationGate: verifyMeta.gate,
      verifyNote: verifyMeta.note,
      title: copy.title,
      mechanism: copy.mechanism,
      actionSummary: copy.actionSummary,
      steps: copy.steps,
      qualityRisks: Array.from(riskSet),
      severity: bestSev,
      features,
      totalSpendMicroUsd: hasSpend ? spendSum : null,
      savingsRangeMicroUsd: hasSav ? [savLo, savHi] : null,
      findings: items,
    });
  }

  // Strict Lexicographical Sort: UX Level (L0 -> L1 -> L2) -> Evidence (E -> B -> S -> A) -> Savings -> Spend Pool -> Severity
  const sortFn = (a: Omit<GroupedRootCause, "refNum">, b: Omit<GroupedRootCause, "refNum">) => {
    if (UX_RANK[a.uxLevel] !== UX_RANK[b.uxLevel]) return UX_RANK[a.uxLevel] - UX_RANK[b.uxLevel];
    if (EV_RANK[a.economicEvidence] !== EV_RANK[b.economicEvidence]) {
      return EV_RANK[a.economicEvidence] - EV_RANK[b.economicEvidence];
    }
    const sa = a.savingsRangeMicroUsd ? a.savingsRangeMicroUsd[1] : 0;
    const sb = b.savingsRangeMicroUsd ? b.savingsRangeMicroUsd[1] : 0;
    if (sb !== sa) return sb - sa;
    const pa = a.totalSpendMicroUsd ?? 0;
    const pb = b.totalSpendMicroUsd ?? 0;
    if (pb !== pa) return pb - pa;
    if (SEV_RANK[b.severity] !== SEV_RANK[a.severity]) return SEV_RANK[b.severity] - SEV_RANK[a.severity];
    return a.rootKey.localeCompare(b.rootKey);
  };

  const sortedAll = rawGroups.sort(sortFn);
  const majorRaw: Omit<GroupedRootCause, "refNum">[] = [];
  const minorRaw: Omit<GroupedRootCause, "refNum">[] = [];

  for (const g of sortedAll) {
    const maxSav = g.savingsRangeMicroUsd ? g.savingsRangeMicroUsd[1] : 0;
    const isMinor =
      g.uxLevel !== "L0" &&
      totalSpendMicroUsd > 0 &&
      g.totalSpendMicroUsd !== null &&
      g.totalSpendMicroUsd < 15_000_000 &&
      maxSav < totalSpendMicroUsd * 0.01 &&
      g.severity !== "high";
    if (isMinor) minorRaw.push(g);
    else majorRaw.push(g);
  }

  let seq = 1;
  const allMajor: GroupedRootCause[] = majorRaw.map((g) => ({ ...g, refNum: `3.${seq++}` }));
  const majorDirect: GroupedRootCause[] = allMajor.filter((g) => g.track === "direct");
  const benchGroups: GroupedRootCause[] = allMajor.filter((g) => g.track === "bench");
  const minorDirect: GroupedRootCause[] = minorRaw.map((g) => ({ ...g, refNum: "Minor" }));

  return { allMajor, majorDirect, minorDirect, benchGroups };
}

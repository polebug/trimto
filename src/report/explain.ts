import type { Finding } from "../core/types.js";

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
  readonly track: "direct" | "bench";
  readonly verificationGate: VerificationGate;
  readonly verifyNote: string;
  readonly title: string;
  readonly mechanism: string;
  readonly actionSummary: string;
  readonly steps: string[];
  readonly severity: Finding["severity"];
  readonly features: string[];
  readonly totalSpendMicroUsd: number | null;
  readonly savingsRangeMicroUsd: [number, number] | null;
  readonly findings: Finding[];
}

const INFRA_ROOT_KEYS = new Set<string>([
  "missing_anthropic_cache_control",
  "cache_ttl_1h_overpay",
  "retry_amplification",
  "priority_tier_surcharge",
  "uninstrumented_callsites",
  "telemetry_strips_cost_metadata",
]);

const VERIFY_NOTES_EN: Record<string, string> = {
  cache_write_cost_dominance:
    "Replay-verify that compacting history does not drop multi-turn context or trigger user follow-ups that erase savings.",
  oversized_tool_output:
    "Replay-verify that field projection/truncation keeps every field the model needs so it does not re-call tools in a loop.",
  unbounded_agent_loop:
    "Replay-verify on complex multi-step tasks that tightening step/budget caps does not drop completion rate.",
  long_context_pricing_cliff:
    "Replay-verify that proactive context trimming preserves cache prefixes (avoiding 0.1× read → 1.25× write regression) and accuracy.",
  volatile_prefix_cache_killer:
    "Verify after moving dynamic fields to the tail that cache_read hit rate rises and instruction adherence stays flat.",
  sliding_window_prefix_bust:
    "Replay-verify that milestone compaction holds memory recall while raising cache hit rate.",
  eager_tool_schema_bloat:
    "Replay-verify that deferred Tool Search still discovers required tools without adding extra search turns.",
  oversized_static_prompt:
    "Replay-verify via trimto bench that moving reference sections out of system instructions does not regress edge-case rules.",
  flagship_model_overprovisioning:
    "Verify via trimto bench on real cases that the cheaper tier holds critical pass rate AND does not take extra steps that erase savings.",
  excessive_reasoning_budget:
    "Verify via trimto bench that lowering reasoning effort actually lowers billed cost (not ignored by gateway or offset by extra turns) with 0 critical drops.",
  unbatched_loop_llm_calls:
    "Verify via trimto bench that batching items preserves per-item accuracy and JSON schema validity.",
  output_length_truncation:
    "Replay-verify that concise output rules eliminate length_limit errors without dropping required output fields.",
  server_tool_fees:
    "Verify that cached search TTL stays fresh enough for user queries while cutting live search calls.",
  missing_anthropic_cache_control:
    "No prompt text change — confirm cache_read_input_tokens rises in telemetry after deploy.",
  cache_ttl_1h_overpay:
    "No behavior change — confirm cache_write cost drops and cache hit rate remains stable after switching to 5m TTL.",
  retry_amplification:
    "No prompt change — verify unit/integration tests for transient 429/5xx handling and fast-fail on schema errors.",
  priority_tier_surcharge:
    "No quality change — verify background job latency SLA remains within acceptable window.",
  uninstrumented_callsites:
    "Pure observability plumbing — zero model behavior change; verify usage rows appear with expected functionId.",
  telemetry_strips_cost_metadata:
    "Pure telemetry plumbing — verify cost_usd and cache write tokens populate without storing raw prompts.",
};

const VERIFY_NOTES_ZH: Record<string, string> = {
  cache_write_cost_dominance:
    "需通过回放/灰度验证：历史摘要压缩不会丢失多轮关键记忆，也不会引发用户反复追问抵消省钱效果。",
  oversized_tool_output:
    "需通过回放验证：截断/字段裁剪未误删决策所需字段，不会导致模型反复重调工具反而增加费用。",
  unbounded_agent_loop:
    "需在复杂多步用例上回放验证：收紧步数与预算上限后，正常复杂任务的完成率不下滑。",
  long_context_pricing_cliff:
    "需通过回放验证：前置上下文裁剪不会破坏已有缓存前缀（防止 0.1× 读退化为 1.25× 写），且不丢关键细节。",
  volatile_prefix_cache_killer:
    "需在灰度/回放验证：把动态变量移至末尾后缓存命中率真实上升，且指令遵循度无波动。",
  sliding_window_prefix_bust:
    "需通过回放验证：改为阶段性摘要归档后多轮记忆不退化且缓存命中率提升。",
  eager_tool_schema_bloat:
    "需通过回放验证：改为延迟工具检索（Tool Search）后仍能准确召回目标工具，且不明显增加额外调用步数。",
  oversized_static_prompt:
    "需用 trimto bench 验证：将低频段落拆出系统提示词后，边界规则遵循度 0 退化。",
  flagship_model_overprovisioning:
    "必须用 trimto bench 实测：降档模型在核心用例上 0 退化，且单次通过总费用（含步数）确实下降。",
  excessive_reasoning_budget:
    "必须用 trimto bench 实测：降低思考预算在当前网关确实降低实付费用（不因兜底或多走步数反增），且核心质量不掉。",
  unbatched_loop_llm_calls:
    "需用 trimto bench 验证：合批处理不稀释单条准确率，输出 Schema 校验 100% 通过。",
  output_length_truncation:
    "需通过回放验证：收紧输出格式后消除截断重试，且不缺失业务必需字段。",
  server_tool_fees:
    "需验证搜索缓存 TTL 在满足时效前提下确实降低外部搜索次数。",
  missing_anthropic_cache_control:
    "纯缓存断点配置（不改提示词正文），上线后核对 cache_read_input_tokens 上升即可。",
  cache_ttl_1h_overpay:
    "不改模型行为，切换 5m TTL 后核对缓存写入花费下降且命中率未明显下滑即可。",
  retry_amplification:
    "纯重试链路收敛（不改模型提示词），跑单测确认瞬态 429/5xx 正常重试、Schema 错误立即中止。",
  priority_tier_surcharge:
    "不改输出质量，核对离线任务耗时仍在 SLA 内即可。",
  uninstrumented_callsites:
    "纯可观测性基建（零行为变更），上线后确认新埋点正常写入 functionId 与 Token 数值。",
  telemetry_strips_cost_metadata:
    "纯遥测透传修复（零行为变更），确认 cost_usd 与缓存写入字段正常回填且不落库原文。",
};

export function getVerificationMeta(rootKey: string, lang: ReportLang): { gate: VerificationGate; note: string } {
  const gate: VerificationGate = INFRA_ROOT_KEYS.has(rootKey) ? "infra" : "replay_required";
  const table = lang === "zh" ? VERIFY_NOTES_ZH : VERIFY_NOTES_EN;
  const note =
    table[rootKey] ??
    (lang === "zh"
      ? "上线前建议通过 trimto bench 或小流量灰度验证真实省钱且质量无下滑。"
      : "Verify real cost savings and zero quality regression via trimto bench or canary before full rollout.");
  return { gate, note };
}

const ROOT_COPY_EN: Record<string, RootCauseCopy> = {
  volatile_prefix_cache_killer: {
    title: "Volatile Variables in System Prompt Prefix Breaking Prompt Cache",
    mechanism:
      "Prompt caching requires a byte-identical prefix. Interpolating timestamps, UUIDs, or per-tenant IDs near the top of system instructions invalidates cache hits on every call.",
    actionSummary:
      "Pin static instructions and schemas at the top; move timestamps, UUIDs, and tenant IDs to the tail or user turn.",
    steps: [
      "Keep static rules, role instructions, and output schemas verbatim at the top of `system` / `instructions`",
      "Move per-request metadata (date, tenant/user/store IDs, dynamic state) to the end or into the `user` message",
      "Verify `cache_read_input_tokens` rises to ≥75% on repeated calls after deploy",
    ],
  },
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
  cache_ttl_1h_overpay: {
    title: "1-Hour Cache Write TTL Paid on Short-Lived Runs",
    mechanism:
      "1h ephemeral cache writes bill at 2.0× base input vs. 1.25× for 5m TTL—wasting 37.5% of write cost on single-turn or sub-5m runs.",
    actionSummary:
      "Switch short-lived and single-turn workflows to default 5m TTL; reserve 1h TTL strictly for long interactive sessions.",
    steps: [
      "Set ephemeral cache TTL to 5m for runs finishing within 5 minutes",
      "Keep 1h TTL only on interactive threads with multi-minute user think pauses",
    ],
  },
  cache_write_cost_dominance: {
    title: "Cold History Rewrites Driving Cache-Write Cost Dominance (>35% of Spend)",
    mechanism:
      "Cache-write tokens cost 12.5× more than cache-read tokens (1.25× vs. 0.10× base input). Even with 80–90% token cache-hit rates, rewriting 10k–40k history tokens on step-0 of every run (after 5m TTL expiry or sliding-window shifts) dominates total spend.",
    actionSummary:
      "Compact old history into a concise rolling summary, keep message window boundaries stable, and avoid rewriting large volatile history on short 1–2 step runs.",
    steps: [
      "Summarize older turns into a compact rolling state instead of re-sending 15k–40k cold history tokens after 5m TTL expiry",
      "Replace per-turn sliding-window front truncation with coarse milestone compaction so active threads preserve prefix cache hits",
      "Check inter-run session gaps: selectively test 1h TTL if users return within 5–60 min, or skip history cache breakpoints on single-step cold runs",
    ],
  },
  sliding_window_prefix_bust: {
    title: "Per-Turn History Front-Slicing Mutating Cached Prefix",
    mechanism:
      "Dropping oldest messages via `slice(-N)` or `shift()` shifts the entire prompt prefix every turn, invalidating downstream cache hits.",
    actionSummary:
      "Pin static system + tool prefix behind a cache breakpoint and summarize history at coarse milestones instead of slicing every turn.",
    steps: [
      "Keep the static prefix immutable before the first cache breakpoint",
      "Replace per-turn `slice(-N)` with milestone summary compaction every 10–20 turns",
    ],
  },
  unbounded_agent_loop: {
    title: "Multi-Step Agent Loops Running Without Tight Step or Budget Caps",
    mechanism:
      "Every extra step in a multi-step agent loop replays the entire accumulated conversation and tool history, compounding cost quadratically.",
    actionSummary:
      "Cap `maxSteps` / `stopWhen` to realistic p95 bounds, add a per-run token/USD circuit breaker, and isolate exploratory loops.",
    steps: [
      "Lower `maxSteps` / `stopWhen` to realistic p95 bounds (e.g. 10–20 steps) and enforce a cumulative token/USD stop",
      "Abort or escalate early when identical tool calls repeat without state progress",
      "Offload broad exploratory searches to isolated read-only subagents that return concise summaries",
    ],
  },
  oversized_tool_output: {
    title: "Oversized Tool Outputs (≥12 KB) Re-Read Across Downstream Steps",
    mechanism:
      "Large raw JSON, HTML, SQL rows, or file dumps returned by tools remain in message history and are re-read on every subsequent step.",
    actionSummary:
      "Project only required fields, cap tool return payloads (~4 KB) with pagination, or process raw blobs inside sandbox/Code Mode scripts.",
    steps: [
      "Filter and project tool results (`toModelOutput`) to essential fields before returning to the model",
      "Truncate raw files, logs, or `JSON.stringify(...)` payloads above ~4 KB with total-count/pagination hints",
      "Use Code Mode or sandbox scripts for multi-row data processing so raw records stay out of LLM context",
    ],
  },
  eager_tool_schema_bloat: {
    title: "Large Toolsets Eagerly Bound on Every Request Without Deferred Loading",
    mechanism:
      "Injecting dozens of full JSON/Zod tool definitions on every turn inflates baseline input tokens even when most tools are rarely called.",
    actionSummary:
      "Move secondary tools behind deferred Tool Search (`toolSearch` / `defer_loading`) or Code Mode, and remove 0-call tools.",
    steps: [
      "Bind only core high-frequency tools eagerly; defer remaining tools behind `find_tools` / `toolSearch()`",
      "Drop tools with 0 calls in the observation window from this workflow",
      "Trim verbose Zod `.describe()` text on remaining eager schemas",
    ],
  },
  oversized_static_prompt: {
    title: "Large Sections Always Loaded in Static System Instructions",
    mechanism:
      "Oversized static prompts (≥14 KB) or duplicated blocks add fixed input overhead on every call.",
    actionSummary:
      "Deduplicate repeated text and offload rare workflow sections into on-demand skills, verifying zero regressions on `trimto bench`.",
    steps: [
      "Check ROI vs. total spend first—skip trimming small prompts representing <1% of spend",
      "Move rarely triggered guides into on-demand skills or RAG lookups",
      "Validate rule adherence on representative + edge cases with `trimto bench`",
    ],
  },
  flagship_model_overprovisioning: {
    title: "High-Volume Tasks Routed Primarily to Flagship Models (Unverified Tiering)",
    mechanism:
      "Routing high-volume or scoped tasks primarily to flagship models pays 2×–15× higher unit rates; verify on real replay traffic before shifting routing defaults.",
    actionSummary:
      "Run `trimto bench` on real replay cases comparing current flagship vs. a mid/light-tier model before changing defaults.",
    steps: [
      "Collect 10–30 representative + critical edge-case replay inputs into `.trimto/cases.jsonl`",
      "Run `trimto bench` comparing pass rate, latency, and Cost per Passed Case against a mid/light-tier model",
      "Promote the cheaper tier only if verdict is `IMPROVED` with zero critical-case regressions",
    ],
  },
  excessive_reasoning_budget: {
    title: "High Reasoning Budget Enabled on Routine or Multi-Step Tool Turns",
    mechanism:
      "High reasoning effort bills hidden thinking tokens at full output rates on every turn—including routine tool-glue steps.",
    actionSummary:
      "Benchmark lowering `reasoning` / `thinking` budget to `medium` or `low` via `trimto bench`.",
    steps: [
      "Compare `reasoning: 'medium'` and `'low'` vs. `'high'` on real replay cases with `trimto bench`",
      "Reserve high reasoning strictly for complex planning turns rather than routine tool formatting",
    ],
  },
  retry_amplification: {
    title: "Nested Retry Loops & Failed-Call Storms Multiplying Token Spend",
    mechanism:
      "Stacking a manual retry loop on top of SDK `maxRetries`, or retrying terminal schema/content errors identically, multiplies wasted tokens.",
    actionSummary:
      "Consolidate retries into one layer and fail fast on non-transient schema or content-filter errors.",
    steps: [
      "Remove outer `for`-loop retries where SDK `maxRetries` already handles 429/5xx (or set `maxRetries: 0` inside custom loops)",
      "Abort immediately on terminal schema-validation or content-filter errors instead of resending identical prompts",
    ],
  },
  unbatched_loop_llm_calls: {
    title: "Per-Item LLM Calls Inside Loops Without Chunking or Batching",
    mechanism:
      "Calling an LLM once per array item repeats the full system prompt and per-call overhead N times instead of amortizing across batches.",
    actionSummary:
      "Group items into bounded batches (5–20 items or ≤8 KB/call) and verify per-item accuracy via `trimto bench`.",
    steps: [
      "Split input arrays into bounded chunks (e.g., ≤8 KB chars per call) returning an array keyed by item ID",
      "Resolve deterministic items via rules/lookup before invoking the LLM",
      "Verify batch size does not dilute accuracy with `trimto bench`",
    ],
  },
  output_length_truncation: {
    title: "Calls Hitting `length_limit` Truncation and Producing Unusable Output",
    mechanism:
      "Hitting `max_tokens` mid-JSON discards the generation and triggers full-cost retries.",
    actionSummary:
      "Tighten output verbosity and chunk oversized inputs so generations complete cleanly below output caps.",
    steps: [
      "Instruct concise JSON without prose commentary and set a calibrated `maxOutputTokens`",
      "Chunk oversized inputs so expected output fits safely inside the model output limit",
    ],
  },
  long_context_pricing_cliff: {
    title: "Requests Crossing Vendor Long-Context Pricing Cliffs (>200k / >272k)",
    mechanism:
      "Crossing a provider's long-context threshold doubles the unit rate across the entire prompt, not just the excess tokens.",
    actionSummary:
      "Compact or trim context below ~160k–180k tokens so runs stay in standard pricing tiers.",
    steps: [
      "Add an application-level compaction/trim trigger at ~160k–180k input tokens",
      "Replace full document stuffing with indexed retrieval",
    ],
  },
  priority_tier_surcharge: {
    title: "Priority-Tier Surcharge Paid on Non-Interactive Workloads",
    mechanism:
      "Priority inference adds a +50% surcharge, whereas async/offline jobs qualify for standard rates or Batch API (-50%).",
    actionSummary:
      "Move background and offline jobs off priority tier onto standard or Batch API.",
    steps: [
      "Reserve `priority` tier strictly for user-facing latency SLAs",
      "Route nightly/async jobs to provider Batch API for an automatic 50% discount",
    ],
  },
  server_tool_fees: {
    title: "Repeated Server-Side Web-Search Fees Without Application Caching",
    mechanism:
      "Per-call server-side web search fees accumulate rapidly when repeated queries hit live search without local caching.",
    actionSummary:
      "Cache search results in KV/Redis and prefer local knowledge lookups when sufficient.",
    steps: [
      "Cache identical/normalized search queries in Redis/KV with a TTL",
      "Disable server web search on workflows that only need internal docs or DB records",
    ],
  },
  uninstrumented_callsites: {
    title: "LLM Callsites Missing Telemetry / `functionId` Cost Attribution",
    mechanism:
      "Callsites without structured telemetry or `functionId` create unattributed dark spend on vendor invoices.",
    actionSummary:
      "Wire quantitative usage telemetry (`functionId`, `modelId`, token buckets, `costUsd`) into every LLM callsite.",
    steps: [
      "Pass `telemetry: { functionId: '<feature.op>' }` (or your usage recorder) to every LLM callsite",
      "Log quantitative token buckets (`input`, `cacheRead`, `cacheWrite`, `output`, `reasoning`) without storing raw PII prompts",
    ],
  },
  telemetry_strips_cost_metadata: {
    title: "Telemetry Config Strips Provider Cost & Cache Metadata",
    mechanism:
      "Disabling `recordInputs` / `recordOutputs` in SDK telemetry can strip gateway `cost` and cache-creation metadata.",
    actionSummary:
      "Keep SDK metadata propagation intact and strip raw prompt text inside your quantitative recorder.",
    steps: [
      "Leave `recordInputs` / `recordOutputs` at defaults so `providerMetadata` reaches your integration",
      "Persist only numeric token/cost metrics in your usage sink",
    ],
  },
};

const ROOT_COPY_ZH: Record<string, RootCauseCopy> = {
  volatile_prefix_cache_killer: {
    title: "系统提示词头部混入动态变量导致 Prompt 缓存失效",
    mechanism:
      "Prompt 缓存要求前缀逐字节一致。把时间戳、UUID 或租户/用户 ID 插在系统提示词前部，会导致每次请求都无法命中缓存、按全价 Input 计费。",
    actionSummary:
      "把所有固定规则和 Schema 放在系统提示词最前面，将时间、租户 ID 等动态信息移到提示词末尾或用户消息中。",
    steps: [
      "将固定指令、角色规则和输出 Schema 原样置顶在 `system` / `instructions` 最前部",
      "把每次请求变化的字段（日期、租户/店铺/用户 ID、实时状态）移到末尾或 `user` 消息中",
      "上线后复查 `cache_read_input_tokens` 命中率（高频重复接口目标 ≥75%）",
    ],
  },
  missing_anthropic_cache_control: {
    title: "大段 Anthropic 静态提示词/工具未配置显式缓存断点",
    mechanism:
      "Anthropic 模型需要显式标记 `cacheControl: { type: 'ephemeral' }` 才会缓存静态系统提示词和工具定义，缺省配置会导致每次全价计费。",
    actionSummary:
      "在静态 system 块和最后一个工具定义上添加 `cacheControl: { type: 'ephemeral' }` 缓存断点。",
    steps: [
      "为静态系统提示词与工具列表加上 `providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } }`",
      "确认静态前缀达到 Anthropic 最小缓存门槛（按模型为 1,024–4,096 Token）",
    ],
  },
  cache_ttl_1h_overpay: {
    title: "短生命周期/单轮调用误用 1 小时高价缓存写入 TTL",
    mechanism:
      "1 小时缓存写入单价是基础输入的 2.0×（5 分钟 TTL 仅 1.25×），在单轮或 5 分钟内结束的调用上开 1h TTL 会白付 37.5% 写入溢价。",
    actionSummary:
      "将单轮与短时业务切回默认 5m TTL，仅在长停顿多轮交互会话上使用 1h TTL。",
    steps: [
      "对 5 分钟内跑完的任务将缓存 TTL 切回默认 5m",
      "仅在用户思考间隔超过 5 分钟的多轮交互对话中保留 1h TTL",
    ],
  },
  cache_write_cost_dominance: {
    title: "冷历史反复触发高价缓存写入（Cache Write 占账单主头）",
    mechanism:
      "缓存写入单价是缓存读取的 12.5×（1.25× vs 0.10× 输入单价）。即便静态前缀命中率高达 85%–90%，只要每次运行第 0 步因 5 分钟 TTL 过期或滑窗偏移重写 10k–40k 对话历史，缓存写入就会吃掉整张账单的一半以上。",
    actionSummary:
      "将长对话历史压缩为精简滚动摘要、避免每轮滑动裁切头部消息，并对短步数冷启动请求评估是否减少无效缓存写入。",
    steps: [
      "把旧轮次历史定期压缩为精简摘要，避免 5m TTL 过期后每次重放 15k–40k 冷历史按 1.25× 写入计费",
      "避免每轮滑动裁掉最早消息导致前缀偏移，改为每隔固定里程碑成批归档",
      "统计同一会话相邻运行间隔：5–60 分钟复访高的业务可针对性评估 1h TTL，超过 1 小时且平均仅 1–2 步的冷启动避免给动态历史加缓存断点",
    ],
  },
  sliding_window_prefix_bust: {
    title: "每轮截断历史消息头部导致缓存前缀失效",
    mechanism:
      "每轮用 `slice(-N)` 或 `shift()` 丢掉最早消息会让整段前缀整体偏移，导致后续轮次完全无法命中缓存。",
    actionSummary:
      "固定系统提示词与工具前缀，改为每隔 10–20 轮做阶段性摘要压缩，而非每轮切片。",
    steps: [
      "保持第一个缓存断点之前的系统提示词与工具定义完全不变",
      "将每轮 `slice(-N)` 替换为按阶段触发的历史摘要压缩",
    ],
  },
  unbounded_agent_loop: {
    title: "多步 Agent 循环缺少严格步数/预算上限导致上下文滚雪球",
    mechanism:
      "多步 Agent 每多跑一步就会重放整段历史上下文与工具输出，步数上限过高或缺失会让长尾异常调用按平方级放大成本。",
    actionSummary:
      "收紧 `maxSteps` / `stopWhen` 到真实 p95 上界，叠加单次运行 Token/金额熔断，并把大范围探索隔离子任务化。",
    steps: [
      "将 `maxSteps` / `stopWhen` 收紧至业务真实 p95 上界（如 10–20 步），叠加累计 Token/金额硬熔断",
      "同一工具连续重复调用且无状态推进时提前中止或降级",
      "把大范围代码/数据检索下放给只读子代理，仅向主上下文返回精简摘要",
    ],
  },
  oversized_tool_output: {
    title: "工具返回超大原始数据（≥12 KB）在后续步骤被反复重读",
    mechanism:
      "工具返回的原始 JSON、HTML、数据库全行或大文件内容会留在对话历史里，在后续每一步调用中被重复计费读取。",
    actionSummary:
      "在工具出口做字段投影与 ~4 KB 截断分页，或通过 Code Mode / 沙箱脚本处理大结果只向模型返回摘要。",
    steps: [
      "在 `toModelOutput` 或工具出口做字段裁剪，只保留模型决策必需字段",
      "对原始文件、日志和 `JSON.stringify(...)` 超过 ~4 KB 的内容做截断并附带总数/分页提示",
      "多表聚合或大文件分析改走 Code Mode / 沙箱脚本，避免原始数据进入 LLM 上下文",
    ],
  },
  eager_tool_schema_bloat: {
    title: "全量注入大量工具 Schema 且未启用按需延迟加载",
    mechanism:
      "每次请求全量附带几十个工具的 JSON/Zod 定义会抬高每轮基线输入，而线上多数工具在该业务入口极少或从未被调用。",
    actionSummary:
      "将低频工具改为延迟检索（`toolSearch` / `defer_loading`）或 Code Mode，并移除该入口 0 调用工具。",
    steps: [
      "仅保留高频核心工具全量注入，其余工具标记延迟加载并通过 `find_tools` / `toolSearch()` 按需发现",
      "从当前业务入口移除统计周期内 0 调用的冗余工具",
      "精简保留工具里过长的 Zod `.describe()` 描述文案",
    ],
  },
  oversized_static_prompt: {
    title: "静态系统提示词体积过大或存在重复段落",
    mechanism:
      "超过 ~14 KB 或含重复段落的系统提示词会在每次调用产生固定输入开销。",
    actionSummary:
      "清理重复段落并将低频流程拆分为按需 Skill，改造后通过 `trimto bench` 回归验收。",
    steps: [
      "先对照总账单看占比（若不到 1% 暂不必折腾）",
      "把低频分支流程迁到按需加载的 Skill 或知识库检索中",
      "用 `trimto bench` 在常规样本和边界样本上验证规则遵循度无下降",
    ],
  },
  flagship_model_overprovisioning: {
    title: "高频任务主力路由最贵旗舰模型（可评估分级降档）",
    mechanism:
      "将高频或边界清晰的常规任务主力打到最贵旗舰模型会多付 2×–15× 单价；但降档前必须用真实回放样本实测，防止弱模型返工更贵。",
    actionSummary:
      "用真实业务回放样本运行 `trimto bench` 对比当前旗舰模型与中/轻档模型，确认零核心回归后再切默认路由。",
    steps: [
      "整理 10–30 条含核心边界用例的真实脱敏样本写入 `.trimto/cases.jsonl`",
      "运行 `trimto bench` 对比通过率、p50 延迟与「单次通过成本（Cost / Pass）」",
      "仅在结论为 `IMPROVED` 且核心用例 0 退化时再切换线上默认模型",
    ],
  },
  excessive_reasoning_budget: {
    title: "常规或多步工具衔接轮次开启过高思考预算（Reasoning）",
    mechanism:
      "高档思考预算会在每一轮（含简单工具调用衔接步骤）按高价 Output 单价产生大量隐藏思考 Token。",
    actionSummary:
      "通过 `trimto bench` 对比将思考预算降到 `medium` 或 `low` 后的通过率与成本。",
    steps: [
      "用 `trimto bench` 对同一组真实样本对比 `reasoning: 'medium'` / `'low'` 与 `'high'`",
      "仅在复杂规划或架构推理节点保留高档思考预算，常规工具衔接轮次降档",
    ],
  },
  retry_amplification: {
    title: "嵌套重试循环与报错风暴放大无效调用成本",
    mechanism:
      "在 SDK 自带 `maxRetries` 外再套手写 `for` 重试，或对 Schema 失败/内容拦截等确定性错误盲目重试，会成倍放大无效消耗。",
    actionSummary:
      "统一收敛到单层重试机制，对 Schema 校验失败和内容拦截等非瞬态错误立即快速失败。",
    steps: [
      "去掉外层手写 `for` 重试（交给 SDK `maxRetries` 处理 429/5xx），或在自定义循环内显式设 `maxRetries: 0`",
      "区分瞬态网络错误与确定性 Schema/内容拦截错误，后者立即中止避免原样重发",
    ],
  },
  unbatched_loop_llm_calls: {
    title: "循环内逐条调用 LLM 未做分块合批",
    mechanism:
      "在循环中逐条调模型会把系统提示词和请求开销重复支付 N 次，而分块合批可显著摊薄固定前缀成本。",
    actionSummary:
      "按字符/条数上限（每批 5–20 条或 ≤8 KB）合批请求，并通过 `trimto bench` 验证逐条准确率不降。",
    steps: [
      "按字符/条数上界分块合批（如每批 ≤8 KB），要求模型返回带 `id` 的结果数组",
      "能用正则或本地查表确定的条目在调模型前先过滤",
      "用 `trimto bench` 验证合批后的逐条准确率没有因注意力稀释而下滑",
    ],
  },
  output_length_truncation: {
    title: "输出触发 `length_limit` 截断导致整次生成作废",
    mechanism:
      "生成到一半撞上 `max_tokens` 上限会导致 JSON 截断无法解析，往往引发整轮高价重试。",
    actionSummary:
      "精简输出格式要求、剔除冗余解释文字，并对超长输入分块以保证输出完整落盘。",
    steps: [
      "明确要求仅输出紧凑 JSON 不附带解释，并校准 `maxOutputTokens` 上限",
      "对超大输入做分块拆单，避免单次输出逼近模型上限",
    ],
  },
  long_context_pricing_cliff: {
    title: "请求跨过长上下文价格断崖（>200k / >272k 触发 2× 费率）",
    mechanism:
      "跨过厂商长上下文阈值（Anthropic/Gemini 200k，OpenAI 272k）后整段输入按 2× 单价计费。",
    actionSummary:
      "在输入接近 160k–180k Token 前主动触发压缩或检索裁剪，避免跨入 2× 断崖档。",
    steps: [
      "在应用层设置 160k–180k Token 的自动压缩或上下文裁剪阈值",
      "将整篇文档硬塞替换为按需片段检索",
    ],
  },
  priority_tier_surcharge: {
    title: "非实时任务使用高价优先通道（Priority +50%）",
    mechanism:
      "优先通道加收 50% 溢价，而离线批处理/后台任务可走标准通道或异步 Batch API（立省 50%）。",
    actionSummary:
      "将后台与离线任务迁出优先通道，改为标准通道或异步 Batch API。",
    steps: [
      "仅在用户前台交互低延迟 SLA 场景使用 `priority` 通道",
      "夜间汇总、批量打标等离线作业迁移至厂商 Batch API 直接半价",
    ],
  },
  server_tool_fees: {
    title: "高频重复触发服务端联网搜索产生附加调用费",
    mechanism:
      "相同或高度相似查询反复触发服务端联网搜索，会持续累积按次计费的工具附加费。",
    actionSummary:
      "在应用层（Redis/KV）对搜索结果做 TTL 缓存，能查本地知识库的问题优先本地命中。",
    steps: [
      "对归一化后的高频搜索词在 Redis/KV 层做 TTL 结果缓存",
      "仅需内部文档或数据库数据的业务关闭服务端联网搜索开关",
    ],
  },
  uninstrumented_callsites: {
    title: "部分 LLM 调用点缺少遥测与 `functionId` 归因（黑盒费用）",
    mechanism:
      "代码中部分调用点未接入统一 usage 埋点或未标记 `functionId`，导致账单出现无法归属到业务功能的黑盒花费。",
    actionSummary:
      "为所有 LLM 调用点统一补齐 `functionId` 与定量 Token/Cost 埋点（不存用户原文）。",
    steps: [
      "为每个未埋点调用补上 `telemetry: { functionId: '<模块.动作>' }` 或统一 usage 记录器",
      "落库定量字段（`input` / `cacheRead` / `cacheWrite` / `output` / `reasoning` / `costUsd`），不存敏感原文",
    ],
  },
  telemetry_strips_cost_metadata: {
    title: "遥测配置关闭输入/输出记录导致网关成本元数据丢失",
    mechanism:
      "在 SDK 遥测中直接设 `recordInputs/recordOutputs: false` 可能顺带裁掉 `providerMetadata` 中的网关成本与缓存写入明细。",
    actionSummary:
      "保持 SDK 元数据透传完整，在定量 usage 落库前过滤掉原文内容即可。",
    steps: [
      "保持 SDK `recordInputs` / `recordOutputs` 默认值，确保 `providerMetadata` 正常透传",
      "在自定义 usage recorder 落库前仅提取数值指标，丢弃消息正文",
    ],
  },
};

export function getRootCauseCopy(rootKey: string, lang: ReportLang, fallbackTitle: string): RootCauseCopy {
  const table = lang === "zh" ? ROOT_COPY_ZH : ROOT_COPY_EN;
  return (
    table[rootKey] ?? {
      title: fallbackTitle,
      mechanism: fallbackTitle,
      actionSummary: lang === "zh" ? "按证据定位代码热点并优化。" : "Inspect code hotspot and apply targeted fix.",
      steps: [],
    }
  );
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
  if ((m = /^(\d+) short-lived run\(s\) paid 1h cache-write TTL \(2\.0×\) instead of 5m TTL \(1\.25×\)$/.exec(t))) {
    return `${m[1]} 次短时调用按 1h 缓存写入（2.0×）计费而非 5m（1.25×）`;
  }
  if ((m = /^Cache writes consume ([\d.]+)% of spend \((\d+)% on step-0 cold history, avg ([\d.]+)k tok\/run across ([\d,]+) runs, avg ([\d.]+) steps\/run\)$/.exec(t))) {
    return `缓存写入占该模块花费 ${m[1]}%（其中 ${m[2]}% 来自第 0 步冷历史重写，${m[4]} 次运行平均每次写 ${m[3]}k Token、均长 ${m[5]} 步）`;
  }
  if ((m = /^([\d,]+) mid-run tool output spike\(s\) \(≥4k tok\/step across ([\d,]+) runs\) written & re-read downstream$/.exec(t))) {
    return `${m[1]} 次工具单步大输出（≥4k Token/步，涉及 ${m[2]} 次运行）被写入并在后续步骤反复重读`;
  }
  if ((m = /^(\d+) multi-step run\(s\) grew ≥4× or exceeded 12 steps \(compounding context replay\)$/.exec(t))) {
    return `${m[1]} 次多步运行超过 12 步或上下文膨胀 ≥4×`;
  }
  if ((m = /^High agent step cap \((\d+) steps\) without per-run token\/USD budget stop$/.exec(t))) {
    return `Agent 步数上限偏高（${m[1]} 步）且缺少单次运行金额/Token 熔断`;
  }
  if (/^Multi-step tool callsite omits an explicit step limit/.test(t)) {
    return "多步工具调用点未设置显式步数上限（`maxSteps` / `stopWhen`）";
  }
  if ((m = /^(\d+) oversized tool payload\(s\) \(≥12 KB\) re-read across downstream agent steps$/.exec(t))) {
    return `${m[1]} 次超大工具输出（≥12 KB）在后续步骤被反复重读`;
  }
  if (/^Raw `JSON\.stringify\(\.\.\.\)` payload passed into prompt/.test(t)) {
    return "将未截断/未投影的原始 `JSON.stringify(...)` 直接塞入提示词";
  }
  if ((m = /^(\d+) tool handler\(s\) return raw unbounded HTTP\/file\/SQL payloads without truncation$/.exec(t))) {
    return `${m[1]} 个工具处理器直接返回未截断的原始 HTTP/文件/SQL 数据`;
  }
  if ((m = /^(\d+)\/(\d+) eagerly bound tools had 0 calls \(no deferred tool search\)$/.exec(t))) {
    return `全量绑定的 ${m[2]} 个工具中有 ${m[1]} 个为 0 调用（未开启延迟加载）`;
  }
  if ((m = /^(\d+) tools eagerly bound on every request without deferred loading \/ tool search$/.exec(t))) {
    return `每次请求全量注入 ${m[1]} 个工具定义（未启用延迟加载 / Tool Search）`;
  }
  if ((m = /^(\d+)% of calls \((\d+)\) ran on flagship `([^`]+)` \(median (\d+) out-tok\)$/.exec(t))) {
    return `${m[1]}% 的调用（${m[2]} 次）跑在旗舰模型 \`${m[3]}\`（中位输出 ${m[4]} Token）`;
  }
  if ((m = /^Flagship model `([^`]+)` hardcoded on scoped task \(`([^`]+)`\)$/.exec(t))) {
    return `边界清晰任务 \`${m[2]}\` 硬编码使用旗舰模型 \`${m[1]}\``;
  }
  if ((m = /^Reasoning tokens are ([\d.]+)× visible output \((\d+)% of output spend\)$/.exec(t))) {
    return `思考 Token 为可见输出的 ${m[1]}×（占输出花费 ${m[2]}%）`;
  }
  if ((m = /^High reasoning effort \(`([^`]+)`\) enabled on every turn(.*)$/.exec(t))) {
    return `每轮均开启高档思考预算（\`${m[1]}\`${m[2] ? "，且位于多步工具循环内" : ""}）`;
  }
  if ((m = /^(\d+) failed\/retried calls \(([\d.]+)% error rate\) burning wasted tokens$/.exec(t))) {
    return `${m[1]} 次失败/重试调用（错误率 ${m[2]}%）产生无效消耗`;
  }
  if ((m = /^Manual retry loop stacked on SDK `maxRetries: ([^`]+)` multiplies worst-case calls$/.exec(t))) {
    return `外层手写重试循环叠加 SDK \`maxRetries: ${m[1]}\`，极端情况成倍重试`;
  }
  if ((m = /^LLM call \(`([^`]+)`\) invoked per-item inside a loop without chunk\/batch grouping$/.exec(t))) {
    return `在循环内逐条调用 \`${m[1]}\` 而未做分块合批`;
  }
  if ((m = /^(\d+) call\(s\) crossed the long-context pricing cliff/.exec(t))) {
    return `${m[1]} 次调用跨过长上下文价格断崖（>200k/>272k，触发 2× 费率）`;
  }
  if ((m = /^(\d+)\/(\d+) LLM callsite\(s\) omit telemetry \/ `functionId` attribution \(dark spend\)$/.exec(t))) {
    return `${m[1]}/${m[2]} 个 LLM 调用点未接入遥测或 \`functionId\` 归因`;
  }
  if ((m = /^None of the (\d+) discovered LLM callsite\(s\) wire structured telemetry/.exec(t))) {
    return `已扫描到的 ${m[1]} 个 LLM 调用点均未接入结构化遥测`;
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
  const byRoot = new Map<string, Finding[]>();
  for (const f of findings) {
    const key = f.rootKey;
    const list = byRoot.get(key) ?? [];
    list.push(f);
    byRoot.set(key, list);
  }

  const rawGroups: Omit<GroupedRootCause, "refNum">[] = [];
  for (const [, items] of byRoot) {
    const first = items[0];
    const track: "direct" | "bench" = items.some((i) => i.estimatedSavings.requiresBenchVerification)
      ? "bench"
      : "direct";
    const copy = getRootCauseCopy(first.rootKey, lang, first.title);
    const features = Array.from(new Set(items.map((i) => i.featureKey)));

    let hasSpend = false;
    let spendSum = 0;
    let hasSav = false;
    let savLo = 0;
    let savHi = 0;
    let bestSev: Finding["severity"] = "low";

    for (const f of items) {
      if (f.currentSpendMicroUsd.kind === "known") {
        hasSpend = true;
        spendSum += f.currentSpendMicroUsd.value;
      }
      if (f.estimatedSavings.microUsdRange.kind === "known") {
        hasSav = true;
        savLo += f.estimatedSavings.microUsdRange.value[0];
        savHi += f.estimatedSavings.microUsdRange.value[1];
      }
      if (SEV_RANK[f.severity] > SEV_RANK[bestSev]) bestSev = f.severity;
    }

    const verifyMeta = getVerificationMeta(first.rootKey, lang);
    rawGroups.push({
      rootKey: first.rootKey,
      track,
      verificationGate: verifyMeta.gate,
      verifyNote: verifyMeta.note,
      title: copy.title,
      mechanism: copy.mechanism,
      actionSummary: copy.actionSummary,
      steps: copy.steps,
      severity: bestSev,
      features,
      totalSpendMicroUsd: hasSpend ? spendSum : null,
      savingsRangeMicroUsd: hasSav ? [savLo, savHi] : null,
      findings: items,
    });
  }

  const sortFn = (a: Omit<GroupedRootCause, "refNum">, b: Omit<GroupedRootCause, "refNum">) => {
    const sa = a.savingsRangeMicroUsd ? a.savingsRangeMicroUsd[1] : 0;
    const sb = b.savingsRangeMicroUsd ? b.savingsRangeMicroUsd[1] : 0;
    if (sb !== sa) return sb - sa;
    const pa = a.totalSpendMicroUsd ?? 0;
    const pb = b.totalSpendMicroUsd ?? 0;
    if (pb !== pa) return pb - pa;
    if (SEV_RANK[b.severity] !== SEV_RANK[a.severity]) return SEV_RANK[b.severity] - SEV_RANK[a.severity];
    if (a.verificationGate !== b.verificationGate) {
      return a.verificationGate === "replay_required" ? -1 : 1;
    }
    return a.rootKey.localeCompare(b.rootKey);
  };

  const sortedAll = rawGroups.sort(sortFn);
  const majorRaw: Omit<GroupedRootCause, "refNum">[] = [];
  const minorRaw: Omit<GroupedRootCause, "refNum">[] = [];

  for (const g of sortedAll) {
    const maxSav = g.savingsRangeMicroUsd ? g.savingsRangeMicroUsd[1] : 0;
    const isMinor =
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

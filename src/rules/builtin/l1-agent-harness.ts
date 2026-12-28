import { type TrimToRule, defineRule } from "../types.js";
import {
  cashEventsOf,
  featureKeyForCallsite,
  findMatchLine,
  getLineWindow,
  makePoolFinding,
  readProjectSource,
  spendForFeature,
  stripCodeComments,
  sumMicroUsd,
} from "./helpers.js";

/**
 * Remaining L1 Agent Harness & Context Engineering Rules (10 rules):
 * L1-02, L1-05, L1-06, L1-07, L1-08, L1-10, L1-11, L1-12, L1-13, L1-15.
 */

export const l102MutatedHistoryAppendOnly: TrimToRule = defineRule({
  ruleId: "L1-02",
  rootKey: "mutated_history_append_only",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D1_CACHE",
  providers: ["all"],
  copy: {
    en: {
      title: "In-Place Message History Mutation Breaking Append-Only Prefix Cache",
      mechanism:
        "Rewriting earlier messages on every turn (e.g., `messages.map(...)` injecting timestamps or mutating prior assistant/tool turns) invalidates the cached prefix for every subsequent step.",
      actionSummary:
        "Keep earlier conversation turns append-only and attach dynamic state only to the newest message at the tail.",
      steps: [
        "Avoid mutating historical `content` fields inside `messages.map(...)` before LLM calls",
        "Verify byte-identical prefix stability via `trimto replay` with `prefixHash`",
      ],
      verifyNote: "Architectural check (L1) — verify prefixHash stability in `trimto replay` and behavior in `trimto bench`.",
    },
    zh: {
      title: "每轮改写历史消息破坏只追加（Append-only）前缀缓存",
      mechanism:
        "在每次调用前用 `messages.map(...)` 修改旧消息内容或往历史轮次插入动态字段，会让之前所有轮次的前缀缓存失效。",
      actionSummary: "保持历史消息只追加不改写，将动态状态统一放到最新一轮消息末尾。",
      steps: [
        "检查 `messages.map(...)` / `history.map(...)` 是否改写了历史轮次的 `content` 字段",
        "用 `trimto replay` 核验 `prefixHash` 稳定且行为无回归",
      ],
      verifyNote: "架构优化（L1）— 需通过 `trimto replay` 验证缓存命中提升。",
    },
  },
  falsePositiveGuards: [
    "Requires `messages.map` / `history.map` mutating `.content` with template strings or dynamic fields right before an LLM call",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const win = getLineWindow(src, cs.line, 24, 14);
      const mutates = /(?:messages|history)\.map\s*\([^)]*=>[\s\S]{0,220}content\s*:\s*(?:`[^`]*\$\{|\w+\.replace\s*\()/.test(win);
      if (!mutates) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l102MutatedHistoryAppendOnly,
          featureKey: fk,
          title: `Message history rewritten via .map() before LLM call (${cs.file}:${cs.line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (messages/history mapped with content mutation)`],
          formula: "append_only_history_mutation_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l105DeferredToolLoadingConfig: TrimToRule = defineRule({
  ruleId: "L1-05",
  rootKey: "deferred_tool_loading_config",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D3_TOOLS_PROMPTS",
  providers: ["anthropic", "openai"],
  copy: {
    en: {
      title: "Explicit `defer_loading: false` Disabling On-Demand Tool Discovery",
      mechanism:
        "Explicitly setting `defer_loading: false` on secondary tools forces full tool schemas into every request even when the provider supports deferred tool discovery.",
      actionSummary:
        "Keep high-frequency core tools eager and enable `defer_loading: true` on rarely used secondary tools.",
      steps: [
        "Set `defer_loading: true` on secondary tools and keep core/error-recovery tools eager",
        "Verify tool discovery recall and net turn count in `trimto bench`",
      ],
      verifyNote: "Requires `trimto bench` to confirm tool discovery recall does not drop.",
    },
    zh: {
      title: "显式关闭 `defer_loading` 导致次要工具全量注入",
      mechanism:
        "在大量次要工具上显式配置 `defer_loading: false`，会让完整工具 Schema 在每轮对话中都被全量计费。",
      actionSummary: "保留高频核心工具常驻加载，将低频次要工具改为 `defer_loading: true` 按需发现。",
      steps: [
        "将非核心工具切换为 `defer_loading: true`，保留核心与错误恢复工具常驻",
        "在 `trimto bench` 验证工具发现召回率与总步数无退化",
      ],
      verifyNote: "架构优化（L1）— 需通过 `trimto bench` 验证工具召回与净成本。",
    },
  },
  falsePositiveGuards: ["Triggers only when `defer_loading: false` appears >=3 times in the same file (not on 1-2 core tools)"],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const matches = [...src.matchAll(/defer_loading\s*:\s*false\b/g)];
      if (matches.length < 3) continue;

      const line = findMatchLine(src, /defer_loading\s*:\s*false\b/);
      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l105DeferredToolLoadingConfig,
          featureKey: fk,
          title: `${matches.length} tools explicitly disable defer_loading (${cs.file}:${line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line} (${matches.length}x defer_loading: false)`],
          formula: "explicit_defer_loading_disabled_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l106ProgrammaticToolCallingCandidate: TrimToRule = defineRule({
  ruleId: "L1-06",
  rootKey: "programmatic_tool_calling_candidate",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["anthropic", "openai"],
  copy: {
    en: {
      title: "Multi-Step Read/Query Tool Chain Eligible for Programmatic Tool Calling (PTC)",
      mechanism:
        "Chaining 4+ sequential data-fetch/filter/lookup tools through separate LLM turns pushes large intermediate tables back through the model on every step.",
      actionSummary:
        "Evaluate Programmatic Tool Calling (PTC) or a composite query tool so intermediate joins/filters stay in a sandbox and only final results enter context.",
      steps: [
        "Inspect runs executing >=4 consecutive read/list/query tool calls in one trace",
        "Benchmark PTC or a batched server-side query tool accounting for code-gen and sandbox overhead",
      ],
      verifyNote: "Requires `trimto bench` measuring net Cost per Successful Task (CPP) including code-gen overhead.",
    },
    zh: {
      title: "多步串联数据查询工具链（适合 Programmatic Tool Calling 聚合）",
      mechanism:
        "单次任务连续通过 4 轮以上模型调用逐个拉取、筛选和拼接数据表，会让大量中间表反复经过模型输入计费。",
      actionSummary: "评估使用 Programmatic Tool Calling（PTC）或复合查询工具，让中间筛选与聚合留在沙箱/服务端执行。",
      steps: [
        "复盘连续调用 >=4 次查询/列表类工具的链路，识别确定性数据聚合步骤",
        "通过 `trimto bench` 对比净单次任务成本（计入代码生成与沙箱执行开销）",
      ],
      verifyNote: "架构优化（L1）— 需扣除代码生成和沙箱开销后验证净收益。",
    },
  },
  falsePositiveGuards: [
    "Requires >=3 traces each running >=4 consecutive read/query/list/fetch/search tool calls with >=15KB cumulative tool output",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    const readRe = /(?:list|fetch|query|search|get|lookup|find|select|read)/i;
    for (const g of ctx.groups) {
      if (g.toolEvents.length < 12) continue;
      const byTrace = new Map<string, typeof g.toolEvents>();
      for (const te of g.toolEvents) {
        if (!te.traceId) continue;
        const list = byTrace.get(te.traceId);
        if (list) list.push(te);
        else byTrace.set(te.traceId, [te]);
      }

      let ptcTraces = 0;
      for (const evs of byTrace.values()) {
        const readCalls = evs.filter((e) => readRe.test(e.toolName));
        const totalBytes = readCalls.reduce((s, e) => s + (e.outputBytes ?? 0), 0);
        if (readCalls.length >= 4 && totalBytes >= 15_000) ptcTraces += 1;
      }
      if (ptcTraces < 3) continue;

      const spend = sumMicroUsd(cashEventsOf(g));
      out.push(
        makePoolFinding({
          rule: l106ProgrammaticToolCallingCandidate,
          featureKey: g.featureKey,
          title: `${ptcTraces} runs chained >=4 read/query tools with >=15KB intermediate data (PTC candidate)`,
          severity: spend >= 10_000_000 ? "high" : "medium",
          spendMicroUsd: spend > 0 ? spend : null,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${ptcTraces} traces with >=4 read/query tool steps and >=15KB cumulative payload`],
          formula: "ptc_multi_step_query_chain_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l107CodeModeDeterministicTransform: TrimToRule = defineRule({
  ruleId: "L1-07",
  rootKey: "code_mode_deterministic_transform",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "LLM Prompt Performing Deterministic Sort/Filter/Aggregate Over Raw Data",
      mechanism:
        "Asking an LLM to sort, filter, deduplicate, sum, or convert CSV/JSON tables burns tokens on deterministic operations that ordinary code or Code Mode executes faster and with 100% accuracy.",
      actionSummary:
        "Offload deterministic sorting, filtering, joining, and numeric aggregation into code or a sandboxed Code Mode tool.",
      steps: [
        "Separate deterministic data transforms (filter, sort, sum, join, CSV-to-JSON) from semantic reasoning",
        "Execute transforms in TypeScript/Python before passing compact summaries into the LLM",
      ],
      verifyNote: "Often improves both cost and arithmetic accuracy — verify on `trimto bench`.",
    },
    zh: {
      title: "使用大模型执行确定性的排序、过滤或数值汇总（适合代码处理 / Code Mode）",
      mechanism:
        "让大模型对原始数据数组做排序、去重、过滤、求和或 CSV/JSON 转换，既浪费 Token，又不如确定性代码准确。",
      actionSummary: "将确定性数据处理抽离到普通代码或 Code Mode 沙箱执行，再把结果交给模型做语义推理。",
      steps: [
        "将过滤、排序、汇总、格式转换等纯确定性逻辑移出 LLM 调用",
        "仅向模型传入处理后的精简结果，并在 `trimto bench` 核对端到端效果",
      ],
      verifyNote: "架构优化（L1）— 不要误把需要语义判断的步骤替换成纯代码。",
    },
  },
  falsePositiveGuards: [
    "Requires BOTH serialized array/CSV data AND explicit deterministic transform prompt keywords (`sort by`, `sum the`, `deduplicate`, `convert this CSV to JSON`) in the same callsite",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const win = getLineWindow(src, cs.line, 18, 22);
      const hasData = /JSON\.stringify\s*\(|csvText|rawRows|tableData/i.test(win);
      const hasDeterministicPrompt =
        /\b(?:sort\s+(?:the|these|all)\s+\w+\s+by|deduplicate\s+the\s+list|calculate\s+the\s+(?:sum|total|average)\s+of|convert\s+(?:this|the)\s+csv\s+to\s+json)\b/i.test(
          win,
        );
      if (!hasData || !hasDeterministicPrompt) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l107CodeModeDeterministicTransform,
          featureKey: fk,
          title: `Prompt delegates deterministic data transform to LLM (${cs.file}:${cs.line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (deterministic transform prompt over raw data)`],
          formula: "deterministic_transform_offload_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l108SubagentContextIsolation: TrimToRule = defineRule({
  ruleId: "L1-08",
  rootKey: "subagent_context_isolation",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Long Exploration / Search Runs Polluting Main Conversation Context",
      mechanism:
        "Multi-step research or codebase search inside the main conversation thread accumulates >=40k tokens of intermediate tool outputs that get re-billed on every subsequent user turn.",
      actionSummary:
        "Isolate noisy multi-step exploration in a scoped subagent that returns a concise summary to the main thread.",
      steps: [
        "Delegate multi-step search/research sub-tasks to a dedicated subagent with isolated context",
        "Account for subagent prompt overhead and verify zero missing findings in `trimto bench`",
      ],
      verifyNote: "Requires `trimto bench` checking both net multi-turn CPP and information completeness.",
    },
    zh: {
      title: "长链路探索与检索污染主会话上下文（适合子代理隔离）",
      mechanism:
        "在主会话中连续执行大量搜索和读取步骤，会让 40k+ 中间探索 Token 长期留在主上下文里，在后续每一轮对话被重复计费。",
      actionSummary: "将独立的调研、搜索步骤隔离到子代理中执行，只向主会话返回精炼结论。",
      steps: [
        "将多步探索/检索子任务交由独立上下文的子代理执行",
        "扣除子代理自身开销后，在 `trimto bench` 验证关键信息无遗漏且总成本下降",
      ],
      verifyNote: "架构优化（L1）— 需核算子代理启动开销与信息完整性。",
    },
  },
  falsePositiveGuards: [
    "Requires >=3 multi-step traces each having >=8 steps and peak input tokens >=40,000",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const cash = cashEventsOf(g).filter((e) => Boolean(e.event.traceId));
      if (cash.length < 24) continue;
      const byTrace = new Map<string, typeof cash>();
      for (const pe of cash) {
        const tid = pe.event.traceId!;
        const list = byTrace.get(tid);
        if (list) list.push(pe);
        else byTrace.set(tid, [pe]);
      }
      const heavyTraces = [];
      for (const steps of byTrace.values()) {
        if (steps.length < 8) continue;
        const peakIn = Math.max(...steps.map((s) => s.event.totalInputTokens));
        if (peakIn >= 40_000) heavyTraces.push(...steps);
      }
      if (heavyTraces.length < 24) continue;

      const spend = sumMicroUsd(heavyTraces);
      out.push(
        makePoolFinding({
          rule: l108SubagentContextIsolation,
          featureKey: g.featureKey,
          title: `Long >=8-step runs reaching >=40k context tokens (subagent isolation candidate)`,
          severity: spend >= 10_000_000 ? "high" : "medium",
          spendMicroUsd: spend,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${heavyTraces.length} LLM steps across heavy >=8-step / >=40k-token traces`],
          formula: "subagent_context_isolation_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l110RecoverableToolResultOffload: TrimToRule = defineRule({
  ruleId: "L1-10",
  rootKey: "recoverable_tool_result_offload",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Large Tool Payloads Retained Verbatim Across Many Turns (Recoverable Offload Candidate)",
      mechanism:
        "Tool outputs >=20 KB that remain verbatim in history for 4+ downstream turns are re-billed repeatedly. Offloading raw blobs to an immutable file/artifact handle lets the model re-fetch details only if needed.",
      actionSummary:
        "Store large tool payloads in a scoped artifact/file handle and return a structured summary + retrieval handle inside `toModelOutput`.",
      steps: [
        "Persist >=20 KB tool results to a session-scoped file/object store with an immutable handle",
        "Return a compact preview + handle in `toModelOutput` and provide a targeted read/query tool",
      ],
      verifyNote: "Requires `trimto bench` verifying re-read success rate and `trimto replay` verifying cache stability.",
    },
    zh: {
      title: "超大工具结果长期滞留上下文（适合可恢复外部存储 Offload）",
      mechanism:
        "超过 20 KB 的工具返回在后续 4 轮以上对话中被原文反复携带，持续产生输入费用。改存临时文件/对象句柄并按需取回可大幅瘦身且信息可恢复。",
      actionSummary: "将超大工具结果写入会话级外部句柄，在 `toModelOutput` 返回精简摘要与可查询引用。",
      steps: [
        "把 >=20 KB 的工具返回保存到会话隔离的不可变文件或存储句柄",
        "向模型返回结构化摘要 + 按需读取句柄，在 `trimto bench` 验证重读成功率",
      ],
      verifyNote: "架构优化（L1）— 需确认存储权限隔离、生命周期与重读成功率。",
    },
  },
  falsePositiveGuards: [
    "Requires observed tool output >=20,000 bytes followed by >=4 downstream LLM turns in the same trace",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const largeTools = g.toolEvents.filter((te) => (te.outputBytes ?? 0) >= 20_000 && Boolean(te.traceId));
      if (largeTools.length === 0) continue;
      const llmTimesByTrace = new Map<string, number[]>();
      for (const pe of cashEventsOf(g)) {
        if (!pe.event.traceId) continue;
        const list = llmTimesByTrace.get(pe.event.traceId);
        if (list) list.push(pe.event.timestampMs);
        else llmTimesByTrace.set(pe.event.traceId, [pe.event.timestampMs]);
      }
      // Count downstream LLM turns strictly AFTER each tool result's timestamp
      const qualifying = largeTools.filter((te) => {
        const times = llmTimesByTrace.get(te.traceId!);
        if (!times || times.length < 4) return false;
        let downstream = 0;
        for (const ts of times) {
          if (ts > te.timestampMs) downstream += 1;
        }
        return downstream >= 4;
      });
      if (qualifying.length < 2) continue;

      const spend = sumMicroUsd(cashEventsOf(g));
      out.push(
        makePoolFinding({
          rule: l110RecoverableToolResultOffload,
          featureKey: g.featureKey,
          title: `${qualifying.length} large (>=20KB) tool outputs carried across >=4 downstream turns (recoverable offload candidate)`,
          severity: spend >= 5_000_000 ? "high" : "medium",
          spendMicroUsd: spend > 0 ? spend : null,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: qualifying.slice(0, 3).map((t) => `${t.traceId} (${t.toolName}, ${Math.round((t.outputBytes ?? 0) / 1024)}KB)`),
          formula: "recoverable_tool_offload_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l111StatefulSessionPointerCheck: TrimToRule = defineRule({
  ruleId: "L1-11",
  rootKey: "stateful_session_pointer_check",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D1_CACHE",
  providers: ["openai", "google"],
  copy: {
    en: {
      title: "Stateful `previous_response_id` Combined With Full History Resend",
      mechanism:
        "Passing `previous_response_id` / `previous_interaction_id` while ALSO sending the full `messages`/`history` array duplicates prior conversation turns in input tokens.",
      actionSummary:
        "When using `previous_response_id` or `previous_interaction_id`, send only the new turn delta (not full prior history).",
      steps: [
        "Pass only the latest user message or tool outputs when chaining via `previous_response_id`",
        "Remember that server-side state pointers do not waive history billing — audit token usage after switching",
      ],
      verifyNote: "Architectural check (L1) — verify conversation continuity and input token drop in traces.",
    },
    zh: {
      title: "使用 `previous_response_id` 状态指针时同时重传全量历史",
      mechanism:
        "在 OpenAI Responses / Gemini Interactions 传入 `previous_response_id` 或 `previous_interaction_id` 的同时，又把完整 `messages` / `history` 数组一并发送，会导致历史轮次被重复计费。",
      actionSummary: "使用状态指针续接会话时，仅发送本轮新增消息或工具结果，不再重复提交完整历史。",
      steps: [
        "传入 `previous_response_id` 时将 `input` 改为仅包含本轮增量消息",
        "注意状态指针本身不免除历史输入计费，切换后核对实际输入 Token 变化",
      ],
      verifyNote: "架构优化（L1）— 核验上下文连贯性与输入 Token 下降。",
    },
  },
  falsePositiveGuards: [
    "Triggers ONLY when both `previous_response_id`/`previous_interaction_id` AND a full `messages`/`history` array are passed in the same call window",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const win = getLineWindow(src, cs.line, 12, 24);
      const hasPointer = /previous_response_id|previousResponseId|previous_interaction_id/.test(win);
      const hasFullHistory = /\b(?:input|messages)\s*:\s*(?:\[\s*\.\.\.(?:messages|history)|messages\b|history\b|allMessages\b)/.test(win);
      if (!hasPointer || !hasFullHistory) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l111StatefulSessionPointerCheck,
          featureKey: fk,
          title: `previous_response_id passed alongside full messages/history array (${cs.file}:${cs.line})`,
          severity: "high",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (previous_response_id + full history array)`],
          formula: "stateful_pointer_duplicate_history",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l112RecoverableToolHistoryClearing: TrimToRule = defineRule({
  ruleId: "L1-12",
  rootKey: "recoverable_tool_history_clearing",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["anthropic"],
  copy: {
    en: {
      title: "Long Anthropic Tool Loops Without Context-Management Tool Clearing (`clear_tool_uses_20250919`)",
      mechanism:
        "Long Anthropic tool-use agents accumulate dozens of stale tool results across >=10 turns. Anthropic's server-side `clear_tool_uses_20250919` edit can clear expired recoverable tool results once context exceeds a threshold.",
      actionSummary:
        "Evaluate Anthropic `context_management` (`clear_tool_uses_20250919`) with `trimto replay` (accounting for cache rebuild cost) and `trimto bench`.",
      steps: [
        "Configure `clear_tool_uses_20250919` with conservative `keep` count so active task evidence stays intact",
        "Measure net savings including cache rewrite overhead in `trimto replay` and accuracy in `trimto bench`",
      ],
      verifyNote: "Requires Dual-Gate replay + bench — clearing mid-warm-window triggers a cache write that must be offset by subsequent turns.",
    },
    zh: {
      title: "长链路 Anthropic 工具循环未评估服务端工具历史清理（`clear_tool_uses_20250919`）",
      mechanism:
        "Anthropic 多步 Agent 在 10 轮以上循环中会累积大量已过期的旧工具返回。可评估通过服务端 `clear_tool_uses_20250919` 清理可恢复的旧工具结果。",
      actionSummary: "通过 `trimto replay`（计入缓存重写开销）与 `trimto bench` 评估开启 `clear_tool_uses_20250919` 的净收益。",
      steps: [
        "设置保守的 `keep` 轮次保留当前任务在用的工具结果",
        "同时检查缓存重写损失、重读概率与端到端质量",
      ],
      verifyNote: "需过双门禁 — 清理历史会触发一次缓存重写，必须在后续轮次收回成本。",
    },
  },
  falsePositiveGuards: [
    "Applies strictly to Anthropic calls with >=3 traces having >=10 steps and growing input tokens, when `clear_tool_uses` is not already configured",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      if (g.callsite) {
        const src = readProjectSource(ctx, g.callsite.file);
        if (src && /clear_tool_uses/.test(stripCodeComments(src, g.callsite.language))) continue;
      }
      const anth = cashEventsOf(g).filter((e) => e.event.provider === "anthropic" && Boolean(e.event.traceId));
      if (anth.length < 30) continue;
      const byTrace = new Map<string, typeof anth>();
      for (const pe of anth) {
        const tid = pe.event.traceId!;
        const list = byTrace.get(tid);
        if (list) list.push(pe);
        else byTrace.set(tid, [pe]);
      }
      let longCount = 0;
      const evs = [];
      for (const steps of byTrace.values()) {
        if (steps.length >= 10) {
          longCount += 1;
          evs.push(...steps);
        }
      }
      if (longCount < 3) continue;

      const spend = sumMicroUsd(evs);
      out.push(
        makePoolFinding({
          rule: l112RecoverableToolHistoryClearing,
          featureKey: g.featureKey,
          title: `${longCount} Anthropic runs exceeded 10 steps without clear_tool_uses context management`,
          severity: spend >= 10_000_000 ? "high" : "medium",
          spendMicroUsd: spend,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${longCount} Anthropic traces with >=10 steps`],
          formula: "anthropic_clear_tool_uses_candidate_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l113NativeStructuredOutputMissing: TrimToRule = defineRule({
  ruleId: "L1-13",
  rootKey: "native_structured_output_missing",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D3_TOOLS_PROMPTS",
  providers: ["all"],
  copy: {
    en: {
      title: "Prompt-Only JSON Instructions + Manual Parsing Instead of Native Structured Outputs",
      mechanism:
        "Instructing the model in prose to return valid JSON and stripping markdown fences with regex wastes prompt/output wrapper tokens and triggers retry errors when formatting drifts.",
      actionSummary:
        "Use native Structured Outputs (`response_format` / `text.format` / `output_config.format` / `responseJsonSchema` / `Output.object()`).",
      steps: [
        "Replace prose JSON formatting rules and regex fence stripping with native provider schema enforcement",
        "Verify both schema validity and semantic accuracy in `trimto bench`",
      ],
      verifyNote: "Reduces wrapper tokens and parse failures — test refusal and edge-case handling.",
    },
    zh: {
      title: "依赖提示词手写 JSON 要求与正则清洗，未启用原生结构化输出",
      mechanism:
        "在 Prompt 里大段要求“只返回合法 JSON”并用正则剥离 Markdown 代码块，既多花输入输出 Token，又容易因格式漂移导致重跑。",
      actionSummary: "改用模型原生结构化输出（`response_format` / `output_config.format` / `responseJsonSchema` / `Output.object()`）。",
      steps: [
        "启用原生 JSON Schema 约束替代大段格式说明与正则清洗代码",
        "在 `trimto bench` 核验字段正确性与拒绝/截断边界处理",
      ],
      verifyNote: "架构优化（L1）— 区分格式合法与业务语义正确。",
    },
  },
  falsePositiveGuards: [
    "Suppressed whenever `response_format`, `responseJsonSchema`, `output_config`, `text.format`, `Output.object`, `generateObject`, or `structured_output` is already present",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const win = getLineWindow(src, cs.line, 18, 28);
      if (/response_format|responseJsonSchema|output_config|Output\.object|generateObject|with_structured_output|json_schema/.test(win)) {
        continue;
      }
      const proseJson = /(?:return\s+only\s+valid\s+json|respond\s+(?:only\s+)?in\s+json|output\s+valid\s+json)/i.test(win);
      const manualParse = /JSON\.parse\s*\(|json\.loads\s*\(|\.replace\s*\(\s*\/```json/i.test(win);
      if (!proseJson || !manualParse) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l113NativeStructuredOutputMissing,
          featureKey: fk,
          title: `Prose JSON instructions + manual parsing without native Structured Outputs (${cs.file}:${cs.line})`,
          severity: "low",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (prose JSON prompt + JSON.parse without native schema)`],
          formula: "native_structured_output_migration_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l115GeminiExplicitCacheRoi: TrimToRule = defineRule({
  ruleId: "L1-15",
  rootKey: "gemini_explicit_cache_roi",
  uxLevel: "L1",
  defaultEvidence: "A",
  category: "D1_CACHE",
  providers: ["google"],
  copy: {
    en: {
      title: "High-Frequency Large-Context Gemini Route Eligible for Explicit Context Cache ROI Check",
      mechanism:
        "High-frequency Gemini calls carrying >=32k static tokens with low implicit cache hits (<40%) may achieve lower net cost via explicit `cachedContent`, provided read savings exceed token-hour storage fees.",
      actionSummary:
        "Benchmark explicit Gemini `cachedContent` against your current implicit-cache baseline, including token-hour storage fees.",
      steps: [
        "Confirm >=32k tokens of shared static context are reused >=10 times/hour",
        "Compare `(explicit read + token-hour storage)` against observed implicit-cache baseline spend",
      ],
      verifyNote: "Only adopt explicit Gemini caching when net ROI beats your existing implicit-cache baseline.",
    },
    zh: {
      title: "高频大上下文 Gemini 调用可评估显式缓存（Explicit Cache）净收益",
      mechanism:
        "高频 Gemini 接口每次携带 >=32k 静态上下文且隐式缓存命中率偏低（<40%）时，可评估显式 `cachedContent` 是否能带来正向净 ROI。",
      actionSummary: "以当前隐式缓存账单为基线，计入 Token-小时存储费后核算显式缓存净收益。",
      steps: [
        "确认共享静态上下文 >=32k Token 且每小时稳定复用 >=10 次",
        "对比「显式创建 + 读 + 存储费」与「当前隐式缓存基线」总花费，净省为正再上线",
      ],
      verifyNote: "架构优化（L1）— 必须扣除存储费并与隐式缓存基线对比。",
    },
  },
  falsePositiveGuards: [
    "Applies strictly to Google/Gemini routes with >=30 calls, avg input >=32k tokens, and observed cache hit <40% without existing cachedContent",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      if (g.callsite) {
        const src = readProjectSource(ctx, g.callsite.file);
        if (src && /cachedContent/.test(stripCodeComments(src, g.callsite.language))) continue;
      }
      const gem = cashEventsOf(g).filter((e) => e.event.provider === "google");
      if (gem.length < 30) continue;
      const totalIn = gem.reduce((s, e) => s + e.event.totalInputTokens, 0);
      const totalCached = gem.reduce((s, e) => s + e.event.cacheReadTokens, 0);
      const avgIn = totalIn / gem.length;
      const hitRate = totalIn > 0 ? totalCached / totalIn : 0;
      if (avgIn < 32_000 || hitRate >= 0.4) continue;

      const spend = sumMicroUsd(gem);
      out.push(
        makePoolFinding({
          rule: l115GeminiExplicitCacheRoi,
          featureKey: g.featureKey,
          title: `High-frequency Gemini route (${gem.length} calls, avg ${Math.round(avgIn / 1000)}k tok, ${(hitRate * 100).toFixed(0)}% implicit hit)`,
          severity: spend >= 5_000_000 ? "high" : "medium",
          spendMicroUsd: spend,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${gem.length} Gemini calls, avg ${Math.round(avgIn)} tok, implicit hit ${(hitRate * 100).toFixed(1)}%`],
          formula: "gemini_explicit_vs_implicit_cache_roi_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const L1_AGENT_HARNESS_RULES: readonly TrimToRule[] = [
  l102MutatedHistoryAppendOnly,
  l105DeferredToolLoadingConfig,
  l106ProgrammaticToolCallingCandidate,
  l107CodeModeDeterministicTransform,
  l108SubagentContextIsolation,
  l110RecoverableToolResultOffload,
  l111StatefulSessionPointerCheck,
  l112RecoverableToolHistoryClearing,
  l113NativeStructuredOutputMissing,
  l115GeminiExplicitCacheRoi,
];

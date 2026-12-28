import { type TrimToRule, defineRule } from "../types.js";
import {
  cacheHitRateOf,
  cashEventsOf,
  extractCallArgsSlice,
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
 * Remaining L2 UX / Quality-Sensitive Rules (8 rules — strictly Addressable Spend Pool "A" + explicit qualityRisks):
 * L2-02, L2-07, L2-08, L2-11, L2-12, L2-13, L2-14, L2-17.
 */

export const l202AdaptiveModelRouting: TrimToRule = defineRule({
  ruleId: "L2-02",
  rootKey: "adaptive_model_routing",
  uxLevel: "L2",
  defaultEvidence: "A",
  category: "D4_MODEL_REASONING",
  providers: ["all"],
  copy: {
    en: {
      title: "Mixed-Complexity Traffic Hard-Pinned to a Single Flagship Model (Adaptive Routing Candidate)",
      mechanism:
        "A single endpoint serves both simple short queries (p25 output <150 tokens) and complex long queries (p90 output >1,500 tokens), yet routes 100% of traffic to one flagship model.",
      actionSummary:
        "Benchmark a complexity router that keeps complex turns on flagship while routing simple well-defined intents to a mid-tier model.",
      steps: [
        "Collect stratified easy + hard cases in `.trimto/cases.jsonl` (mark all high-stakes intents `critical: true`)",
        "Measure net CPP including router latency/cost and misrouting fallback rate in `trimto bench`",
      ],
      verifyNote: "Quality-sensitive (L2) — misrouting hard tasks to weak models hurts quality and triggers retries.",
    },
    zh: {
      title: "难易混合流量全部硬绑单一旗舰模型（可评估自适应分级路由）",
      mechanism:
        "同一个接口既处理极简短查询（p25 输出 <150 Token），又处理复杂长任务（p90 输出 >1,500 Token），全量固定跑最贵旗舰模型存在分级空间。",
      actionSummary: "通过 `trimto bench` 评测自适应路由器，将简单明确意图分流到中档模型，复杂任务保留旗舰模型。",
      steps: [
        "按难易分层采集真实业务用例，把高价值和复杂边界场景全部标为 `critical: true`",
        "计入路由器本身成本和误判回退开销，验证端到端质量无退化再灰度上线",
      ],
      verifyNote: "质量敏感（L2）— 误把难题分流给弱模型会导致准确率下降和重跑。",
    },
  },
  falsePositiveGuards: [
    "Requires >=30 cash calls on 1 flagship model showing bimodal complexity (p25 out-tok <=150 AND p90 out-tok >=1500)",
    "Excludes $0 subscription calls and routes already using multiple models",
  ],
  qualityRisks: [
    "Misrouting complex or ambiguous queries to a weaker model degrades answer quality and triggers retries",
    "Router latency and misclassification fallback costs must be deducted from projected savings",
  ],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const cash = cashEventsOf(g);
      if (cash.length < 30) continue;
      const models = new Set(cash.map((e) => e.event.modelId));
      if (models.size !== 1) continue;
      const onlyModel = [...models][0]!.toLowerCase();
      if (!/(?:opus|gpt-5(?!.*mini|.*nano)|gpt-4o(?!-mini)|gemini-2\.5-pro|gemini-3-pro)/.test(onlyModel)) continue;

      const outs = cash.map((e) => e.event.outputTokens).sort((a, b) => a - b);
      const p25 = outs[Math.floor(outs.length * 0.25)] ?? 0;
      const p90 = outs[Math.floor(outs.length * 0.9)] ?? 0;
      if (p25 > 150 || p90 < 1500) continue;

      const spend = sumMicroUsd(cash);
      out.push(
        makePoolFinding({
          rule: l202AdaptiveModelRouting,
          featureKey: g.featureKey,
          title: `Bimodal complexity (p25=${p25}, p90=${p90} out-tok) 100% pinned to ${[...models][0]}`,
          severity: spend >= 10_000_000 ? "high" : "medium",
          spendMicroUsd: spend,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${cash.length} calls on ${[...models][0]} (p25=${p25} out-tok, p90=${p90} out-tok)`],
          formula: "bimodal_complexity_adaptive_routing_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l207ExcessiveMaxOutputTokens: TrimToRule = defineRule({
  ruleId: "L2-07",
  rootKey: "excessive_max_output_tokens",
  uxLevel: "L2",
  defaultEvidence: "A",
  category: "D4_MODEL_REASONING",
  providers: ["all"],
  copy: {
    en: {
      title: "Very High `max_output_tokens` Cap Compared to Observed Output Distribution (L2)",
      mechanism:
        "Setting `max_output_tokens` / `maxTokens` >= 16,000 on routes whose p95 output is under 10% of the cap leaves runaway verbosity unguarded. Lowering it blindly risks truncating long answers or starving reasoning tokens.",
      actionSummary:
        "Review output length distribution and test a generous safety ceiling (e.g., 2.5x–3x p99 + reasoning headroom) on `trimto bench`.",
      steps: [
        "Inspect p99 output + reasoning tokens before tightening any `max_output_tokens` cap",
        "Verify zero `length_limit` truncations on complex edge cases in `trimto bench`",
      ],
      verifyNote: "Quality-sensitive (L2) — never lower output caps aggressively; truncations break answers and trigger retries.",
    },
    zh: {
      title: "最大输出上限（`max_output_tokens`）远高于实际分布（L2 · 谨防截断）",
      mechanism:
        "接口配置了 >=16,000 的输出上限，而线上 p95 实际输出不足上限的 10%。合理封顶可防极端失控输出，但压得过低会截断长回答或挤占思考 Token。",
      actionSummary: "核对 p99 输出与思考 Token 分布，仅在预留充足安全余量并经 `trimto bench` 验证零截断后再微调上限。",
      steps: [
        "统计线上 p99 输出 + 思考 Token，新上限至少保留 2.5–3 倍余量",
        "在 `trimto bench` 确认复杂长输出用例零 `length_limit` 截断",
      ],
      verifyNote: "质量敏感（L2）— 严禁激进压低输出上限导致回答被腰斩。",
    },
  },
  falsePositiveGuards: [
    "Requires static `max_output_tokens`/`max_completion_tokens`/`maxTokens` >= 16,000 AND observed p95 output < 10% of configured cap",
  ],
  qualityRisks: [
    "Lowering max_output_tokens too aggressively truncates legitimate long responses and starves reasoning tokens",
    "Truncated outputs often trigger follow-up continuations or retries that increase total cost",
  ],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const cs = g.callsite;
      if (!cs) continue;
      let cap = cs.maxTokens;
      if (cap === undefined) {
        const raw = readProjectSource(ctx, cs.file);
        if (!raw) continue;
        const src = stripCodeComments(raw, cs.language);
        const win = extractCallArgsSlice(src, cs.line, cs.language, cs.operation) ?? getLineWindow(src, cs.line, 8, 22);
        const m = /(?:['"]?)(?:max_output_tokens|max_completion_tokens|maxOutputTokens|maxTokens|max_tokens)(?:['"]?)\s*[:=]\s*(\d[\d_]*)/.exec(
          win,
        );
        if (!m) continue;
        cap = Number(m[1]!.replace(/_/g, ""));
      }
      if (cap < 16_000) continue;

      const cash = cashEventsOf(g);
      if (cash.length < 10) continue;
      // Canonical `outputTokens` is already inclusive of reasoning tokens across OpenAI/Anthropic/Gemini;
      // use Math.max defensively instead of summing to avoid double-counting reasoning tokens.
      const outs = cash
        .map((e) => Math.max(e.event.outputTokens, e.event.reasoningTokens))
        .sort((a, b) => a - b);
      const p95 = outs[Math.floor(outs.length * 0.95)] ?? 0;
      if (p95 >= cap * 0.1) continue;

      out.push(
        makePoolFinding({
          rule: l207ExcessiveMaxOutputTokens,
          featureKey: g.featureKey,
          title: `Output cap set to ${cap.toLocaleString()} tokens while p95 output is ${p95.toLocaleString()} (${cs.file}:${cs.line})`,
          severity: "low",
          spendMicroUsd: sumMicroUsd(cash),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (cap=${cap}, observed p95=${p95} out-tok)`],
          formula: "excessive_max_output_cap_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l208SystemPromptPruningPool: TrimToRule = defineRule({
  ruleId: "L2-08",
  rootKey: "system_prompt_pruning_pool",
  uxLevel: "L2",
  defaultEvidence: "A",
  category: "D3_TOOLS_PROMPTS",
  providers: ["all"],
  copy: {
    en: {
      title: "Large Uncached System Prompt With Extensive Examples / Prose (L2 Pruning Pool)",
      mechanism:
        "Very large system prompts containing repeated instructions or bulky few-shot examples consume input tokens on cold or uncached calls. However, trimming system instructions directly risks breaking instruction adherence and safety guardrails.",
      actionSummary:
        "Prefer caching (L0-08) or progressive skill loading (L1-09) first; only prune system prompt prose after paired `trimto bench` testing on edge cases.",
      steps: [
        "Verify prompt caching is maximized before touching system prompt wording",
        "Benchmark any shortened system prompt on `trimto bench` covering format rules, edge cases, and safety boundaries",
      ],
      verifyNote: "Quality-sensitive (L2) — removing examples or rules can silently degrade instruction adherence.",
    },
    zh: {
      title: "大段未缓存系统提示词与长示例（L2 · 删减须防指令退化）",
      mechanism:
        "包含大量背景描述或长 Few-shot 示例的系统提示词在低缓存命中时开销较高，但直接删减提示词容易削弱指令遵循、格式稳定性与安全护栏。",
      actionSummary: "优先做好缓存（L0-08）与按需 Skill 拆分（L1-09）；确需精简提示词时须过 `trimto bench` 边界测试。",
      steps: [
        "先确认静态前缀缓存已充分生效，再评估精简系统提示词的真实净收益",
        "在 `trimto bench` 覆盖格式约束、边界行为和安全护栏后再决定是否删改",
      ],
      verifyNote: "质量敏感（L2）— 删减示例和规则容易降低指令遵循度与输出稳定性。",
    },
  },
  falsePositiveGuards: [
    "Triggers only on prompts with >=10,000 chars static prompt AND runtime cacheHitRate < 35% (well-cached prompts are ignored)",
  ],
  qualityRisks: [
    "Trimming system prompt instructions or few-shot examples can degrade instruction adherence, format stability, and safety guardrails",
  ],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const cs = g.callsite;
      const bytes = cs?.prompt?.estimatedBytes ?? 0;
      const tokens = cs?.prompt?.estimatedTokens ?? Math.round(bytes / 4);
      if (!cs || bytes < 10_000) continue;
      if (cacheHitRateOf(g) >= 0.35) continue;
      const spend = sumMicroUsd(cashEventsOf(g));
      out.push(
        makePoolFinding({
          rule: l208SystemPromptPruningPool,
          featureKey: g.featureKey,
          title: `Large ~${tokens.toLocaleString()}-token system prompt with low cache hit (${cs.file}:${cs.line})`,
          severity: "low",
          spendMicroUsd: spend > 0 ? spend : null,
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (estimatedBytes=${bytes}, estimatedTokens=${tokens})`],
          formula: "uncached_system_prompt_pruning_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l211ClearThinkingHistoryPool: TrimToRule = defineRule({
  ruleId: "L2-11",
  rootKey: "clear_thinking_history_pool",
  uxLevel: "L2",
  defaultEvidence: "A",
  category: "D4_MODEL_REASONING",
  providers: ["anthropic"],
  copy: {
    en: {
      title: "Multi-Turn Claude Thinking History Accumulation (`clear_thinking_20251015` Pool · L2)",
      mechanism:
        "Keeping all historical extended-thinking blocks across long multi-turn Anthropic sessions grows input context, but clearing thinking history can affect reasoning continuity and bust warm prefix caches.",
      actionSummary:
        "Evaluate Anthropic `clear_thinking_20251015` (ordered strictly before `clear_tool_uses`) on `trimto replay` + `trimto bench`.",
      steps: [
        "Place `clear_thinking_20251015` strictly before `clear_tool_uses_20250919` if both edits are enabled",
        "Measure cache invalidation overhead in `trimto replay` and multi-turn reasoning quality in `trimto bench`",
      ],
      verifyNote: "Quality-sensitive (L2) — clearing thinking blocks can hurt reasoning continuity or cause cache writes.",
    },
    zh: {
      title: "多轮 Claude 思考历史累积（可评估 `clear_thinking_20251015` · L2）",
      mechanism:
        "长多轮 Anthropic 会话保留全部历史思考块会持续增加输入成本，但清理历史思考块可能削弱推理连贯性并触发缓存重写。",
      actionSummary: "通过 `trimto replay` 和 `trimto bench` 评估 `clear_thinking_20251015`（若与工具清理共用须排在其前）。",
      steps: [
        "如需启用，确保 `clear_thinking_20251015` 排在 `clear_tool_uses_20250919` 之前",
        "在双门禁中同时核对缓存重建费用、签名完整性与多轮推理质量",
      ],
      verifyNote: "质量敏感（L2）— 清理历史思考可能降低推理连贯性或迫使模型重新思考。",
    },
  },
  falsePositiveGuards: [
    "Applies strictly to Anthropic traces with >=6 steps per run AND reasoningTokens > 0 where `clear_thinking` is not already configured",
  ],
  qualityRisks: [
    "Clearing prior thinking blocks can break reasoning continuity, invalidate prefix cache, or force the model to re-think earlier conclusions",
    "Incorrect edit ordering or stripping required signatures can trigger Anthropic API errors",
  ],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      if (g.callsite) {
        const src = readProjectSource(ctx, g.callsite.file);
        if (src && /clear_thinking/.test(stripCodeComments(src, g.callsite.language))) continue;
      }
      const anth = cashEventsOf(g).filter((e) => e.event.provider === "anthropic" && e.event.reasoningTokens > 0 && Boolean(e.event.traceId));
      if (anth.length < 12) continue;
      const byTrace = new Map<string, typeof anth>();
      for (const pe of anth) {
        const tid = pe.event.traceId!;
        const list = byTrace.get(tid);
        if (list) list.push(pe);
        else byTrace.set(tid, [pe]);
      }
      const qualifying = [];
      for (const steps of byTrace.values()) {
        if (steps.length >= 6) qualifying.push(...steps);
      }
      if (qualifying.length < 12) continue;

      out.push(
        makePoolFinding({
          rule: l211ClearThinkingHistoryPool,
          featureKey: g.featureKey,
          title: `Multi-turn Anthropic thinking runs (${qualifying.length} steps) accumulating thinking history`,
          severity: "low",
          spendMicroUsd: sumMicroUsd(qualifying),
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${qualifying.length} multi-turn Anthropic thinking steps`],
          formula: "anthropic_clear_thinking_history_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l212LossyToolOutputTruncationPool: TrimToRule = defineRule({
  ruleId: "L2-12",
  rootKey: "lossy_tool_output_truncation_pool",
  uxLevel: "L2",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Irreversible Hard Truncation on Tool Output (Quality & Retry Risk · L2)",
      mechanism:
        "Slicing raw tool output directly (e.g., `.slice(0, 4000)`) without a structured summary or recoverable handle discards tail evidence, causing hallucinated answers or extra model retries.",
      actionSummary:
        "Replace blind hard `.slice()` truncation with lossless `toModelOutput` field projection (L0-29) or a recoverable offload handle (L1-10).",
      steps: [
        "Audit `.slice(0, N)` / `.substring(0, N)` on tool output payloads for silent data loss",
        "Prefer schema-aware projection or paginated/recoverable retrieval and verify recall in `trimto bench`",
      ],
      verifyNote: "Quality-sensitive (L2) — blind truncation drops key evidence and often causes retries.",
    },
    zh: {
      title: "对工具输出做不可恢复的硬截断（存在漏答与重跑风险 · L2）",
      mechanism:
        "直接对工具返回字符串做 `.slice(0, N)` 硬截断且无恢复手段，会静默丢弃后半段关键证据，导致模型漏答、编造或反复重试。",
      actionSummary: "用无损字段投影（L0-29）或可恢复外部句柄（L1-10）替代盲目硬截断，并在 `trimto bench` 验证。",
      steps: [
        "排查工具层对输出直接做 `.slice(0, N)` / `.substring(0, N)` 的位置",
        "改为按字段投影或分页/句柄按需取回，避免丢失关键业务证据",
      ],
      verifyNote: "质量敏感（L2）— 不可恢复截断容易导致漏答、编造或用户反复追问。",
    },
  },
  falsePositiveGuards: [
    "Requires `.slice(0, N)` or `.substring(0, N)` applied directly to `JSON.stringify(toolResult/output/result)` inside a tool/agent file without a retrieval handle",
  ],
  qualityRisks: [
    "Hard truncation discards critical tail evidence, leading to incomplete answers, hallucinations, or expensive user retries",
  ],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const pat = /JSON\.stringify\s*\([^)\n]{1,60}\)\s*\.\s*(?:slice|substring)\s*\(\s*0\s*,\s*\d[\d_]*\s*\)/;
      const line = findMatchLine(src, pat);
      if (line < 0) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l212LossyToolOutputTruncationPool,
          featureKey: fk,
          title: `Irreversible JSON.stringify(...).slice(0, N) truncation detected (${cs.file}:${line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line} (lossy JSON.stringify(...).slice truncation)`],
          formula: "lossy_tool_truncation_quality_risk",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l213ImageResolutionDownscalingPool: TrimToRule = defineRule({
  ruleId: "L2-13",
  rootKey: "image_resolution_downscaling_pool",
  uxLevel: "L2",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["openai", "anthropic", "google"],
  copy: {
    en: {
      title: "High-Resolution Vision Inputs (`detail: 'high'` / `mediaResolution: 'high'` · L2 Pool)",
      mechanism:
        "Sending every image with high visual resolution multiplies vision input tokens. Lowering resolution can save tokens on coarse classification tasks, but hurts fine-grained OCR, chart reading, and UI grounding.",
      actionSummary:
        "Test `detail: 'low'` or `medium` resolution only on coarse image tasks via paired `trimto bench` with OCR/chart critical cases.",
      steps: [
        "Separate coarse visual classification routes from fine-grained OCR/chart/UI routes",
        "Benchmark lower image resolution on `trimto bench` before changing production settings",
      ],
      verifyNote: "Quality-sensitive (L2) — lowering image resolution degrades small text OCR, chart numbers, and UI element detection.",
    },
    zh: {
      title: "全量高分辨率图像输入（`detail: 'high'` / `mediaResolution: 'high'` · L2）",
      mechanism:
        "对所有视觉请求固定开启高分辨率会显著增加图像 Token 消耗。粗粒度分类任务可评估降分辨率，但细粒度 OCR、图表读数和 UI 定位对清晰度高度敏感。",
      actionSummary: "仅对粗粒度视觉分类在 `trimto bench` 评测降分辨率效果，细粒度 OCR/图表场景保持高分辨率。",
      steps: [
        "区分粗分类视觉任务与 OCR/图表/UI 定位等精细任务",
        "在 `trimto bench` 加入小字、数字图表等核心用例验证后再决定是否降分辨率",
      ],
      verifyNote: "质量敏感（L2）— 降分辨率会导致小字 OCR、图表读数和 UI 坐标定位出错。",
    },
  },
  falsePositiveGuards: ["Triggers only on explicit `detail: 'high'` or `mediaResolution: 'high'` / `media_resolution: 'high'`"],
  qualityRisks: [
    "Lowering image resolution degrades OCR on small text, chart numbers, dense tables, object counting, and UI grounding",
  ],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const pat = /(?:detail|mediaResolution|media_resolution)\s*:\s*['"]high['"]/;
      const line = findMatchLine(src, pat);
      if (line < 0) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l213ImageResolutionDownscalingPool,
          featureKey: fk,
          title: `High-resolution vision input configured (${cs.file}:${line}) — L2 bench candidate`,
          severity: "low",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line} (high image/media resolution)`],
          formula: "high_resolution_vision_spend_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l214VideoFpsAudioReductionPool: TrimToRule = defineRule({
  ruleId: "L2-14",
  rootKey: "video_fps_audio_reduction_pool",
  uxLevel: "L2",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["google", "openai"],
  copy: {
    en: {
      title: "High-FPS Video Sampling Rate Configured (`fps >= 2` · L2 Pool)",
      mechanism:
        "Sampling video at >=2 FPS multiplies visual frame tokens linearly with video duration. Lowering FPS reduces tokens, but can miss brief visual transitions or rapid actions.",
      actionSummary:
        "Prefer Agentic Video inspection (L1-21) for targeted lookup, or benchmark lower FPS on `trimto bench` with transient-event test cases.",
      steps: [
        "Verify whether the workflow needs dense frame sampling or targeted event lookup",
        "Benchmark lower FPS on `trimto bench` ensuring brief visual cues and audio context are preserved",
      ],
      verifyNote: "Quality-sensitive (L2) — lowering FPS can miss short visual events and break continuity.",
    },
    zh: {
      title: "视频高帧率采样（`fps >= 2` · L2 支出池）",
      mechanism:
        "按 >=2 FPS 采样视频会让帧 Token 随视频时长成倍增长。降低 FPS 能省输入费，但可能漏掉短暂画面变化或快速动作。",
      actionSummary: "定点查找优先评估 Agentic Video（L1-21）；如需降帧率，须在 `trimto bench` 验证短事件召回。",
      steps: [
        "确认业务是否真正需要高密帧采样，还是只需要定点事件检测",
        "在 `trimto bench` 验证降低 FPS 后短暂画面和口播线索无遗漏",
      ],
      verifyNote: "质量敏感（L2）— 降帧率或删音轨会导致短暂事件漏检和上下文断裂。",
    },
  },
  falsePositiveGuards: ["Triggers only on explicit numeric `fps` >= 2 in video processing code"],
  qualityRisks: [
    "Lowering video FPS or dropping audio can miss transient visual events, break temporal continuity, and lose spoken context",
  ],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const m = /\b(?:fps|frameRate|framesPerSecond)\s*[:=]\s*(\d+(?:\.\d+)?)/.exec(src);
      if (!m || Number(m[1]!) < 2) continue;
      if (!/video|frame|mp4|webm|media/i.test(src)) continue;

      const line = findMatchLine(src, /\b(?:fps|frameRate|framesPerSecond)\s*[:=]\s*\d+/);
      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l214VideoFpsAudioReductionPool,
          featureKey: fk,
          title: `Video sampling configured at ${m[1]} FPS (${cs.file}:${line}) — L2 bench candidate`,
          severity: "low",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: line > 0 ? line : cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line > 0 ? line : cs.line} (video fps=${m[1]})`],
          formula: "video_high_fps_spend_pool",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l217AggressiveSemanticCacheRisk: TrimToRule = defineRule({
  ruleId: "L2-17",
  rootKey: "aggressive_semantic_cache_risk",
  uxLevel: "L2",
  defaultEvidence: "A",
  category: "D1_CACHE",
  providers: ["all"],
  copy: {
    en: {
      title: "Unscoped / Low-Threshold Semantic Cache Reusing Final Answers (Accuracy & Leak Risk · L2)",
      mechanism:
        "Returning cached final LLM answers solely on embedding similarity (e.g., `similarity >= 0.80`) without tenant/version partitioning risks returning wrong answers on subtly different queries or leaking data across tenants.",
      actionSummary:
        "Enforce strict tenant + permission + data-version isolation and raise/calibrate similarity thresholds on `trimto bench`.",
      steps: [
        "Include `tenantId`, `permissionScope`, and `dataVersion` as hard equality filters before similarity matching",
        "Benchmark false-positive cache hits on adversarial near-duplicate pairs in `trimto bench`",
      ],
      verifyNote: "Quality & security risk (L2) — never reuse semantic cache answers across tenants or stale data versions.",
    },
    zh: {
      title: "激进语义缓存直接复用旧回答（存在串答与跨租户风险 · L2）",
      mechanism:
        "仅凭向量相似度阈值（如 `similarity >= 0.80`）就直接返回缓存的最终回答且缺少租户/版本强隔离，极易出现相似问法张冠李戴甚至跨租户数据泄露。",
      actionSummary: "强制加入租户、权限与数据版本精确过滤，并在 `trimto bench` 用近义反例测试误命中率。",
      steps: [
        "在向量检索前强制按 `tenantId`、`permissionScope` 与 `dataVersion` 精确过滤",
        "构造语义相近但答案不同的对抗用例，在 `trimto bench` 校准相似度阈值",
      ],
      verifyNote: "质量与安全风险（L2）— 严禁跨租户或跨数据版本复用最终回答。",
    },
  },
  falsePositiveGuards: [
    "Triggers only when semantic cache code checks `similarity >= 0.x` (<=0.92) without `tenantId`/`orgId`/`brandId`/`workspaceId` scoping in the lookup window",
  ],
  qualityRisks: [
    "Low-threshold semantic cache reuse returns wrong answers for subtly different queries (e.g., different dates, amounts, or negations)",
    "Missing tenant/permission scoping creates severe cross-tenant data leakage risk",
  ],
  evaluate(ctx) {
    const out = [];
    const seen = new Set<string>();
    for (const cs of ctx.scan.callsites) {
      if (seen.has(cs.file)) continue;
      seen.add(cs.file);
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const m = /(?:cosineSimilarity|semanticCache|similarity)\s*(?:>=|>)\s*(0\.\d+)/.exec(src);
      if (!m || Number(m[1]!) > 0.92) continue;
      if (/tenantId|tenant_id|orgId|org_id|workspaceId|brandId/.test(src)) continue;

      const line = findMatchLine(src, /(?:cosineSimilarity|semanticCache|similarity)\s*(?:>=|>)\s*0\.\d+/);
      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l217AggressiveSemanticCacheRisk,
          featureKey: fk,
          title: `Unscoped semantic cache threshold (${m[1]}) without tenant isolation (${cs.file}:${line})`,
          severity: "high",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: line > 0 ? line : cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line > 0 ? line : cs.line} (similarity >= ${m[1]} without tenant filter)`],
          formula: "unscoped_semantic_cache_quality_security_risk",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const L2_QUALITY_SENSITIVE_RULES: readonly TrimToRule[] = [
  l202AdaptiveModelRouting,
  l207ExcessiveMaxOutputTokens,
  l208SystemPromptPruningPool,
  l211ClearThinkingHistoryPool,
  l212LossyToolOutputTruncationPool,
  l213ImageResolutionDownscalingPool,
  l214VideoFpsAudioReductionPool,
  l217AggressiveSemanticCacheRisk,
];

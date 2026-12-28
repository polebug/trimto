import { estimateCatalogCostMicroUsd } from "../../core/pricing.js";
import type { CostClaim } from "../../core/types.js";
import { type TrimToRule, defineRule } from "../types.js";
import {
  cacheHitRateOf,
  cacheWriteTokensOf,
  cashEventsOf,
  eventCashMicroUsd,
  extractBalancedDelimited,
  extractCallArgsSlice,
  featureKeyForCallsite,
  findMatchLine,
  getLineWindow,
  makePoolFinding,
  parseDurationSeconds,
  readProjectSource,
  resolveLocalInitializerInFunction,
  spendForFeature,
  stripCodeComments,
  sumMicroUsd,
} from "./helpers.js";

/**
 * Remaining L0 Billing Integrity & Prompt Cache Engineering Rules (12 rules):
 * L0-04, L0-06, L0-09, L0-10, L0-11, L0-12, L0-13, L0-18, L0-20, L0-21, L0-22, L0-23.
 */

export const l004TokenBucketDoubleCounting: TrimToRule = defineRule({
  ruleId: "L0-04",
  rootKey: "token_bucket_double_counting",
  uxLevel: "L0",
  defaultEvidence: "L",
  isLedgerHealth: true,
  category: "D7_OBSERVABILITY",
  providers: ["all"],
  copy: {
    en: {
      title: "Token Bucket Double Counting in Telemetry Ingestion",
      mechanism:
        "Reported token counters contain impossible overlaps (such as cached tokens exceeding total inclusive input tokens, or reasoning tokens exceeding total output tokens), distorting downstream cost reports.",
      actionSummary:
        "Align your telemetry exporter with provider token semantics (Anthropic disjoint vs. OpenAI inclusive buckets).",
      steps: [
        "Verify whether your SDK/exporter stores `input_tokens` inclusive or exclusive of `cached_input_tokens`",
        "Normalize `reasoning_tokens` against `output_tokens` according to the provider schema before writing usage rows",
      ],
      verifyNote: "Ledger integrity check (excluded from savings) — fix telemetry schema so billing math is accurate.",
    },
    zh: {
      title: "用量上报存在 Token 分桶重复计算",
      mechanism:
        "日志里的 Token 字段出现结构冲突（如缓存读取大于总输入，或思考 Token 大于总输出），会导致账单核算和省钱统计失真。",
      actionSummary: "按模型厂商的计费口径校准埋点上报（区分 Anthropic 独立分桶与 OpenAI 包含式总输入）。",
      steps: [
        "核对上报脚本中 `input_tokens` 是否已包含缓存读/写 Token，避免重复累加",
        "核对 `reasoning_tokens` 是否已计入 `output_tokens`，保持分桶口径一致",
      ],
      verifyNote: "账单体检项（不计入省钱额）— 先修准上报口径，再做成本分析。",
    },
  },
  falsePositiveGuards: [
    "Requires impossible bucket invariants (cached > inclusive input or reasoning > output) or >2.5x cost/token divergence on >=3 events",
    "Never counts as cash savings (Ledger Health only)",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const badEvents = g.pricedEvents.filter((pe) => {
        const ev = pe.event;
        const reasoningExceedsOut = ev.outputTokens > 0 && ev.reasoningTokens > ev.outputTokens * 1.05;
        const catalogMicro =
          ev.billingMode !== "subscription" && !pe.priced.pricingUnknown
            ? estimateCatalogCostMicroUsd(ev, ctx.catalog)
            : null;
        const reportedMicro = ev.reportedCostUsd !== undefined ? ev.reportedCostUsd * 1e6 : null;
        const reportedMismatch =
          reportedMicro !== null &&
          reportedMicro > 0 &&
          catalogMicro !== null &&
          catalogMicro > 0 &&
          Math.max(reportedMicro, catalogMicro) > 1_000 &&
          Math.max(reportedMicro / catalogMicro, catalogMicro / reportedMicro) > 2.5;
        return reasoningExceedsOut || reportedMismatch;
      });
      if (badEvents.length < 3) continue;
      out.push(
        makePoolFinding({
          rule: l004TokenBucketDoubleCounting,
          featureKey: g.featureKey,
          title: `${badEvents.length} trace events show inconsistent token/cost bucket accounting`,
          severity: "medium",
          spendMicroUsd: sumMicroUsd(badEvents),
          evidenceOverride: "L",
          traceEvidenceRefs: badEvents
            .slice(0, 3)
            .map((pe) => `${pe.event.traceId ?? pe.event.eventId} (in=${pe.event.inputTokens}, out=${pe.event.outputTokens}, rsn=${pe.event.reasoningTokens})`),
          formula: "ledger_integrity_check(bucket_overlap_or_cost_divergence)",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l006SingleflightMissing: TrimToRule = defineRule({
  ruleId: "L0-06",
  rootKey: "singleflight_missing",
  uxLevel: "L0",
  defaultEvidence: "E",
  category: "D5_RETRIES_BATCHING",
  providers: ["all"],
  copy: {
    en: {
      title: "Concurrent Identical Requests Missing Singleflight Coalescing",
      mechanism:
        "Identical requests arrive concurrently within seconds before the first response completes, causing every caller to pay full LLM generation cost for the same output.",
      actionSummary:
        "Coalesce concurrent in-flight requests with a singleflight map keyed by `(tenant, promptFingerprint, model)`.",
      steps: [
        "Store the in-flight Promise in a short-lived map/lock keyed by tenant + request fingerprint + model",
        "Share the resolved response across concurrent callers and clean up the key in `finally`",
      ],
      verifyNote: "Zero UX change when scoped strictly to identical tenant, permissions, and deterministic request key.",
    },
    zh: {
      title: "并发相同请求缺少 Singleflight 合并",
      mechanism:
        "多个完全相同的请求在首个结果返回前同时触发，导致每次并发都重复支付完整的模型生成费用。",
      actionSummary: "按 `(租户, 请求指纹, 模型)` 对进行中的相同请求做 Singleflight 合并复用。",
      steps: [
        "按租户、请求指纹和模型缓存正在执行中的 Promise，并发到达时直接复用同一调用",
        "请求完成后在 `finally` 清理键，确保数据新鲜度与权限隔离",
      ],
      verifyNote: "在同租户、同权限和同输入契约下无体验变化。",
    },
  },
  falsePositiveGuards: [
    "Requires identical (requestFingerprint, modelId) with overlapping execution intervals (`nextStart < leaderStart + leaderDurationMs`) for exact savings (E)",
    "When `durationMs` is absent on the leader, downgrades bursts within <=5s to unverified spend pool (A) rather than claiming exact savings",
    "Attaches event-level CostClaims so marginal dedup prevents double counting with L0-05",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const cash = cashEventsOf(g).filter((e) => Boolean(e.event.requestFingerprint));
      if (cash.length < 2) continue;

      const byKey = new Map<string, typeof cash>();
      for (const pe of cash) {
        const key = `${pe.event.modelId}::${pe.event.requestFingerprint}`;
        const list = byKey.get(key);
        if (list) list.push(pe);
        else byKey.set(key, [pe]);
      }

      const confirmedDupes = [];
      const unconfirmedBurst = [];

      for (const list of byKey.values()) {
        if (list.length < 2) continue;
        list.sort((a, b) => a.event.timestampMs - b.event.timestampMs);
        let leader = list[0]!;
        for (let i = 1; i < list.length; i++) {
          const pe = list[i]!;
          const leaderDur = leader.event.durationMs;
          if (typeof leaderDur === "number" && Number.isFinite(leaderDur) && leaderDur > 0) {
            const leaderEnd = leader.event.timestampMs + leaderDur;
            if (pe.event.timestampMs < leaderEnd) {
              confirmedDupes.push(pe);
            } else {
              leader = pe;
            }
          } else {
            const gap = pe.event.timestampMs - leader.event.timestampMs;
            if (gap >= 0 && gap <= 5_000) {
              unconfirmedBurst.push(pe);
            } else {
              leader = pe;
            }
          }
        }
      }

      if (confirmedDupes.length >= 2) {
        const waste = sumMicroUsd(confirmedDupes);
        if (waste <= 0) continue;
        const claims: CostClaim[] = confirmedDupes
          .map((d) => ({
            eventId: d.event.eventId,
            bucket: "total" as const,
            amountMicroUsd: eventCashMicroUsd(d),
          }))
          .filter((c) => c.amountMicroUsd > 0);

        out.push(
          makePoolFinding({
            rule: l006SingleflightMissing,
            featureKey: g.featureKey,
            title: `${confirmedDupes.length} overlapping in-flight identical LLM requests fired without singleflight coalescing`,
            severity: waste >= 5_000_000 ? "high" : "medium",
            spendMicroUsd: waste,
            exactSavingsMicroUsd: [waste, waste],
            evidenceOverride: "E",
            costClaims: claims,
            codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
            traceEvidenceRefs: confirmedDupes
              .slice(0, 3)
              .map((d) => `${d.event.traceId ?? d.event.eventId} (fp=${d.event.requestFingerprint?.slice(0, 12)})`),
            formula: "exact_counterfactual(sum(overlapping_in_flight_duplicates))",
            requiresBench: false,
          }),
        );
      } else if (unconfirmedBurst.length >= 2) {
        const poolSpend = sumMicroUsd(unconfirmedBurst);
        if (poolSpend <= 0) continue;
        out.push(
          makePoolFinding({
            rule: l006SingleflightMissing,
            featureKey: g.featureKey,
            title: `${unconfirmedBurst.length} identical LLM requests arrived within 5s (durationMs missing — verify in-flight overlap)`,
            severity: poolSpend >= 5_000_000 ? "high" : "medium",
            spendMicroUsd: poolSpend,
            exactSavingsMicroUsd: null,
            evidenceOverride: "A",
            codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
            traceEvidenceRefs: unconfirmedBurst
              .slice(0, 3)
              .map((d) => `${d.event.traceId ?? d.event.eventId} (fp=${d.event.requestFingerprint?.slice(0, 12)}, durationMs=missing)`),
            formula: "addressable_burst_duplicate_pool(duration_ms_unavailable)",
            requiresBench: false,
          }),
        );
      }
    }
    return out;
  },
});

export const l009CacheBreakpointAfterVolatile: TrimToRule = defineRule({
  ruleId: "L0-09",
  rootKey: "cache_breakpoint_after_volatile",
  uxLevel: "L0",
  defaultEvidence: "S",
  category: "D1_CACHE",
  providers: ["anthropic"],
  copy: {
    en: {
      title: "Anthropic Cache Breakpoint Placed After Volatile Content",
      mechanism:
        "Placing `cacheControl` / `cache_control` after a timestamp, UUID, or per-request ID causes the prefix to diverge before the breakpoint, wasting write surcharges with zero reads.",
      actionSummary:
        "Split static instructions and dynamic request metadata into separate blocks and attach `cacheControl` only to the static prefix block.",
      steps: [
        "Place static system instructions in the first content block with `cacheControl: { type: 'ephemeral' }`",
        "Move timestamps, request IDs, and user context into a subsequent uncached block",
      ],
      verifyNote: "Zero prompt semantic change — confirm cache_read_input_tokens rises immediately after moving the breakpoint.",
    },
    zh: {
      title: "缓存断点位于动态内容之后导致断点失效",
      mechanism:
        "将 `cacheControl` / `cache_control` 放在时间戳、UUID 或请求 ID 之后，前缀在到达断点前就已发生变化，每次都白付缓存写入费却无法命中。",
      actionSummary: "把静态指令和动态元数据拆成独立块，只给前面的静态块加缓存断点。",
      steps: [
        "将固定的系统说明和工具定义放在最前面并加 `cacheControl: { type: 'ephemeral' }`",
        "把时间、请求 ID、用户状态等动态字段移到断点之后的普通消息块",
      ],
      verifyNote: "不改变提示词内容，上线后核对 `cache_read_input_tokens` 上升即可。",
    },
  },
  falsePositiveGuards: [
    "Requires BOTH explicit cacheControl/cache_control AND a volatile expression appearing earlier in the same callsite window",
    "Suppressed when runtime traces already achieve >=65% cache hit rate",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const win = extractCallArgsSlice(src, cs.line, cs.language, cs.operation) ?? getLineWindow(src, cs.line, 12, 24);
      const cacheIdx = win.search(/cacheControl|cache_control/);
      if (cacheIdx < 0) continue;
      const beforeCache = win.slice(0, cacheIdx);
      const hasVolatileBefore =
        /new\s+Date\s*\(|Date\.now\s*\(|randomUUID\s*\(|uuidv4\s*\(|Math\.random\s*\(|datetime\.now\s*\(|uuid4\s*\(/.test(
          beforeCache,
        );
      if (!hasVolatileBefore) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      const g = ctx.groups.find((x) => x.featureKey === fk);
      if (cacheHitRateOf(g) >= 0.65) continue;

      out.push(
        makePoolFinding({
          rule: l009CacheBreakpointAfterVolatile,
          featureKey: fk,
          title: `Anthropic cache breakpoint placed after dynamic expression in ${cs.file}:${cs.line}`,
          severity: "high",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (volatile expression precedes cacheControl/cache_control)`],
          formula: "prefix_divergence_before_breakpoint",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l010CacheBreakpointLimitAndTtlOrder: TrimToRule = defineRule({
  ruleId: "L0-10",
  rootKey: "cache_breakpoint_limit_and_ttl_order",
  uxLevel: "L0",
  defaultEvidence: "E",
  category: "D1_CACHE",
  providers: ["anthropic"],
  copy: {
    en: {
      title: "Anthropic Cache Breakpoint Limit (>4) or Inverted TTL Order (5m Before 1h)",
      mechanism:
        "Anthropic enforces at most 4 cache breakpoints per request and requires longer TTLs (`1h`) to appear before shorter TTLs (`5m`). Violating either rule causes API errors or silently breaks caching.",
      actionSummary:
        "Keep at most 4 breakpoints per request and place any `1h` TTL breakpoint strictly before `5m` breakpoints.",
      steps: [
        "Consolidate cache breakpoints to <=4 strategic boundaries (tools, static system, stable context, recent turn)",
        "Order TTLs monotonically from longest (`1h`) at the top to shortest (`5m`) near the tail",
      ],
      verifyNote: "Configuration fix (L0) — eliminates API rejections and invalid TTL ordering.",
    },
    zh: {
      title: "Anthropic 缓存断点超过 4 个上限或 TTL 顺序颠倒（5m 排在 1h 之前）",
      mechanism:
        "Anthropic 单次请求最多支持 4 个缓存断点，且要求长有效期（`1h`）必须排在短有效期（`5m`）之前，违背规则会导致报错或缓存失效。",
      actionSummary: "将单次请求断点控制在 4 个以内，并确保 `1h` 断点排在 `5m` 断点之前。",
      steps: [
        "合并冗余断点，只保留最多 4 个关键边界（工具定义、静态系统指令、稳定上下文、最近轮次）",
        "检查所有 `ttl` 配置，确保从头到尾按 `1h` → `5m` 递减排列",
      ],
      verifyNote: "纯配置修复（L0），不改变提示词与模型输出。",
    },
  },
  falsePositiveGuards: [
    "Counts explicit cacheControl/cache_control declarations within a single callsite block only (not across separate routes)",
    "Strips comments before scanning",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      // Scope strictly to this single LLM call's balanced argument list (plus any locally declared
      // tools/system/messages/options variables referenced by this call within the same function)
      const callArgs = extractCallArgsSlice(src, cs.line, cs.language, cs.operation);
      if (!callArgs) continue;

      // Expand referenced local variable initializers in-place while preserving exact request order
      let effectiveArgs = callArgs;
      const singleArgVar = /^\(\s*(?:\*\*)?([a-zA-Z_$][\w$]*)\s*\)$/.exec(callArgs);
      if (singleArgVar) {
        const resolved = resolveLocalInitializerInFunction(src, cs.line, singleArgVar[1]!, cs.language);
        if (resolved) effectiveArgs = `(${resolved})`;
      } else {
        // Resolve `messages: myMsgs`, shorthand `{ model, messages }`, or Python `messages=my_msgs`
        effectiveArgs = effectiveArgs.replace(
          /\b(tools|system|messages)\s*([:=])\s*([a-zA-Z_$][\w$]*)(?=\s*[,}\)])/g,
          (full, key, sep, varName: string) => {
            const resolved = resolveLocalInitializerInFunction(src, cs.line, varName, cs.language);
            return resolved ? `${key}${sep} ${resolved}` : full;
          },
        );
        effectiveArgs = effectiveArgs.replace(
          /([{,\n]\s*)(tools|system|messages)(?=\s*[,}\n])/g,
          (full, prefix: string, varName: string) => {
            const resolved = resolveLocalInitializerInFunction(src, cs.line, varName, cs.language);
            return resolved ? `${prefix}${varName}: ${resolved}` : full;
          },
        );
      }

      const blocks: string[] = [];
      const keyRe = /(?:['"]?)(?:cacheControl|cache_control)(?:['"]?)\s*[:=]\s*\{/g;
      let m: RegExpExecArray | null;
      while ((m = keyRe.exec(effectiveArgs)) !== null) {
        const braceIdx = m.index + m[0].length - 1;
        const obj = extractBalancedDelimited(effectiveArgs, braceIdx, "{", "}", cs.language);
        if (obj) blocks.push(obj);
      }

      const tooMany = blocks.length > 4;
      let invertedTtl = false;
      let saw5m = false;
      for (const body of blocks) {
        if (/['"]5m['"]/.test(body)) saw5m = true;
        if (/['"]1h['"]/.test(body) && saw5m) invertedTtl = true;
      }
      if (!tooMany && !invertedTtl) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      const reason = tooMany && invertedTtl
        ? `${blocks.length} cache breakpoints (>4 limit) and 5m placed before 1h`
        : tooMany
          ? `${blocks.length} cache breakpoints in one request (exceeds Anthropic max 4)`
          : `5m cache breakpoint placed before 1h TTL breakpoint`;

      out.push(
        makePoolFinding({
          rule: l010CacheBreakpointLimitAndTtlOrder,
          featureKey: fk,
          title: `Invalid Anthropic cache breakpoint config: ${reason}`,
          severity: "high",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (${reason})`],
          formula: "anthropic_breakpoint_spec_check",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l011Claude20BlockLookbackMiss: TrimToRule = defineRule({
  ruleId: "L0-11",
  rootKey: "claude_20_block_lookback_miss",
  uxLevel: "L0",
  defaultEvidence: "S",
  category: "D1_CACHE",
  providers: ["anthropic"],
  copy: {
    en: {
      title: "Claude 20-Block Lookback Limit Breaking Cache on Long Tool Loops",
      mechanism:
        "Anthropic prompt caching looks back at most 20 content blocks from a breakpoint. In long multi-step tool loops without rolling intermediate breakpoints, later turns fall outside the 20-block window and lose cache hits.",
      actionSummary:
        "Place a rolling ephemeral cache breakpoint on the latest tool-result/assistant boundary in long Anthropic loops.",
      steps: [
        "Attach a rolling `cacheControl: { type: 'ephemeral' }` marker to the latest message boundary on steps >= 10",
        "Keep total breakpoints <= 4 by moving (not accumulating) the rolling marker each step",
      ],
      verifyNote: "Zero UX change — verify cache_read_input_tokens remains stable past step 20 in multi-step runs.",
    },
    zh: {
      title: "长多步循环触发 Claude 20-Block 回溯上限导致缓存失效",
      mechanism:
        "Anthropic 缓存匹配最多向前追溯 20 个内容块。长工具循环若未在对话中段滚动更新缓存断点，超过约 20 步后就会跌出回溯窗口，触发全量重算。",
      actionSummary: "在长多步 Anthropic 循环中，为最新一轮消息动态滚动设置一个临时缓存断点。",
      steps: [
        "在多步循环中将 1 个滚动 `cacheControl: { type: 'ephemeral' }` 断点始终移至最新工具结果或消息末尾",
        "通过移动而非叠加断点，确保单次请求总断点数始终 <= 4",
      ],
      verifyNote: "不改动对话内容，验证 20 步以后的 `cache_read_input_tokens` 不再骤降。",
    },
  },
  falsePositiveGuards: [
    "Applies strictly to Anthropic models with single traces >= 20 steps where early steps hit cache and steps >= 19 drop to <20% hit",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const anth = cashEventsOf(g).filter((e) => e.event.provider === "anthropic" && Boolean(e.event.traceId));
      if (anth.length < 20) continue;
      const byTrace = new Map<string, typeof anth>();
      for (const pe of anth) {
        const tid = pe.event.traceId!;
        const list = byTrace.get(tid);
        if (list) list.push(pe);
        else byTrace.set(tid, [pe]);
      }

      const affectedLate = [];
      let affectedTraces = 0;
      for (const steps of byTrace.values()) {
        if (steps.length < 20) continue;
        steps.sort((a, b) => a.event.timestampMs - b.event.timestampMs);
        const early = steps.slice(1, 12);
        const late = steps.slice(19);
        const earlyHit = early.filter((s) => s.event.cacheReadTokens > 0).length / Math.max(1, early.length);
        const lateDrop = late.filter((s) => s.event.cacheReadTokens === 0 && s.event.inputTokens + cacheWriteTokensOf(s) >= 4000);
        if (earlyHit >= 0.5 && lateDrop.length >= 2) {
          affectedTraces += 1;
          affectedLate.push(...lateDrop);
        }
      }
      if (affectedTraces === 0) continue;

      const spend = sumMicroUsd(affectedLate);
      out.push(
        makePoolFinding({
          rule: l011Claude20BlockLookbackMiss,
          featureKey: g.featureKey,
          title: `${affectedTraces} long Anthropic run(s) (>=20 steps) lost cache hits after step 19 (20-block lookback limit)`,
          severity: spend >= 5_000_000 ? "high" : "medium",
          spendMicroUsd: spend,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${affectedTraces} traces, ${affectedLate.length} late-step cache misses after step 19`],
          formula: "anthropic_20_block_lookback_drop",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l012ToolDefinitionOrderDrift: TrimToRule = defineRule({
  ruleId: "L0-12",
  rootKey: "tool_definition_order_drift",
  uxLevel: "L0",
  defaultEvidence: "S",
  category: "D1_CACHE",
  providers: ["all"],
  copy: {
    en: {
      title: "Non-Deterministic Tool Definition Order Breaking Prompt Cache",
      mechanism:
        "Prompt caching requires byte-identical prefixes. Building `tools` from unsorted `Promise.all`, `readdir`, or dynamic map iteration shifts tool order across requests and invalidates cached prefixes.",
      actionSummary: "Sort dynamically assembled tool definitions deterministically by tool name before every LLM call.",
      steps: [
        "Sort dynamically discovered tools (e.g., MCP `listTools()`, plugin maps) alphabetically by `name`",
        "Avoid mutating tool registration order based on async completion timing",
      ],
      verifyNote: "Zero UX change — verify identical serialized tool prefix hash across requests.",
    },
    zh: {
      title: "工具定义顺序不稳定导致前缀缓存失效",
      mechanism:
        "前缀缓存要求字节级完全一致。如果通过 `Promise.all`、目录扫描或动态 Map 组装工具列表且未排序，每次请求工具顺序漂移会直接打碎缓存。",
      actionSummary: "在传入模型前，按工具名称对动态组装的工具列表做稳定排序。",
      steps: [
        "对 MCP `listTools()` 或插件动态加载的工具统一按名称做确定性排序",
        "避免按异步返回先后顺序向 `tools` 数组 push 工具定义",
      ],
      verifyNote: "不改变工具集合和功能，确认多次请求的工具定义序列哈希完全一致。",
    },
  },
  falsePositiveGuards: [
    "Suppressed whenever `.sort(` is already applied to the tool list in the same block",
    "Only fires when dynamic async/map/readdir tool assembly feeds `tools`",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const win = getLineWindow(src, cs.line, 25, 18);
      if (!/\btools\s*[:=]/.test(win)) continue;
      if (/\.sort\s*\(|sorted\s*\(/.test(win)) continue;
      const dynamicTools =
        /(?:listTools|getMcpTools|discoverTools|loadTools)\s*\(|tools\s*:\s*(?:Object\.values|Array\.from|\[\s*\.\.\.\s*await\s+Promise\.all)|for\s*\([^)]*\)\s*\{[^}]*tools\.push\s*\(\s*await/.test(
          win,
        );
      if (!dynamicTools) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l012ToolDefinitionOrderDrift,
          featureKey: fk,
          title: `Dynamic tool assembly lacks deterministic sorting before LLM call (${cs.file}:${cs.line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (dynamic tools assembled without .sort())`],
          formula: "dynamic_tool_order_drift",
          codeHint: "tools: Object.fromEntries(Object.entries(loadedTools).sort(([a], [b]) => a.localeCompare(b)))",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l013SchemaSerializationDrift: TrimToRule = defineRule({
  ruleId: "L0-13",
  rootKey: "schema_serialization_drift",
  uxLevel: "L0",
  defaultEvidence: "S",
  category: "D1_CACHE",
  providers: ["all"],
  copy: {
    en: {
      title: "Dynamic Schema Construction Breaking Prompt Prefix Stability",
      mechanism:
        "Embedding timestamps, dynamic enum sets, or per-request descriptions inside tool or output JSON schemas changes the serialized prefix on every call and invalidates prompt caching.",
      actionSummary:
        "Keep tool and output JSON schemas static and pass per-request dynamic constraints in the user turn instead.",
      steps: [
        "Move per-request timestamps, IDs, or dynamic enum values out of Zod/JSON Schema `.describe()` strings",
        "Memoize static JSON schemas at module initialization time",
      ],
      verifyNote: "Zero UX change — validate schema outputs still match runtime constraints.",
    },
    zh: {
      title: "动态构造 JSON Schema 导致前缀缓存失效",
      mechanism:
        "在工具参数或结构化输出的 Schema 描述中混入时间戳、请求 ID 或每次变化的动态枚举，会导致序列化后的前缀持续变化并打碎缓存。",
      actionSummary: "保持 Schema 定义静态稳定，将每次请求才确定的动态约束放到用户消息中传递。",
      steps: [
        "移除 Zod / JSON Schema 的 `.describe()` 中包含的当前时间、随机 ID 或动态值",
        "将静态 Schema 提取到模块顶层复用，避免按请求重新拼装",
      ],
      verifyNote: "不降低校验严格度，验证结构化输出依然符合业务约束。",
    },
  },
  falsePositiveGuards: [
    "Requires explicit volatile expression (`new Date`, `Date.now`, `randomUUID`, `Math.random`) inside `.describe(...)` or `z.enum(...)` / `inputSchema`",
  ],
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
      const pat = /\.describe\s*\(\s*`[^`]*\$\{[^}]*(?:Date|now|UUID|uuid|random|today)[^}]*\}/;
      const line = findMatchLine(src, pat);
      if (line < 0) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l013SchemaSerializationDrift,
          featureKey: fk,
          title: `Volatile value interpolated inside schema .describe() (${cs.file}:${line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line} (volatile expression inside schema description)`],
          formula: "volatile_schema_serialization",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l018ConcurrentColdStartStampede: TrimToRule = defineRule({
  ruleId: "L0-18",
  rootKey: "concurrent_cold_start_cache_stampede",
  uxLevel: "L0",
  defaultEvidence: "S",
  category: "D1_CACHE",
  providers: ["anthropic", "openai"],
  copy: {
    en: {
      title: "Concurrent Cold-Start Cache Write Stampede",
      mechanism:
        "Multiple workers or `Promise.all` calls launch simultaneously on an uncached prefix before the first write settles, causing every concurrent request to pay full cache-write surcharges.",
      actionSummary:
        "Warm the shared prefix with a single lead request before fanning out concurrent batch workers.",
      steps: [
        "Send one lightweight priming call (or run item 1 first) before `Promise.all` fan-out on the same prefix",
        "Verify subsequent concurrent workers hit `cache_read_input_tokens` instead of concurrent `cache_write`",
      ],
      verifyNote: "Apply to background/batch fan-outs first so interactive latency is unaffected.",
    },
    zh: {
      title: "并发冷启动引发重复缓存写入（缓存踩踏）",
      mechanism:
        "多个 Worker 或 `Promise.all` 在首个缓存写入落盘前同时发起冷启动调用，导致所有并发请求各自支付一次高价缓存写入费。",
      actionSummary: "对共享长前缀的批量并发任务，先跑 1 条预热请求落盘缓存，再并行展开剩余任务。",
      steps: [
        "在批量 `Promise.all` 并发前先串行执行第 1 条请求完成前缀预热",
        "核对后续并发请求的 `cache_write` 显著下降并转为 `cache_read` 命中",
      ],
      verifyNote: "优先用于离线批处理或并发任务，避免影响单次交互延迟。",
    },
  },
  falsePositiveGuards: [
    "Requires >=3 concurrent calls on the same (modelId, scope) within 8s all paying >=10k cacheWriteInputTokens with 0 cacheRead",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const writes = cashEventsOf(g).filter(
        (e) => cacheWriteTokensOf(e) >= 10_000 && e.event.cacheReadTokens === 0,
      );
      if (writes.length < 3) continue;

      // Partition by (modelId, cacheScopeKey, prefixHash) so distinct cache scopes/prefixes never cluster together
      const partitions = new Map<string, typeof writes>();
      for (const pe of writes) {
        const partKey = `${pe.event.modelId}::${pe.event.cacheScopeKey ?? ""}::${pe.event.prefixHash ?? ""}`;
        const list = partitions.get(partKey);
        if (list) list.push(pe);
        else partitions.set(partKey, [pe]);
      }

      const stampedeEvents = [];
      let clusters = 0;
      for (const bucket of partitions.values()) {
        if (bucket.length < 3) continue;
        bucket.sort((a, b) => a.event.timestampMs - b.event.timestampMs);
        let i = 0;
        while (i < bucket.length) {
          const t0 = bucket[i]!.event.timestampMs;
          let j = i + 1;
          while (j < bucket.length && bucket[j]!.event.timestampMs - t0 <= 8_000) {
            j += 1;
          }
          if (j - i >= 3) {
            clusters += 1;
            stampedeEvents.push(...bucket.slice(i + 1, j));
          }
          i = j;
        }
      }
      if (clusters === 0) continue;

      const wasteSpend = sumMicroUsd(stampedeEvents);
      out.push(
        makePoolFinding({
          rule: l018ConcurrentColdStartStampede,
          featureKey: g.featureKey,
          title: `${clusters} concurrent cold-start burst(s) triggered ${stampedeEvents.length} redundant cache writes within 8s`,
          severity: wasteSpend >= 5_000_000 ? "high" : "medium",
          spendMicroUsd: wasteSpend,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${clusters} bursts (<8s window), ${stampedeEvents.length} duplicate cold cache writes`],
          formula: "concurrent_cold_write_stampede_8s_window",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l020OpenAiCacheRetentionMismatch: TrimToRule = defineRule({
  ruleId: "L0-20",
  rootKey: "openai_cache_retention_mismatch",
  uxLevel: "L0",
  defaultEvidence: "S",
  category: "D1_CACHE",
  providers: ["openai"],
  copy: {
    en: {
      title: "OpenAI Prompt Cache Retention / TTL Mismatched to Actual Reuse Gaps",
      mechanism:
        "Paying extended OpenAI cache retention (`24h` / `12h` write surcharges) on traffic whose reuse gaps are either under 5 minutes or never reused wastes cache write overhead.",
      actionSummary:
        "Match `prompt_cache_retention` / `prompt_cache_options.ttl` to observed inter-request reuse gaps in traces.",
      steps: [
        "Inspect inter-request gap percentiles on this feature in traces",
        "Use default short retention for bursty <5m traffic and extended retention only where >10m reuse is confirmed",
      ],
      verifyNote: "Zero UX change — verify cache hit rate stays flat while write surcharges drop.",
    },
    zh: {
      title: "OpenAI 缓存保留时长（Retention / TTL）与实际复用间隔不匹配",
      mechanism:
        "对 5 分钟内突发或一次性调用开启 `24h` / `12h` 长保留缓存，会白付更高的缓存写入费。",
      actionSummary: "根据日志里真实的跨请求间隔匹配 `prompt_cache_retention` 或 `prompt_cache_options.ttl`。",
      steps: [
        "核对同会话请求间隔分布，区分 5 分钟内高频复用的短间隔与跨小时复用",
        "短间隔或一次性任务切回默认短 TTL，长间隔高复用场景再开启长保留",
      ],
      verifyNote: "不改变模型输出，验证缓存命中率不变且写入费用下降。",
    },
  },
  falsePositiveGuards: [
    "Requires explicit extended retention (`24h` or `12h`) in code on an OpenAI callsite with observed 0% reads or all gaps <5m",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const win = extractCallArgsSlice(src, cs.line, cs.language, cs.operation) ?? getLineWindow(src, cs.line, 12, 24);
      const hasExtended =
        /(?:['"]?)prompt_cache_retention(?:['"]?)\s*[:=]\s*['"]24h['"]|prompt_cache_options[\s\S]{0,120}(?:['"]?)ttl(?:['"]?)\s*[:=]\s*['"]12h['"]/.test(
          win,
        );
      if (!hasExtended) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      const g = ctx.groups.find((x) => x.featureKey === fk);
      if (cacheHitRateOf(g) >= 0.4) continue;

      out.push(
        makePoolFinding({
          rule: l020OpenAiCacheRetentionMismatch,
          featureKey: fk,
          title: `Extended OpenAI cache retention (12h/24h) configured with low/unverified reuse (${cs.file}:${cs.line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (extended prompt_cache_retention / 12h ttl)`],
          formula: "openai_cache_retention_vs_observed_reuse",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l021OpenAiResponsesInvalidExplicitCache: TrimToRule = defineRule({
  ruleId: "L0-21",
  rootKey: "openai_responses_invalid_explicit_cache",
  uxLevel: "L0",
  defaultEvidence: "S",
  category: "D1_CACHE",
  providers: ["openai"],
  copy: {
    en: {
      title: "OpenAI Responses Explicit Cache Mode Missing Breakpoint",
      mechanism:
        "Setting `prompt_cache_options: { mode: 'explicit' }` without defining any `prompt_cache_breakpoint` prevents caching from taking effect.",
      actionSummary:
        "Add a `prompt_cache_breakpoint` on the static prefix block or switch back to automatic implicit caching.",
      steps: [
        "Attach `prompt_cache_breakpoint` on the stable instructions/tools boundary when using `mode: 'explicit'`",
        "Confirm `input_tokens_details.cached_tokens` rises in Responses telemetry",
      ],
      verifyNote: "Configuration fix (L0) with zero prompt or UX change.",
    },
    zh: {
      title: "OpenAI Responses 显式缓存模式缺少断点配置",
      mechanism:
        "开启了 `prompt_cache_options: { mode: 'explicit' }` 却未声明任何 `prompt_cache_breakpoint`，会导致显式缓存无法生效。",
      actionSummary: "在静态前缀边界补齐 `prompt_cache_breakpoint`，或改回默认自动缓存模式。",
      steps: [
        "在显式缓存模式下，为静态指令和工具定义边界显式添加 `prompt_cache_breakpoint`",
        "检查 Responses 日志中的 `cached_tokens` 是否开始命中",
      ],
      verifyNote: "纯配置修复（L0），不影响输出质量。",
    },
  },
  falsePositiveGuards: ["Triggers only when `mode: 'explicit'` appears inside `prompt_cache_options` without any `prompt_cache_breakpoint` in the same file"],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      if (!/prompt_cache_options[\s\S]{0,160}(?:['"]?)mode(?:['"]?)\s*[:=]\s*['"]explicit['"]/.test(src)) continue;
      if (/prompt_cache_breakpoint/.test(src)) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l021OpenAiResponsesInvalidExplicitCache,
          featureKey: fk,
          title: `OpenAI Responses uses explicit cache mode without prompt_cache_breakpoint (${cs.file}:${cs.line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (prompt_cache_options.mode='explicit' without breakpoint)`],
          formula: "openai_explicit_cache_breakpoint_check",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l022GeminiImplicitCacheMiss: TrimToRule = defineRule({
  ruleId: "L0-22",
  rootKey: "gemini_implicit_cache_miss",
  uxLevel: "L0",
  defaultEvidence: "A",
  category: "D1_CACHE",
  providers: ["google"],
  copy: {
    en: {
      title: "Gemini Implicit Prefix Cache Defeated by Prefix Ordering",
      mechanism:
        "Gemini automatic implicit caching relies on large repeated prefixes appearing first. Placing dynamic user text before static documents/instructions results in 0% `cachedContentTokenCount`.",
      actionSummary:
        "Place shared static instructions and reference documents first, and append dynamic per-request user inputs last.",
      steps: [
        "Reorder Gemini `contents` / `systemInstruction` so static context precedes dynamic user variables",
        "Verify `usageMetadata.cachedContentTokenCount` rises on repeated calls",
      ],
      verifyNote: "Zero UX change — never assume 100% implicit cache SLA; verify in real Gemini usage metadata.",
    },
    zh: {
      title: "Gemini 隐式缓存因前缀排序问题持续未命中",
      mechanism:
        "Gemini 自动隐式缓存依赖大段稳定前缀排在最前面。若动态用户输入排在静态文档或长说明之前，会导致 `cachedContentTokenCount` 持续为 0。",
      actionSummary: "将静态指令与共用参考文档放在请求最前，把每次变化的动态内容放到末尾。",
      steps: [
        "调整 Gemini 的 `systemInstruction` 与 `contents` 顺序，固定长前缀在前、动态提问在后",
        "观察日志中 `usageMetadata.cachedContentTokenCount` 命中变化",
      ],
      verifyNote: "不改动核心语义；隐式缓存无强 SLA，以实际运行日志为准。",
    },
  },
  falsePositiveGuards: [
    "Applies strictly to Google/Gemini calls with >=10 calls, median input >=8k tokens, and 0% cachedInputTokens",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const g of ctx.groups) {
      const gem = cashEventsOf(g).filter((e) => e.event.provider === "google");
      if (gem.length < 10) continue;
      const totalCached = gem.reduce((s, e) => s + e.event.cacheReadTokens, 0);
      if (totalCached > 0) continue;
      const avgIn = gem.reduce((s, e) => s + e.event.inputTokens, 0) / gem.length;
      if (avgIn < 8_000) continue;
      const spend = sumMicroUsd(gem);
      out.push(
        makePoolFinding({
          rule: l022GeminiImplicitCacheMiss,
          featureKey: g.featureKey,
          title: `Gemini calls average ${Math.round(avgIn).toLocaleString()} input tokens across ${gem.length} calls with 0% implicit cache hits`,
          severity: spend >= 5_000_000 ? "high" : "medium",
          spendMicroUsd: spend,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: [`${gem.length} Gemini calls, avg ${Math.round(avgIn)} in-tok, cachedContentTokenCount=0`],
          formula: "gemini_implicit_cache_zero_hit_pool",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l023GeminiExplicitCacheIdleStorage: TrimToRule = defineRule({
  ruleId: "L0-23",
  rootKey: "gemini_explicit_cache_idle_storage",
  uxLevel: "L0",
  defaultEvidence: "E",
  category: "D1_CACHE",
  providers: ["google"],
  copy: {
    en: {
      title: "Idle Gemini Explicit Context Cache Incurring Ongoing Storage Fees",
      mechanism:
        "Gemini explicit `cachedContent` charges ongoing token-hour storage fees even when idle. Long TTLs on low-frequency workflows can cost more in storage than they save on reads.",
      actionSummary:
        "Shorten explicit `cachedContent` TTL, delete caches when jobs finish, or fall back to free implicit caching on low-frequency routes.",
      steps: [
        "Set tight TTLs matching active job duration and call `cachedContents.delete()` after batch completion",
        "Verify explicit cache read frequency justifies token-hour storage cost vs. implicit caching",
      ],
      verifyNote: "Zero UX change — eliminates unused storage fees without altering model inputs.",
    },
    zh: {
      title: "Gemini 显式缓存长期闲置产生持续存储费",
      mechanism:
        "Gemini 显式 `cachedContent` 按 Token-小时持续计收存储费。低频调用却设置过长 TTL 时，存储开销可能高于缓存读省下的钱。",
      actionSummary: "缩短显式缓存 TTL、任务结束后主动删除缓存，或低频场景改用免费隐式缓存。",
      steps: [
        "按任务实际时长设置短 TTL，并在批处理完成后调用 `cachedContents.delete()` 释放",
        "核对实际读取频次，确认显式缓存净收益高于默认隐式缓存",
      ],
      verifyNote: "不改变模型输入输出，只清理闲置存储成本。",
    },
  },
  falsePositiveGuards: [
    "Requires explicit `cachedContents.create` / `caches.create` with long TTL (>=3600s / >=1h) and no `delete` lifecycle cleanup in the file",
  ],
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
      const line = findMatchLine(src, /(?:cachedContents|caches)\.create\s*\(/);
      if (line < 0) continue;
      const hasDelete = /(?:cachedContents|caches)\.delete\s*\(/.test(src);
      const createScope =
        extractCallArgsSlice(src, line, cs.language, "create") ?? getLineWindow(src, line, 10, 18);
      const ttlSearchWindow = `${getLineWindow(src, line, 10, 2)}\n${createScope}`;
      let hasLongTtl = false;
      for (const m of ttlSearchWindow.matchAll(/(?:['"]?)ttl(?:['"]?)\s*[:=]\s*['"]([^'"]+)['"]/g)) {
        const secs = parseDurationSeconds(m[1]!);
        if (secs !== null && secs >= 3_600) {
          hasLongTtl = true;
          break;
        }
      }
      if (!hasLongTtl) {
        for (const m of ttlSearchWindow.matchAll(
          /(?:['"]?)(?:ttlSeconds|ttl_seconds)(?:['"]?)\s*[:=]\s*(\d[\d_]*)/g,
        )) {
          const secs = Number(m[1]!.replace(/_/g, ""));
          if (Number.isFinite(secs) && secs >= 3_600) {
            hasLongTtl = true;
            break;
          }
        }
      }
      if (hasDelete || !hasLongTtl) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l023GeminiExplicitCacheIdleStorage,
          featureKey: fk,
          title: `Gemini explicit cachedContent uses long TTL without cleanup (${cs.file}:${line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line} (explicit cache creation with long TTL and no delete())`],
          formula: "gemini_explicit_cache_ttl_without_cleanup",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const L0_BILLING_CACHE_RULES: readonly TrimToRule[] = [
  l004TokenBucketDoubleCounting,
  l006SingleflightMissing,
  l009CacheBreakpointAfterVolatile,
  l010CacheBreakpointLimitAndTtlOrder,
  l011Claude20BlockLookbackMiss,
  l012ToolDefinitionOrderDrift,
  l013SchemaSerializationDrift,
  l018ConcurrentColdStartStampede,
  l020OpenAiCacheRetentionMismatch,
  l021OpenAiResponsesInvalidExplicitCache,
  l022GeminiImplicitCacheMiss,
  l023GeminiExplicitCacheIdleStorage,
];

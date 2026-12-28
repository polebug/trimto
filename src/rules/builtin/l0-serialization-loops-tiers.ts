import type { CodeLanguage } from "../../core/types.js";
import { type TrimToRule, defineRule } from "../types.js";
import {
  cashEventsOf,
  extractBalancedDelimited,
  extractCallArgsSlice,
  extractLoopScopeInfo,
  featureKeyForCallsite,
  findMatchLine,
  getLineWindow,
  makePoolFinding,
  readProjectSource,
  spendForFeature,
  splitTopLevelElements,
  stripCodeComments,
  sumMicroUsd,
} from "./helpers.js";

function extractTopLevelToolName(toolItem: string, language?: CodeLanguage): string | null {
  const trimmed = toolItem.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const props = splitTopLevelElements(trimmed.slice(1, -1), language);
  for (const prop of props) {
    const directName = /^(?:['"]?)name(?:['"]?)\s*:\s*['"]([a-zA-Z0-9_.-]+)['"]\s*$/.exec(prop);
    if (directName) return directName[1]!;
    const fnObj = /^(?:['"]?)function(?:['"]?)\s*:\s*(\{[\s\S]*\})\s*$/.exec(prop);
    if (fnObj) {
      const nested = extractTopLevelToolName(fnObj[1]!, language);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Remaining L0 Lossless Serialization, Redundant Work & Async Tier Rules (8 rules):
 * L0-25, L0-26, L0-27, L0-30, L0-31, L0-35, L0-37, L0-39.
 */

export const l025TabularJsonToToon: TrimToRule = defineRule({
  ruleId: "L0-25",
  rootKey: "tabular_json_to_toon",
  uxLevel: "L0",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Homogeneous Array-of-Objects Serialized as Verbose JSON (TOON Candidate)",
      mechanism:
        "Passing large arrays of uniform objects via `JSON.stringify(rows)` repeats every key name on every row. Lossless TOON encoding inside `toModelOutput` removes key repetition while keeping `Decode(Encode(X)) === X`.",
      actionSummary:
        "Encode uniform record arrays into lossless TOON inside `toModelOutput` (leaving `execute` unchanged) and verify round-trip fidelity + format comprehension.",
      steps: [
        "Apply lossless TOON encoding strictly in `toModelOutput` when rows share a uniform schema (>=10 rows)",
        "Verify exact round-trip equality (`Decode(Encode(X)) === X`) and confirm comprehension in `trimto bench`",
      ],
      verifyNote: "Lossless transform — verify exact round-trip equality and cache window stability in `trimto replay`.",
    },
    zh: {
      title: "同构对象数组以冗长 JSON 入模（适合无损 TOON 压缩）",
      mechanism:
        "把大量结构相同的对象数组直接 `JSON.stringify(rows)` 塞进模型输入，每行都会重复一遍字段名。在 `toModelOutput` 改用无损 TOON 表格编码可消除重复键名且完全可逆。",
      actionSummary: "保留 `execute` 返回值不变，在 `toModelOutput` 对同构表格数组做无损 TOON 编码。",
      steps: [
        "对 >=10 行的同构对象数组，在 `toModelOutput` 边界转为紧凑的 TOON 表格格式",
        "校验可逆性（`Decode(Encode(X)) === X`）并在 `trimto bench` 确认模型理解无退化",
      ],
      verifyNote: "无损编码转换 — 需校验可逆性、特殊字符转义以及缓存窗口稳定性。",
    },
  },
  falsePositiveGuards: [
    "Requires array-producing mapping/query (`rows`, `records`, `items.map`) passed directly into `JSON.stringify` inside an LLM prompt/tool output without `toModelOutput` or TOON/CSV formatting",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      if (/toModelOutput|encodeToon|toToon/.test(src)) continue;
      const win = getLineWindow(src, cs.line, 14, 24);
      const hit = /JSON\.stringify\s*\(\s*(?:rows|records|results|orders|creators|products|items\.map\s*\()/.test(win);
      if (!hit) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l025TabularJsonToToon,
          featureKey: fk,
          title: `Tabular array serialized directly via JSON.stringify into LLM context (${cs.file}:${cs.line})`,
          severity: "low",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (uniform array JSON.stringify without toModelOutput)`],
          formula: "lossless_toon_retokenize_candidate",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l026TabularJsonToTsv: TrimToRule = defineRule({
  ruleId: "L0-26",
  rootKey: "tabular_json_to_tsv",
  uxLevel: "L0",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Flat Scalar Table Serialized as JSON Array (Typed TSV Candidate)",
      mechanism:
        "Flat scalar rows (IDs, counts, dates, amounts) serialized as JSON repeat quotes, braces, and column names on every row. Escaped typed TSV in `toModelOutput` conveys identical data in fewer tokens.",
      actionSummary:
        "Convert flat scalar query rows to header-prefixed TSV with tab/newline escaping inside `toModelOutput`.",
      steps: [
        "Emit a single header row followed by tab-delimited scalar rows inside `toModelOutput`",
        "Skip TSV or escape safely whenever cells contain tabs or newlines",
      ],
      verifyNote: "Lossless scalar projection — confirm round-trip parsing and zero comprehension regression.",
    },
    zh: {
      title: "扁平标量表以 JSON 数组入模（适合类型化 TSV 压缩）",
      mechanism:
        "纯标量报表行（ID、数值、日期、金额）用 JSON 序列化时每行都重复引号、花括号和字段名，改用带表头的转义 TSV 可无损减少大量 Token。",
      actionSummary: "在 `toModelOutput` 中将扁平标量查询结果转为带表头的转义 TSV。",
      steps: [
        "在 `toModelOutput` 输出单行表头 + Tab 分隔的标量数据行",
        "若单元格包含制表符或换行符，做好可逆转义或保留紧凑 JSON",
      ],
      verifyNote: "无损标量投影 — 校验转义可逆性与模型读取准确率。",
    },
  },
  falsePositiveGuards: [
    "Triggers only on explicit SQL/metrics table exports (`select(`, `query(`, `metrics`, `tableRows`) serialized via `JSON.stringify` with indentation or full braces into prompt context",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      if (/toModelOutput|\.join\s*\(\s*['"]\\t['"]\s*\)|toTsv/.test(src)) continue;
      const win = getLineWindow(src, cs.line, 14, 24);
      const hit = /JSON\.stringify\s*\(\s*(?:tableRows|sqlRows|queryRows|metricsRows|csvRows)\b/.test(win);
      if (!hit) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l026TabularJsonToTsv,
          featureKey: fk,
          title: `Flat SQL/metrics table serialized as verbose JSON into prompt (${cs.file}:${cs.line})`,
          severity: "low",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (scalar table rows serialized as JSON)`],
          formula: "lossless_tsv_retokenize_candidate",
          requiresBench: true,
        }),
      );
    }
    return out;
  },
});

export const l027RedundantToolResultWrapper: TrimToRule = defineRule({
  ruleId: "L0-27",
  rootKey: "redundant_tool_result_wrapper",
  uxLevel: "L0",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Redundant Tool Result Wrapper or Double JSON Serialization",
      mechanism:
        "Double-stringifying JSON (`JSON.stringify(JSON.stringify(...))`) or returning both `body` and `rawBody` / `data` and `raw` inside a tool payload duplicates content and inflates escaped quote tokens.",
      actionSummary:
        "Serialize tool results once and strip duplicate raw/parsed wrapper copies before passing to the model.",
      steps: [
        "Remove double `JSON.stringify` calls when the SDK already serializes tool return objects",
        "Return a single canonical field instead of duplicating `data` + `raw` or `body` + `rawBody`",
      ],
      verifyNote: "Zero UX change — removes duplicate serialization overhead only.",
    },
    zh: {
      title: "工具返回值重复封装或二次 JSON 序列化",
      mechanism:
        "对已经是 JSON 字符串的数据再次 `JSON.stringify`，或同时返回 `data` 与 `raw`、`body` 与 `rawBody`，会导致相同内容被重复传输并额外产生大量转义字符 Token。",
      actionSummary: "避免二次序列化，并在传入模型前去掉重复的原始包装副本。",
      steps: [
        "移除重复的 `JSON.stringify`（多数 AI SDK 会自动序列化工具返回对象）",
        "在工具返回或 `toModelOutput` 中只保留一份规范字段，不再同时传 `raw` / `rawBody`",
      ],
      verifyNote: "零语义损失，纯去重优化。",
    },
  },
  falsePositiveGuards: [
    "Requires explicit double `JSON.stringify(JSON.stringify(...))` or object literal containing both `rawBody`+`body` or `rawData`+`data` in the same return expression",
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
      const pat =
        /JSON\.stringify\s*\(\s*JSON\.stringify\s*\(|\{\s*[^}]{0,100}\brawBody\b[^}]{0,100}\bbody\b|\{\s*[^}]{0,100}\bbody\b[^}]{0,100}\brawBody\b|\{\s*[^}]{0,100}\brawData\b[^}]{0,100}\bdata\b/;
      const line = findMatchLine(src, pat);
      if (line < 0) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l027RedundantToolResultWrapper,
          featureKey: fk,
          title: `Redundant wrapper or double JSON.stringify detected (${cs.file}:${line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${line} (double JSON.stringify or raw+parsed wrapper duplication)`],
          formula: "exact_duplicate_wrapper_overhead",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l030DuplicateToolSchemaInjection: TrimToRule = defineRule({
  ruleId: "L0-30",
  rootKey: "duplicate_tool_schema_injection",
  uxLevel: "L0",
  defaultEvidence: "A",
  category: "D3_TOOLS_PROMPTS",
  providers: ["all"],
  copy: {
    en: {
      title: "Duplicate Tool Definitions Registered in the Same Request",
      mechanism:
        "Spreading overlapping tool registries or registering the same tool schema twice wastes static tool-definition input tokens on every turn.",
      actionSummary: "Deduplicate tool arrays by tool name before passing `tools` to the model.",
      steps: [
        "Inspect merged tool arrays (`[...toolsA, ...toolsB]`) for overlapping tool names",
        "Deduplicate by `tool.name` deterministically before calling the LLM API",
      ],
      verifyNote: "Zero UX change — removes duplicate schema copies only.",
    },
    zh: {
      title: "单次请求重复注入相同的工具定义（Schema）",
      mechanism:
        "合并多个工具集或重复注册同名工具，会让相同的工具 Schema 在每一轮对话里被重复计费。",
      actionSummary: "在传入模型前按工具名称对 `tools` 做去重。",
      steps: [
        "检查重复拼接的工具数组（如 `[...toolsA, ...toolsB]`）中是否存在同名工具",
        "按 `name` 去重后再传给模型接口",
      ],
      verifyNote: "零体验影响，仅移除重复的工具 Schema。",
    },
  },
  falsePositiveGuards: ["Triggers only when identical tool name literals appear >=2 times inside the same `tools: [...]` array"],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const callArgs = extractCallArgsSlice(src, cs.line, cs.language, cs.operation) ?? getLineWindow(src, cs.line, 8, 35);
      const toolsKeyMatch = /(?:['"]?)tools(?:['"]?)\s*[:=]\s*\[/.exec(callArgs);
      if (!toolsKeyMatch || toolsKeyMatch.index === undefined) continue;
      const openBracketIdx = toolsKeyMatch.index + toolsKeyMatch[0].length - 1;
      const balancedArr = extractBalancedDelimited(callArgs, openBracketIdx, "[", "]", cs.language);
      if (!balancedArr) continue;

      const elements = splitTopLevelElements(balancedArr.slice(1, -1), cs.language);
      const names = elements
        .map((el) => extractTopLevelToolName(el, cs.language))
        .filter((n): n is string => Boolean(n));
      const dupes = names.filter((n, idx) => names.indexOf(n) !== idx);
      if (dupes.length === 0) continue;

      const uniqueDupes = [...new Set(dupes)];
      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l030DuplicateToolSchemaInjection,
          featureKey: fk,
          title: `Duplicate tool schema(s) registered in tools array: ${uniqueDupes.join(", ")} (${cs.file}:${cs.line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (duplicate tool names: ${uniqueDupes.join(", ")})`],
          formula: "duplicate_tool_schema_count",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l031DuplicateAttachmentResubmission: TrimToRule = defineRule({
  ruleId: "L0-31",
  rootKey: "duplicate_attachment_resubmission",
  uxLevel: "L0",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Same Base64 Image/File Attachment Re-Submitted Inside a Loop",
      mechanism:
        "Re-encoding and re-sending the same Base64 image or PDF on every loop iteration multiplies multimodal input tokens unnecessarily.",
      actionSummary:
        "Upload the file once via the provider Files API (or attach it once in the conversation prefix) instead of re-sending Base64 per iteration.",
      steps: [
        "Move `readFileSync(...).toString('base64')` out of per-iteration loops",
        "Attach shared images/PDFs once in a cached prefix or pass a reusable provider file URI",
      ],
      verifyNote: "Zero UX change when the exact same attachment is referenced across iterations.",
    },
    zh: {
      title: "循环内重复提交相同的 Base64 图片或文件附件",
      mechanism:
        "在循环或每轮请求里反复编码并发送同一份 Base64 图片/PDF，会让多模态输入 Token 成倍放大。",
      actionSummary: "通过厂商 Files API 上传一次复用文件 ID，或把共享附件固定在可缓存前缀中只传一次。",
      steps: [
        "将 `readFileSync(...).toString('base64')` 移出循环体",
        "改为复用已上传的文件 URI，或在多轮会话里只附带一次共享文件",
      ],
      verifyNote: "不降低视觉分辨率，仅消除同一附件的重复传输。",
    },
  },
  falsePositiveGuards: [
    "Requires base64 encoding or `data:image/` / `application/pdf` payload construction inside a loop around an LLM call",
    "Verifies the attachment expression is loop-invariant (does not depend on the loop iteration variable or loop-tainted locals)",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      if (cs.loopKind !== "item_loop" && cs.loopKind !== "retry_loop" && cs.loopKind !== "while_loop") continue;
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const loop = extractLoopScopeInfo(src, cs.line, cs.language);
      const body = loop.loopBodySlice;

      const attachmentExprs: string[] = [];
      // Direct chained `readFileSync(arg).toString('base64')` or `readFileSync(arg, 'base64')`
      for (const m of body.matchAll(
        /(?:readFileSync|readFile)\s*\(([^)\n]+)\)\s*\.toString\s*\(\s*['"]base64['"]\s*\)/g,
      )) {
        attachmentExprs.push(m[1]!.split(",")[0]!.trim());
      }
      for (const m of body.matchAll(
        /(?:readFileSync|readFile)\s*\(\s*([^,)\n]+),\s*(?:['"]base64['"]|\{[^}\n]*encoding\s*:\s*['"]base64['"][^}\n]*\})\s*\)/g,
      )) {
        attachmentExprs.push(m[1]!.trim());
      }
      // `expr.toString('base64')` (covers multi-statement `const buf = readFileSync(x); buf.toString('base64')` via loop taint tracking)
      for (const m of body.matchAll(/([a-zA-Z_$][\w$.[\]]*)\s*\.toString\s*\(\s*['"]base64['"]\s*\)/g)) {
        if (!/readFile/.test(m[1]!)) attachmentExprs.push(m[1]!.trim());
      }
      // Python: base64.b64encode(arg)
      for (const m of body.matchAll(/base64\.b64encode\s*\(([^)\n]+)\)/g)) {
        attachmentExprs.push(m[1]!.trim());
      }
      // Inline data:image/...;base64,... or data:application/pdf;base64,... URI literal
      for (const m of body.matchAll(/(['"`])data:(?:image\/[a-zA-Z0-9.+-]+|application\/pdf);base64,[^'"`]*\1/g)) {
        attachmentExprs.push(m[0]);
      }

      if (attachmentExprs.length === 0) continue;
      const hasInvariantAttachment = attachmentExprs.some((expr) => loop.isLoopInvariantExpr(expr));
      if (!hasInvariantAttachment) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l031DuplicateAttachmentResubmission,
          featureKey: fk,
          title: `Base64 file/image attachment re-encoded inside LLM loop (${cs.file}:${cs.line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (base64 attachment inside ${cs.loopKind})`],
          formula: "duplicate_base64_attachment_in_loop",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l035RedundantUnchangedFileRead: TrimToRule = defineRule({
  ruleId: "L0-35",
  rootKey: "redundant_unchanged_file_read",
  uxLevel: "L0",
  defaultEvidence: "E",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "Agent Re-Reading the Same Unchanged File Multiple Times in One Run",
      mechanism:
        "Coding and document agents often call `read_file` / `view_file` with identical path and line-range arguments repeatedly inside the same run even though no edit occurred between reads.",
      actionSummary:
        "Return a short cache-hit reference when the exact same file range is requested again without an intervening edit.",
      steps: [
        "Track `(path, range, contentHash)` per run in your file-read tool wrapper",
        "If unchanged since the last read still in context, return a concise pointer instead of re-injecting full file bytes",
      ],
      verifyNote: "Zero UX loss when the file hash is unchanged and the earlier read remains in context.",
    },
    zh: {
      title: "单次任务内反复重复读取未修改的同一文件",
      mechanism:
        "Agent 在同一次运行中多次调用 `read_file` / `view_file` 读取完全相同的路径与行号区间，期间文件并未修改，导致相同文件内容被反复塞入上下文。",
      actionSummary: "在工具层按 `(路径, 区间, 文件哈希)` 记录已读状态，文件未改时返回简短引用而非重传全文。",
      steps: [
        "在文件读取工具中记录本次任务已读过的文件路径、行区间和内容哈希",
        "检测到文件未改动且前文已存在时返回轻量引用，写入或编辑发生后自动失效",
      ],
      verifyNote: "文件未改且前文仍保留时无信息损失。",
    },
  },
  falsePositiveGuards: [
    "Requires identical (traceId, read-tool name, argsHash) occurring >=2 times with ZERO intervening write/edit/patch tool calls",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    const readToolRe = /^(?:read_?file|view_?file|cat|get_?file|open_?file)$/i;
    const mutToolRe = /(?:write|edit|replace|patch|save|delete|rm|mv|apply_diff|run_command|bash|shell)/i;

    // Index mutation tool events across all traces so mutations lacking functionId or argsHash still invalidate reads
    const mutsByTrace = new Map<string, typeof ctx.toolEvents>();
    for (const te of ctx.toolEvents) {
      if (!te.traceId || !mutToolRe.test(te.toolName)) continue;
      const list = mutsByTrace.get(te.traceId);
      if (list) list.push(te);
      else mutsByTrace.set(te.traceId, [te]);
    }

    for (const g of ctx.groups) {
      if (g.toolEvents.length < 2) continue;
      const byTrace = new Map<string, typeof g.toolEvents>();
      for (const te of g.toolEvents) {
        if (!te.traceId) continue;
        const list = byTrace.get(te.traceId);
        if (list) list.push(te);
        else byTrace.set(te.traceId, [te]);
      }

      let redundantReads = 0;
      let redundantBytes = 0;
      const samples: string[] = [];

      for (const [tid, groupEvs] of byTrace) {
        const extraMuts = mutsByTrace.get(tid) ?? [];
        const seenRef = new Set(groupEvs);
        const evs = [...groupEvs];
        for (const m of extraMuts) {
          if (!seenRef.has(m)) evs.push(m);
        }
        evs.sort((a, b) => a.timestampMs - b.timestampMs);
        const seenReads = new Set<string>();
        for (const te of evs) {
          if (mutToolRe.test(te.toolName)) {
            seenReads.clear();
            continue;
          }
          if (!readToolRe.test(te.toolName) || !te.argsHash) continue;
          const key = `${te.toolName}::${te.argsHash}`;
          if (seenReads.has(key)) {
            redundantReads += 1;
            redundantBytes += te.outputBytes ?? 0;
            if (samples.length < 3) samples.push(`${tid} (${te.toolName}, ${te.outputBytes ?? 0}B)`);
          } else {
            seenReads.add(key);
          }
        }
      }

      if (redundantReads < 2) continue;
      const spend = sumMicroUsd(cashEventsOf(g));
      out.push(
        makePoolFinding({
          rule: l035RedundantUnchangedFileRead,
          featureKey: g.featureKey,
          title: `${redundantReads} redundant file read(s) on unchanged paths (${Math.round(redundantBytes / 1024)} KB re-injected)`,
          severity: redundantBytes >= 50_000 ? "high" : "medium",
          spendMicroUsd: spend > 0 ? spend : null,
          codeRefs: g.callsite ? [{ file: g.callsite.file, line: g.callsite.line, symbol: g.callsite.enclosingFunction }] : [],
          traceEvidenceRefs: samples,
          formula: "redundant_unchanged_file_reads_without_mutation",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l037RepeatedJsonRepairLoop: TrimToRule = defineRule({
  ruleId: "L0-37",
  rootKey: "repeated_json_repair_loop",
  uxLevel: "L0",
  defaultEvidence: "E",
  category: "D5_RETRIES_BATCHING",
  providers: ["all"],
  copy: {
    en: {
      title: "Repeated Identical JSON Repair Retries Instead of Structured Outputs",
      mechanism:
        "Catching `JSON.parse` / `zod.parse` failures and looping back to the LLM with the same prompt burns full input+output tokens on format errors that native Structured Outputs prevent.",
      actionSummary:
        "Enable native provider Structured Outputs (`response_format` / `Output.object()`) and cap format-repair loops to at most 1 attempt.",
      steps: [
        "Use native schema enforcement (`response_format: { type: 'json_schema', strict: true }` or AI SDK `Output.object`)",
        "Remove multi-attempt `while`/`for` JSON.parse repair loops around LLM calls",
      ],
      verifyNote: "Improves reliability while eliminating wasted format-repair tokens.",
    },
    zh: {
      title: "反复发起 JSON 格式修复重试而非使用原生结构化输出",
      mechanism:
        "捕获 `JSON.parse` 或 `zod.parse` 报错后在循环里反复把相同请求重发给模型修格式，每次重试都要重付完整输入输出费用。",
      actionSummary: "改用厂商原生结构化输出（Structured Outputs），并移除多次格式修复循环。",
      steps: [
        "启用 `response_format` 严格 JSON Schema 或 AI SDK `Output.object()`",
        "取消围绕 `JSON.parse` 的多轮 `for`/`while` 重试循环",
      ],
      verifyNote: "减少浪费的同时提升格式稳定性。",
    },
  },
  falsePositiveGuards: [
    "Requires BOTH an enclosing retry loop AND `JSON.parse` / `safeParse` / `json.loads` inside the same loop block without native structured output",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      if (cs.loopKind !== "retry_loop") continue;
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      const win = getLineWindow(src, cs.line, 12, 24);
      const hasParse = /JSON\.parse\s*\(|\.safeParse\s*\(|json\.loads\s*\(/.test(win);
      const hasNativeSchema = /response_format|responseJsonSchema|json_schema|Output\.object|generateObject/.test(win);
      if (!hasParse || hasNativeSchema) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l037RepeatedJsonRepairLoop,
          featureKey: fk,
          title: `JSON.parse / schema repair retry loop without native Structured Outputs (${cs.file}:${cs.line})`,
          severity: "medium",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (retry_loop + JSON.parse without native schema enforcement)`],
          formula: "json_parse_retry_loop_without_structured_outputs",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const l039FlexInferenceEligible: TrimToRule = defineRule({
  ruleId: "L0-39",
  rootKey: "flex_inference_eligible",
  uxLevel: "L0",
  defaultEvidence: "S",
  category: "D6_CLIFFS_TIERS",
  providers: ["google", "openai"],
  copy: {
    en: {
      title: "Offline / Latency-Tolerant Workload Eligible for Flex Inference Pricing",
      mechanism:
        "Background workers and async pipelines running on Gemini (or Flex-supported OpenAI models) pay full synchronous rates when Flex tier offers up to 50% lower token pricing in exchange for relaxed latency.",
      actionSummary:
        "Route latency-tolerant offline jobs to Flex inference (with fallback handling for capacity limits) or Provider Batch API.",
      steps: [
        "Verify the workload has no interactive real-time SLA and check model Flex support (Gemini Flex; note OpenAI Flex is phasing out on newer models in favor of Batch / 2h-8h windows)",
        "Enable Flex tier with a bounded fallback path and measure net savings after any retries",
      ],
      verifyNote: "Zero quality change (identical model weights) — verify acceptable completion latency.",
    },
    zh: {
      title: "离线或低时效任务可切换 Flex 弹性推理降价",
      mechanism:
        "对实时性不敏感的后台任务在 Gemini（或支持 Flex 的 OpenAI 型号）上按标准同步价计费，而 Flex 弹性档在模型权重完全一致的前提下提供最高 50% 折扣。",
      actionSummary: "对允许延迟波动的后台任务启用 Flex 档位（并配好容量回退），或改走 Batch API。",
      steps: [
        "确认该任务无实时交互 SLA，并核对当前型号的 Flex 支持情况（OpenAI 新型号优先看 Batch / 2h-8h 后台窗口）",
        "开启 Flex 推理并扣除偶发回退开销后核算净省钱额",
      ],
      verifyNote: "使用完全相同的模型权重，输出质量不变，只需确认延迟满足后台 SLA。",
    },
  },
  falsePositiveGuards: [
    "Triggers strictly on offline/cron/worker/job paths running Gemini or o3/o4-mini/gpt-5 models without `flex` or `batch` configured",
  ],
  qualityRisks: [],
  evaluate(ctx) {
    const out = [];
    for (const cs of ctx.scan.callsites) {
      const looksOffline = /(?:cron|worker|job|backfill|nightly|batch|offline|queue|pipeline)/i.test(cs.file);
      if (!looksOffline) continue;
      const model = (cs.modelId ?? "").toLowerCase();
      const flexSupported = /gemini|o3|o4-mini|gpt-5/.test(model);
      if (!flexSupported) continue;
      const raw = readProjectSource(ctx, cs.file);
      if (!raw) continue;
      const src = stripCodeComments(raw, cs.language);
      if (/service_tier\s*:\s*['"]flex['"]|serviceTier\s*:\s*['"]flex['"]|batches\.create|batch/i.test(src)) continue;

      const fk = featureKeyForCallsite(ctx, cs);
      out.push(
        makePoolFinding({
          rule: l039FlexInferenceEligible,
          featureKey: fk,
          title: `Offline worker (${cs.file}) runs ${cs.modelId} on standard tier instead of Flex/Batch`,
          severity: "low",
          spendMicroUsd: spendForFeature(ctx, fk),
          codeRefs: [{ file: cs.file, line: cs.line, symbol: cs.enclosingFunction }],
          traceEvidenceRefs: [`${cs.file}:${cs.line} (offline worker on ${cs.modelId} without flex/batch tier)`],
          formula: "flex_tier_offline_worker_candidate",
          requiresBench: false,
        }),
      );
    }
    return out;
  },
});

export const L0_SERIALIZATION_LOOPS_TIERS_RULES: readonly TrimToRule[] = [
  l025TabularJsonToToon,
  l026TabularJsonToTsv,
  l027RedundantToolResultWrapper,
  l030DuplicateToolSchemaInjection,
  l031DuplicateAttachmentResubmission,
  l035RedundantUnchangedFileRead,
  l037RepeatedJsonRepairLoop,
  l039FlexInferenceEligible,
];

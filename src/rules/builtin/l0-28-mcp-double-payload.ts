import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Finding, unavailable } from "../../core/types.js";
import { defineRule } from "../types.js";

/**
 * L0-28: MCP Double-Payload Injection (`content` + `structuredContent` both sent to model).
 *
 * Golden reference for community 1-file-per-rule contributions:
 * - Self-contained metadata, bilingual copy, false-positive guards, and pure `evaluate(ctx)`.
 * - Zero edits needed in `explain.ts`, `render-audit.ts`, or `detectors/index.ts`.
 */
export const l028McpDoublePayloadRule = defineRule({
  ruleId: "L0-28",
  rootKey: "mcp_double_payload",
  uxLevel: "L0",
  defaultEvidence: "A",
  category: "D2_LOOPS_CONTEXT",
  providers: ["all"],
  copy: {
    en: {
      title: "MCP `content` and `structuredContent` Both Forwarded Into Model Input",
      mechanism:
        "MCP tool responses may include both human-readable `content` and machine-readable `structuredContent` for protocol compatibility. Forwarding both into the LLM message duplicates the exact same tool data in input tokens.",
      actionSummary:
        "Keep MCP protocol compatibility at the transport boundary, and deduplicate inside `toModelOutput` by sending only `structuredContent` (or `content` when absent).",
      steps: [
        "In your MCP tool adapter's `toModelOutput`, prefer `result.structuredContent ?? result.content` instead of serializing both",
        "Verify parsed model input preserves 100% of fields while halving redundant MCP tool tokens",
      ],
      verifyNote:
        "Lossless deduplication (L0) — confirm `toModelOutput` emits one representation while preserving protocol compatibility.",
    },
    zh: {
      title: "MCP 工具返回值同时将 `content` 与 `structuredContent` 重复注入模型输入",
      mechanism:
        "MCP 协议允许工具同时返回面向展示的 `content` 与结构化的 `structuredContent`；适配器若将两份同时拼入模型上下文，会导致同一份工具数据按双倍 Token 计费。",
      actionSummary:
        "保持 MCP 协议层兼容，在模型投影层（`toModelOutput`）仅向模型传递 `structuredContent ?? content` 单份数据。",
      steps: [
        "在 MCP 工具适配器的 `toModelOutput` 中改为优先透传 `structuredContent`（缺失时再回退 `content`）",
        "核对模型输入仅保留单份数据且字段语义 100% 等价",
      ],
      verifyNote:
        "零语义损失去重（L0）— 确认 `toModelOutput` 仅保留一份工具负载且协议兼容不受影响。",
    },
  },
  falsePositiveGuards: [
    "Does NOT fire when adapter uses fallback selection (`structuredContent ?? content` or `structuredContent ? ... : content`)",
    "Does NOT fire when only one of `content` or `structuredContent` is referenced",
    "Skips unreadable files cleanly without throwing",
  ],
  qualityRisks: [],
  evaluate(ctx): Finding[] {
    const findings: Finding[] = [];
    const checkedFiles = new Set<string>();

    for (const cs of ctx.scan.callsites) {
      if (checkedFiles.has(cs.file)) continue;
      checkedFiles.add(cs.file);

      let source: string;
      try {
        source = readFileSync(resolve(ctx.scan.projectPath, cs.file), "utf8");
      } catch {
        continue;
      }

      if (!source.includes("structuredContent") || !/\bcontent\b/.test(source)) continue;

      // Guard: safe fallback patterns (`structuredContent ?? content` or ternary selection) do NOT duplicate!
      const usesSafeFallback =
        /structuredContent\s*(?:\?\?|\|\|)\s*[\w.]*content\b/.test(source) ||
        /structuredContent\s*\?[^:\n]+:\s*[\w.]*content\b/.test(source);
      if (usesSafeFallback) continue;

      // Detect explicit double forwarding: both `structuredContent` and `.content` combined in an array/object/template
      const lines = source.split(/\r?\n/);
      let hitLine = -1;
      for (let i = 0; i < lines.length; i++) {
        const windowText = lines.slice(i, Math.min(lines.length, i + 6)).join(" ");
        const hasStructured = /\.structuredContent\b|\bstructuredContent\s*:/.test(windowText);
        const hasContent = /\.content\b|\bcontent\s*:/.test(windowText);
        const isCombining =
          /JSON\.stringify\s*\(|join\s*\(|\[\s*[^\]]*structuredContent|\`[^`]*structuredContent[^`]*content|\`[^`]*content[^`]*structuredContent/.test(
            windowText,
          );
        if (hasStructured && hasContent && isCombining) {
          hitLine = i + 1;
          break;
        }
      }
      if (hitLine < 0) continue;

      const featureKey = cs.functionId ?? cs.surface ?? cs.enclosingFunction ?? cs.file;
      findings.push({
        id: `l0-28-mcp-double-payload-${featureKey}`,
        ruleId: "L0-28",
        rootKey: "mcp_double_payload",
        uxLevel: "L0",
        economicEvidence: "A",
        category: "D2_LOOPS_CONTEXT",
        severity: "medium",
        featureKey,
        title: `MCP adapter combines both \`content\` and \`structuredContent\` into model input`,
        currentSpendMicroUsd: unavailable("static_only"),
        addressableSpendMicroUsd: unavailable("static_only"),
        estimatedSavings: {
          microUsdRange: unavailable("static_only"),
          tokensRange: unavailable("static_only"),
          confidence: "high",
          requiresBenchVerification: false,
          formula: "exact_retokenize_diff(content+structuredContent − structuredContent)",
        },
        codeRefs: [{ file: cs.file, line: hitLine, symbol: cs.enclosingFunction }],
        traceEvidenceRefs: [
          `${cs.file}:${hitLine} (both content and structuredContent serialized into model context)`,
        ],
        falsePositiveGuards: [...l028McpDoublePayloadRule.falsePositiveGuards],
        remediation: {
          summary: l028McpDoublePayloadRule.copy.en.actionSummary,
          steps: [...l028McpDoublePayloadRule.copy.en.steps],
          codeHint: `toModelOutput: ({ output }) => ({ type: 'json', value: output.structuredContent ?? output.content })`,
        },
      });
    }

    return findings;
  },
});

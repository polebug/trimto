import { CORE_BUILTIN_RULES } from "./builtin/core-rules.js";
import { L0_BILLING_CACHE_RULES } from "./builtin/l0-billing-cache.js";
import { l028McpDoublePayloadRule } from "./builtin/l0-28-mcp-double-payload.js";
import { L0_SERIALIZATION_LOOPS_TIERS_RULES } from "./builtin/l0-serialization-loops-tiers.js";
import { L1_AGENT_HARNESS_RULES } from "./builtin/l1-agent-harness.js";
import { L1_RAG_MULTIMODAL_RULES } from "./builtin/l1-rag-multimodal.js";
import { L2_QUALITY_SENSITIVE_RULES } from "./builtin/l2-quality-sensitive.js";
// <trimto:rules-import>
import { registerRuleCopy } from "./copy-store.js";
import type { TrimToRule } from "./types.js";

/**
 * Standalone & domain-modular built-in rules (including community 1-file-per-rule PRs).
 * Contributors: run `npm run new-rule -- --id L0-XX --slug my-rule` to scaffold & auto-register here.
 */
export const STANDALONE_BUILTIN_RULES: readonly TrimToRule[] = [
  ...L0_BILLING_CACHE_RULES,
  l028McpDoublePayloadRule,
  ...L0_SERIALIZATION_LOOPS_TIERS_RULES,
  ...L1_AGENT_HARNESS_RULES,
  ...L1_RAG_MULTIMODAL_RULES,
  ...L2_QUALITY_SENSITIVE_RULES,
  // <trimto:rules-list>
];

function ruleOrderKey(r: TrimToRule): string {
  if (r.isLedgerHealth) return `3-${r.ruleId}`;
  const tier = r.uxLevel === "L0" ? "0" : r.uxLevel === "L1" ? "1" : "2";
  return `${tier}-${r.ruleId}`;
}

/** Master registry of every built-in TrimTo v2 rule (84 rules: L0-01..41, L1-01..24, L2-01..17, D7.1–D7.2). */
export const BUILTIN_RULES: readonly TrimToRule[] = [
  ...CORE_BUILTIN_RULES,
  ...STANDALONE_BUILTIN_RULES,
].sort((a, b) => ruleOrderKey(a).localeCompare(ruleOrderKey(b)));

// Immediately register standalone built-in copy so explain/renderers pick them up without editing explain.ts
registerRuleCopy(STANDALONE_BUILTIN_RULES);

export function getAllRules(opts?: {
  readonly customRules?: readonly TrimToRule[];
  readonly disabledRuleIds?: readonly string[];
}): TrimToRule[] {
  const disabled = new Set((opts?.disabledRuleIds ?? []).map((s) => s.trim().toLowerCase()));
  const merged: TrimToRule[] = [...BUILTIN_RULES, ...(opts?.customRules ?? [])];
  if (opts?.customRules && opts.customRules.length > 0) {
    registerRuleCopy(opts.customRules);
  }
  if (disabled.size === 0) return merged;
  return merged.filter(
    (r) => !disabled.has(r.ruleId.toLowerCase()) && !disabled.has(r.rootKey.toLowerCase()),
  );
}

export function findRuleById(ruleId: string, customRules?: readonly TrimToRule[]): TrimToRule | undefined {
  const norm = ruleId.trim().toLowerCase();
  return [...BUILTIN_RULES, ...(customRules ?? [])].find((r) => r.ruleId.toLowerCase() === norm);
}

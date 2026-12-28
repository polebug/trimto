import { CORE_BUILTIN_RULES } from "./builtin/core-rules.js";
import { l028McpDoublePayloadRule } from "./builtin/l0-28-mcp-double-payload.js";
// <trimto:rules-import>
import { registerRuleCopy } from "./copy-store.js";
import type { TrimToRule } from "./types.js";

/**
 * Standalone 1-file-per-rule built-ins (community PR pattern).
 * Contributors: run `npm run new-rule -- --id L0-XX --slug my-rule` to scaffold & auto-register here.
 */
export const STANDALONE_BUILTIN_RULES: readonly TrimToRule[] = [
  l028McpDoublePayloadRule,
  // <trimto:rules-list>
];

/** Master registry of every built-in TrimTo v2 rule. */
export const BUILTIN_RULES: readonly TrimToRule[] = [
  ...CORE_BUILTIN_RULES,
  ...STANDALONE_BUILTIN_RULES,
];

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

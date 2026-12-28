import type { RuleLocalizedCopy, TrimToRule } from "./types.js";

/**
 * Acyclic leaf store mapping `rootKey` -> bilingual rule copy for all standalone
 * built-in rules and externally loaded `.trimto/rules/*.mjs` plugins.
 */
const registeredCopyByRootKey = new Map<string, { en: RuleLocalizedCopy; zh: RuleLocalizedCopy }>();

export function registerRuleCopy(rules: readonly TrimToRule[]): void {
  for (const r of rules) {
    registeredCopyByRootKey.set(r.rootKey, r.copy);
  }
}

export function lookupRegisteredRuleCopy(
  rootKey: string,
  lang: "en" | "zh",
): RuleLocalizedCopy | undefined {
  const entry = registeredCopyByRootKey.get(rootKey);
  return entry ? entry[lang] : undefined;
}

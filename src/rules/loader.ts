import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type TrimToRule, type TrimToRuleConfig, isTrimToRule } from "./types.js";

export interface LoadedProjectRules {
  readonly customRules: TrimToRule[];
  readonly disabledRuleIds: string[];
  readonly loadedSources: string[];
  readonly warnings: string[];
}

function extractRulesFromModule(mod: Record<string, unknown>): {
  rules: TrimToRule[];
  disableRules: string[];
} {
  const rules: TrimToRule[] = [];
  const disableRules: string[] = [];

  const maybeAdd = (candidate: unknown) => {
    if (isTrimToRule(candidate)) {
      rules.push(candidate);
    } else if (Array.isArray(candidate)) {
      for (const item of candidate) {
        if (isTrimToRule(item)) rules.push(item);
      }
    }
  };

  if (mod.default && typeof mod.default === "object" && !Array.isArray(mod.default)) {
    const def = mod.default as Record<string, unknown>;
    if (isTrimToRule(def)) {
      rules.push(def);
    } else {
      maybeAdd(def.rules);
      if (Array.isArray(def.disableRules)) {
        for (const id of def.disableRules) {
          if (typeof id === "string" && id.trim()) disableRules.push(id.trim());
        }
      }
    }
  } else {
    maybeAdd(mod.default);
  }

  maybeAdd(mod.rule);
  maybeAdd(mod.rules);
  if (Array.isArray(mod.disableRules)) {
    for (const id of mod.disableRules) {
      if (typeof id === "string" && id.trim()) disableRules.push(id.trim());
    }
  }

  return { rules, disableRules };
}

/**
 * Discovers and loads optional repository-local custom rules and rule toggles from:
 * 1) `<projectPath>/trimto.config.mjs` (or `.js` / `.json`)
 * 2) `<projectPath>/.trimto/rules/*.mjs` (or `*.js`)
 *
 * Designed so teams can write private/domain-specific rules locally using `defineRule(...)`
 * without modifying TrimTo core, and graduate general-purpose rules upstream as PRs.
 */
export async function loadProjectRuleConfig(projectPath: string): Promise<LoadedProjectRules> {
  const root = resolve(projectPath);
  const customRules: TrimToRule[] = [];
  const disabledRuleIds: string[] = [];
  const loadedSources: string[] = [];
  const warnings: string[] = [];

  // 1. Check trimto.config.{mjs,js,json}
  const configCandidates = ["trimto.config.mjs", "trimto.config.js", "trimto.config.json"];
  for (const fname of configCandidates) {
    const full = join(root, fname);
    if (!existsSync(full)) continue;
    try {
      if (fname.endsWith(".json")) {
        const parsed = JSON.parse(readFileSync(full, "utf8")) as Partial<TrimToRuleConfig>;
        if (Array.isArray(parsed.disableRules)) {
          for (const id of parsed.disableRules) {
            if (typeof id === "string" && id.trim()) disabledRuleIds.push(id.trim());
          }
        }
        loadedSources.push(full);
      } else {
        const mod = (await import(pathToFileURL(full).href)) as Record<string, unknown>;
        const extracted = extractRulesFromModule(mod);
        customRules.push(...extracted.rules);
        disabledRuleIds.push(...extracted.disableRules);
        loadedSources.push(full);
      }
    } catch (err) {
      warnings.push(`Failed to load ${fname}: ${err instanceof Error ? err.message : String(err)}`);
    }
    break;
  }

  // 2. Auto-discover `.trimto/rules/*.{mjs,js}`
  const localRulesDir = join(root, ".trimto", "rules");
  if (existsSync(localRulesDir)) {
    try {
      const files = readdirSync(localRulesDir)
        .filter((f) => /\.(?:mjs|js)$/i.test(f) && !f.startsWith("_"))
        .sort();
      for (const f of files) {
        const full = join(localRulesDir, f);
        try {
          const mod = (await import(pathToFileURL(full).href)) as Record<string, unknown>;
          const extracted = extractRulesFromModule(mod);
          if (extracted.rules.length > 0) {
            customRules.push(...extracted.rules);
            loadedSources.push(full);
          } else {
            warnings.push(`No valid TrimToRule export found in .trimto/rules/${f}`);
          }
        } catch (err) {
          warnings.push(`Failed to load .trimto/rules/${f}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch {
      // Ignore unreadable directory
    }
  }

  return {
    customRules,
    disabledRuleIds: Array.from(new Set(disabledRuleIds)),
    loadedSources,
    warnings,
  };
}

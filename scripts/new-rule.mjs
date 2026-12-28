#!/usr/bin/env node
/**
 * Scaffolds a new community TrimTo detection rule (1 rule = 1 file + 1 paired test)
 * and auto-registers it in `src/rules/registry.ts`.
 *
 * Usage:
 *   npm run new-rule -- --id L0-25 --slug json-to-toon --ux L0 --evidence E --category D2_LOOPS_CONTEXT
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq > 0) {
        args[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          args[key] = next;
          i += 1;
        } else {
          args[key] = true;
        }
      }
    }
  }
  return args;
}

function toCamel(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+([a-z0-9])/g, (_, ch) => ch.toUpperCase())
    .replace(/[^a-zA-Z0-9]/g, "");
}

function toSnake(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function printUsage() {
  console.log(`TrimTo Rule Scaffolder

Usage:
  npm run new-rule -- --id <RULE_ID> --slug <kebab-slug> [options]

Required:
  --id <RULE_ID>        Unique rule ID matching L0-XX, L1-XX, L2-XX, or D7.X (e.g. L0-25)
  --slug <kebab-slug>   Short kebab-case slug (e.g. json-to-toon)

Optional:
  --ux <L0|L1|L2>       UX safety tier (auto-inferred from --id prefix when omitted)
  --evidence <E|S|A|L>  Default economic evidence kind (default: A; L2 must be A)
  --category <CAT>      D1_CACHE | D2_LOOPS_CONTEXT | D3_TOOLS_PROMPTS | D4_MODEL_REASONING |
                        D5_RETRIES_BATCHING | D6_CLIFFS_TIERS | D7_OBSERVABILITY (default: D2_LOOPS_CONTEXT)
  --providers <list>    Comma-separated providers (default: all)
  --dry-run             Print generated file paths without writing
`);
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.id || !args.slug) {
  printUsage();
  process.exit(args.help ? 0 : 1);
}

const ruleId = String(args.id).trim().toUpperCase();
const slug = String(args.slug)
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9-]+/g, "-")
  .replace(/^-|-$/g, "");

if (!/^(?:L[012]-\d{2}|D7\.\d+)$/.test(ruleId)) {
  console.error(`Error: --id "${ruleId}" must match L0-XX, L1-XX, L2-XX, or D7.X.`);
  process.exit(1);
}
if (!slug) {
  console.error("Error: --slug must contain alphanumeric characters.");
  process.exit(1);
}

const inferredUx = ruleId.startsWith("L2-") ? "L2" : ruleId.startsWith("L1-") ? "L1" : "L0";
const uxLevel = String(args.ux ?? inferredUx).toUpperCase();
if (!["L0", "L1", "L2"].includes(uxLevel)) {
  console.error(`Error: --ux must be L0, L1, or L2 (got "${uxLevel}").`);
  process.exit(1);
}
if (ruleId.startsWith("L") && !ruleId.startsWith(`${uxLevel}-`)) {
  console.error(`Error: --id "${ruleId}" conflicts with --ux "${uxLevel}".`);
  process.exit(1);
}

const defaultEvidence = String(args.evidence ?? (ruleId.startsWith("D7.") ? "L" : "A")).toUpperCase();
if (!["E", "S", "A", "B", "L"].includes(defaultEvidence)) {
  console.error(`Error: --evidence must be E, S, A, B, or L (got "${defaultEvidence}").`);
  process.exit(1);
}
if (uxLevel === "L2" && defaultEvidence !== "A") {
  console.error(`Error: L2 (quality-sensitive) rules must use --evidence A (Addressable Spend Pool) before paired bench verification.`);
  process.exit(1);
}

const validCategories = new Set([
  "D1_CACHE",
  "D2_LOOPS_CONTEXT",
  "D3_TOOLS_PROMPTS",
  "D4_MODEL_REASONING",
  "D5_RETRIES_BATCHING",
  "D6_CLIFFS_TIERS",
  "D7_OBSERVABILITY",
]);
const category = String(args.category ?? "D2_LOOPS_CONTEXT").toUpperCase();
if (!validCategories.has(category)) {
  console.error(`Error: invalid --category "${category}".`);
  process.exit(1);
}

const providers = String(args.providers ?? "all")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const fileSlug = `${ruleId.toLowerCase().replace(".", "-")}-${slug}`;
const exportName = `${toCamel(fileSlug)}Rule`;
const rootKey = toSnake(slug);
const isLedgerHealth = defaultEvidence === "L";

const ruleFilePath = join(REPO_ROOT, "src/rules/builtin", `${fileSlug}.ts`);
const testFilePath = join(REPO_ROOT, "test/rules", `${fileSlug}.test.ts`);
const registryPath = join(REPO_ROOT, "src/rules/registry.ts");

if (existsSync(ruleFilePath) || existsSync(testFilePath)) {
  console.error(`Error: target file already exists:\n  ${ruleFilePath}\n  ${testFilePath}`);
  process.exit(1);
}

const qualityRisksBlock =
  uxLevel === "L2"
    ? `[\n    "Describe the exact UX or answer-quality regression risk before promoting this rule",\n  ]`
    : `[]`;

const ruleSource = `import { type Finding, unavailable } from "../../core/types.js";
import { defineRule } from "../types.js";

/**
 * ${ruleId}: ${slug}
 *
 * UX Safety Tier: ${uxLevel}
 * Economic Evidence: ${defaultEvidence}
 */
export const ${exportName} = defineRule({
  ruleId: "${ruleId}",
  rootKey: "${rootKey}",
  uxLevel: "${uxLevel}",
  defaultEvidence: "${defaultEvidence}",${isLedgerHealth ? "\n  isLedgerHealth: true," : ""}
  category: "${category}",
  providers: ${JSON.stringify(providers)},
  copy: {
    en: {
      title: "TODO: concise English title for ${ruleId} (${slug})",
      mechanism: "TODO: explain the exact billing or token mechanism proved by AST/traces.",
      actionSummary: "TODO: one-sentence concrete fix.",
      steps: [
        "TODO: step 1",
        "TODO: step 2",
      ],
      verifyNote: "${uxLevel === "L0" ? "Zero UX change — verify metric delta directly after deploy." : "Verify net Cost per Successful Task (CPP) and zero critical regressions via trimto replay / trimto bench."}",
    },
    zh: {
      title: "TODO：${ruleId}（${slug}）简明中文标题",
      mechanism: "TODO：说明该问题的确切计费或 Token 浪费机理。",
      actionSummary: "TODO：一句话给出具体修复方案。",
      steps: [
        "TODO：修复步骤 1",
        "TODO：修复步骤 2",
      ],
      verifyNote: "${uxLevel === "L0" ? "零体验风险（L0）— 上线后直接核对对应指标下降即可。" : "须经 trimto replay / trimto bench 验证净 CPP 下降且核心用例零退化。"}",
    },
  },
  falsePositiveGuards: [
    "TODO: document exact condition under which this rule MUST stay silent",
  ],
  qualityRisks: ${qualityRisksBlock},
  evaluate(ctx): Finding[] {
    const findings: Finding[] = [];
    // TODO: inspect ctx.groups / ctx.scan.callsites / ctx.ledger / ctx.toolEvents
    // Remember TrimTo v2 accounting invariants:
    // - Never multiply spend by arbitrary percentages!
    // - If economicEvidence === "A", keep estimatedSavings.microUsdRange = unavailable("addressable_spend_only")
    // - If economicEvidence === "E" or "S", populate exact costClaims for marginal deduplication
    void ctx;
    void unavailable;
    return findings;
  },
});
`;

const testSource = `import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAudit } from "../../src/app/audit.js";
import { ${exportName} } from "../../src/rules/builtin/${fileSlug}.js";

describe("Rule ${ruleId} (${slug})", () => {
  it("TRUE POSITIVE: triggers on confirmed pattern with valid evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-rule-${fileSlug}-tp-"));
    try {
      // TODO: write minimal fixture file / trace that MUST trigger ${ruleId}
      const report = runAudit({ projectPath: dir });
      assert.ok(${exportName}.ruleId === "${ruleId}");
      assert.ok(Array.isArray(report.findings));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("FALSE POSITIVE GUARD: stays silent on safe/compliant implementation", () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-rule-${fileSlug}-fp-"));
    try {
      // TODO: write minimal safe fixture that MUST NOT trigger ${ruleId}
      const report = runAudit({ projectPath: dir });
      assert.equal(
        report.findings.some((f) => f.ruleId === "${ruleId}"),
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
`;

if (args["dry-run"]) {
  console.log(`[dry-run] Would create:\n  ${ruleFilePath}\n  ${testFilePath}\n  and register ${exportName} in ${registryPath}`);
  process.exit(0);
}

mkdirSync(dirname(ruleFilePath), { recursive: true });
mkdirSync(dirname(testFilePath), { recursive: true });
writeFileSync(ruleFilePath, ruleSource, "utf8");
writeFileSync(testFilePath, testSource, "utf8");

// Auto-register in src/rules/registry.ts
const registrySrc = readFileSync(registryPath, "utf8");
const importMarker = "// <trimto:rules-import>";
const listMarker = "// <trimto:rules-list>";
if (registrySrc.includes(importMarker) && registrySrc.includes(listMarker)) {
  const updated = registrySrc
    .replace(
      importMarker,
      `import { ${exportName} } from "./builtin/${fileSlug}.js";\n${importMarker}`,
    )
    .replace(listMarker, `${exportName},\n  ${listMarker}`);
  writeFileSync(registryPath, updated, "utf8");
}

console.log(`✔ Created rule:  src/rules/builtin/${fileSlug}.ts`);
console.log(`✔ Created test:  test/rules/${fileSlug}.test.ts`);
console.log(`✔ Registered in: src/rules/registry.ts`);
console.log(`\nNext steps:`);
console.log(`  1. Implement evaluate(ctx) and bilingual copy in src/rules/builtin/${fileSlug}.ts`);
console.log(`  2. Add real True Positive + False Positive Guard fixtures in test/rules/${fileSlug}.test.ts`);
console.log(`  3. Run: npm run typecheck && npm test`);

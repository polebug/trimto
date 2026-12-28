import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { emptyLedgerAggregation, runAudit } from "../src/app/audit.js";
import { loadPriceCatalog } from "../src/core/pricing.js";
import type { DetectorContext } from "../src/detectors/correlate.js";
import { loadProjectRuleConfig } from "../src/rules/loader.js";
import { BUILTIN_RULES } from "../src/rules/registry.js";
import type { TrimToRule } from "../src/rules/types.js";
import { scanRepository } from "../src/scanner/index.js";

/**
 * Reusable conformance validator — every built-in rule and community PR rule
 * MUST satisfy these invariants automatically in CI.
 */
export function assertRuleConforms(rule: TrimToRule): void {
  assert.match(
    rule.ruleId,
    /^(?:L[012]-\d{2}|D7\.\d+|CUSTOM-[A-Z0-9-]+)$/,
    `Invalid ruleId format: ${rule.ruleId}`,
  );
  assert.ok(rule.rootKey.trim().length > 0, `${rule.ruleId}: rootKey must be non-empty`);
  assert.ok(["L0", "L1", "L2"].includes(rule.uxLevel), `${rule.ruleId}: invalid uxLevel`);
  assert.ok(
    ["E", "S", "A", "B", "L"].includes(rule.defaultEvidence),
    `${rule.ruleId}: invalid defaultEvidence`,
  );

  // Prefix must match uxLevel for L0/L1/L2 rules
  if (rule.ruleId.startsWith("L0-")) assert.equal(rule.uxLevel, "L0", `${rule.ruleId} must have uxLevel L0`);
  if (rule.ruleId.startsWith("L1-")) assert.equal(rule.uxLevel, "L1", `${rule.ruleId} must have uxLevel L1`);
  if (rule.ruleId.startsWith("L2-")) assert.equal(rule.uxLevel, "L2", `${rule.ruleId} must have uxLevel L2`);

  // Bilingual copy completeness
  for (const lang of ["en", "zh"] as const) {
    const c = rule.copy[lang];
    assert.ok(c.title.trim().length > 0, `${rule.ruleId}: copy.${lang}.title missing`);
    assert.ok(c.mechanism.trim().length > 0, `${rule.ruleId}: copy.${lang}.mechanism missing`);
    assert.ok(c.actionSummary.trim().length > 0, `${rule.ruleId}: copy.${lang}.actionSummary missing`);
    assert.ok(c.steps.length >= 1, `${rule.ruleId}: copy.${lang}.steps must have >=1 step`);
    assert.ok(c.verifyNote.trim().length > 0, `${rule.ruleId}: copy.${lang}.verifyNote missing`);
    assert.equal(c.title.includes("TODO"), false, `${rule.ruleId}: copy.${lang}.title still contains TODO`);
  }

  // False-positive guards required on every rule
  assert.ok(
    rule.falsePositiveGuards.length >= 1,
    `${rule.ruleId}: must declare at least 1 falsePositiveGuard`,
  );

  // L2 Hard Gate: qualityRisks MUST be non-empty and defaultEvidence MUST be "A" (Addressable Spend Pool)
  if (rule.uxLevel === "L2") {
    assert.ok(
      rule.qualityRisks.length >= 1,
      `${rule.ruleId}: L2 rule MUST declare explicit qualityRisks`,
    );
    assert.equal(
      rule.defaultEvidence,
      "A",
      `${rule.ruleId}: L2 rule MUST default to Addressable Spend Pool ("A") before paired bench`,
    );
  }

  // Ledger health rules must use evidence "L"
  if (rule.isLedgerHealth) {
    assert.equal(rule.defaultEvidence, "L", `${rule.ruleId}: ledger health rule must use evidence "L"`);
  }

  // Empty-context safety: must return [] cleanly without throwing
  const emptyCtx: DetectorContext = {
    scan: {
      schemaVersion: "trimto.scan.v1",
      scannedAt: new Date().toISOString(),
      projectPath: "/tmp/empty",
      filesScanned: 0,
      languageCounts: { ts: 0, js: 0, py: 0 },
      pythonScannerMode: "skipped",
      callsites: [],
      logSources: [],
      toolHandlersWithUnboundedOutput: [],
      elapsedMs: 0,
    },
    ledger: emptyLedgerAggregation(),
    toolEvents: [],
    groups: [],
    catalog: loadPriceCatalog(),
    windowDays: 14,
  };
  const emptyOut = rule.evaluate(emptyCtx);
  assert.deepEqual(emptyOut, [], `${rule.ruleId}: evaluate(emptyCtx) must return []`);
}

describe("Rule Conformance Gate & External Plugin Loader", () => {
  it("validates EVERY built-in rule against TrimTo v2 quality, UX-tier, bilingual copy, and accounting invariants", () => {
    assert.equal(BUILTIN_RULES.length, 84, `Expected 84 registered rules (L0-01..41, L1-01..24, L2-01..17, D7.1-D7.2), found ${BUILTIN_RULES.length}`);

    const seenRuleIds = new Set<string>();
    for (const rule of BUILTIN_RULES) {
      assert.equal(seenRuleIds.has(rule.ruleId), false, `Duplicate ruleId registered: ${rule.ruleId}`);
      seenRuleIds.add(rule.ruleId);
      assertRuleConforms(rule);
    }

    // Ensure complete contiguous coverage across the full 2026 spec catalog
    for (let i = 1; i <= 41; i++) {
      const id = `L0-${String(i).padStart(2, "0")}`;
      assert.ok(seenRuleIds.has(id), `Missing built-in rule ${id}`);
    }
    for (let i = 1; i <= 24; i++) {
      const id = `L1-${String(i).padStart(2, "0")}`;
      assert.ok(seenRuleIds.has(id), `Missing built-in rule ${id}`);
    }
    for (let i = 1; i <= 17; i++) {
      const id = `L2-${String(i).padStart(2, "0")}`;
      assert.ok(seenRuleIds.has(id), `Missing built-in rule ${id}`);
    }
    assert.ok(seenRuleIds.has("D7.1"));
    assert.ok(seenRuleIds.has("D7.2"));
  });

  it("loads local custom rules from .trimto/rules/*.mjs and honors disableRules in trimto.config.mjs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trimto-plugin-loader-"));
    try {
      mkdirSync(join(dir, ".trimto", "rules"), { recursive: true });
      writeFileSync(
        join(dir, "app.ts"),
        `import { generateText } from 'ai';
export function customCaller() {
  return generateText({
    model: 'openai/gpt-5.4',
    verbosity: 'high',
    prompt: 'hello',
    telemetry: { functionId: 'custom.fn' },
  });
}
`,
        "utf8",
      );

      // Write an external custom plugin rule in .trimto/rules/
      writeFileSync(
        join(dir, ".trimto", "rules", "custom-demo.mjs"),
        `export default {
  ruleId: "CUSTOM-01",
  rootKey: "custom_org_policy",
  uxLevel: "L0",
  defaultEvidence: "A",
  category: "D3_TOOLS_PROMPTS",
  providers: ["openai"],
  copy: {
    en: {
      title: "Custom Org Policy Check",
      mechanism: "Triggered by local custom plugin rule.",
      actionSummary: "Apply organization-specific prompt policy.",
      steps: ["Update callsite per org standard"],
      verifyNote: "Zero UX change — custom org rule.",
    },
    zh: {
      title: "自定义团队规范检查",
      mechanism: "由本地自定义插件规则触发。",
      actionSummary: "按团队规范调整调用点。",
      steps: ["按团队规范更新调用点"],
      verifyNote: "零体验影响 — 自定义规则。",
    },
  },
  falsePositiveGuards: ["Only triggers on functionId === 'custom.fn'"],
  qualityRisks: [],
  evaluate(ctx) {
    const hit = ctx.scan.callsites.find((c) => c.functionId === "custom.fn");
    if (!hit) return [];
    return [{
      id: "custom-01-hit",
      rootKey: "custom_org_policy",
      category: "D3_TOOLS_PROMPTS",
      severity: "low",
      featureKey: "custom.fn",
      title: "Custom plugin detected custom.fn",
      currentSpendMicroUsd: { kind: "unavailable", reason: "static_only" },
      estimatedSavings: {
        microUsdRange: { kind: "unavailable", reason: "static_only" },
        tokensRange: { kind: "unavailable", reason: "static_only" },
        confidence: "high",
        requiresBenchVerification: false,
        formula: "custom_org_rule",
      },
      codeRefs: [{ file: hit.file, line: hit.line }],
      traceEvidenceRefs: [hit.file + ":" + hit.line],
      remediation: { summary: "Apply org standard", steps: ["Update callsite"] },
    }];
  },
};
`,
        "utf8",
      );

      // Disable built-in L2-06 via trimto.config.mjs
      writeFileSync(
        join(dir, "trimto.config.mjs"),
        `export default { disableRules: ["L2-06"] };\n`,
        "utf8",
      );

      const loaded = await loadProjectRuleConfig(dir);
      assert.equal(loaded.warnings.length, 0);
      assert.equal(loaded.customRules.length, 1);
      assert.equal(loaded.customRules[0].ruleId, "CUSTOM-01");
      assert.deepEqual(loaded.disabledRuleIds, ["L2-06"]);

      // Custom rule passes the exact same conformance gate!
      assertRuleConforms(loaded.customRules[0]);

      const scan = scanRepository(dir);
      const report = runAudit({
        projectPath: dir,
        scan,
        customRules: loaded.customRules,
        disabledRuleIds: loaded.disabledRuleIds,
      });

      assert.ok(
        report.findings.some((f) => f.ruleId === "CUSTOM-01" && f.uxLevel === "L0"),
        "Custom plugin rule must emit findings with auto-populated metadata",
      );
      assert.equal(
        report.findings.some((f) => f.ruleId === "L2-06"),
        false,
        "Disabled built-in rule L2-06 must be suppressed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

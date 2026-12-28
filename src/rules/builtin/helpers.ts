import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PricedLlmEvent } from "../../core/ledger.js";
import {
  type EconomicEvidenceKind,
  type Finding,
  type FindingCategory,
  type UxSafetyLevel,
  known,
  unavailable,
} from "../../core/types.js";
import type { CorrelatedGroup, DetectorContext } from "../../detectors/correlate.js";
import type { TrimToRule } from "../types.js";

// Per-audit source cache so 80+ built-in rules read each source file at most once (<10ms total).
const fileCache = new WeakMap<DetectorContext, Map<string, string | null>>();

export function readProjectSource(ctx: DetectorContext, relFile: string): string | null {
  let cache = fileCache.get(ctx);
  if (!cache) {
    cache = new Map();
    fileCache.set(ctx, cache);
  }
  if (cache.has(relFile)) return cache.get(relFile) ?? null;
  let content: string | null = null;
  try {
    content = readFileSync(resolve(ctx.scan.projectPath, relFile), "utf8");
  } catch {
    content = null;
  }
  cache.set(relFile, content);
  return content;
}

/** Strips single-line and block comments so comment text never triggers false-positive code rules. */
export function stripCodeComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1")
    .replace(/(^|\s)#[^\n]*/g, "$1");
}

/** Finds the 1-indexed line number of the first regex match in `source` (returns -1 if none). */
export function findMatchLine(source: string, pattern: RegExp): number {
  const m = pattern.exec(source);
  if (!m || m.index === undefined) return -1;
  let line = 1;
  for (let i = 0; i < m.index; i++) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** Returns a local slice of source lines centered around a 1-indexed line number. */
export function getLineWindow(source: string, line: number, before = 12, after = 24): string {
  const lines = source.split(/\r?\n/);
  const start = Math.max(0, line - 1 - before);
  const end = Math.min(lines.length, line - 1 + after);
  return lines.slice(start, end).join("\n");
}

/** Cash-billed events (excludes $0 fixed-quota subscription calls). */
export function cashEventsOf(group: CorrelatedGroup): PricedLlmEvent[] {
  return group.pricedEvents.filter((e) => e.event.billingMode !== "subscription");
}

/** Marginal cash cost in micro-USD for a single priced event. */
export function eventCashMicroUsd(pe: PricedLlmEvent): number {
  return pe.priced.cashCostMicroUsd.kind === "known" ? pe.priced.cashCostMicroUsd.value : 0;
}

export function sumMicroUsd(events: readonly PricedLlmEvent[]): number {
  let total = 0;
  for (const e of events) total += eventCashMicroUsd(e);
  return total;
}

export function cacheHitRateOf(group: CorrelatedGroup | undefined): number {
  if (!group?.breakdown) return 0;
  const t = group.breakdown.tokens;
  const denom = t.uncachedInput + t.cacheRead + t.cacheWriteShort + t.cacheWriteLong;
  return denom > 0 ? t.cacheRead / denom : 0;
}

export function cacheWriteTokensOf(pe: PricedLlmEvent): number {
  return pe.event.cacheWriteShortTokens + pe.event.cacheWriteLongTokens;
}

export function featureKeyForCallsite(cs: {
  readonly functionId?: string;
  readonly surface?: string;
  readonly enclosingFunction?: string;
  readonly file: string;
}): string {
  return cs.functionId ?? cs.surface ?? cs.enclosingFunction ?? cs.file;
}

export function spendForFeature(ctx: DetectorContext, featureKey: string): number | null {
  const g = ctx.groups.find((x) => x.featureKey === featureKey);
  if (!g) return null;
  const cash = cashEventsOf(g);
  if (cash.length === 0) return null;
  return sumMicroUsd(cash);
}

export function makePoolFinding(opts: {
  readonly rule: Pick<
    TrimToRule,
    "ruleId" | "rootKey" | "uxLevel" | "defaultEvidence" | "category" | "copy" | "falsePositiveGuards" | "qualityRisks" | "isLedgerHealth"
  >;
  readonly featureKey: string;
  readonly title: string;
  readonly severity?: Finding["severity"];
  readonly spendMicroUsd?: number | null;
  readonly exactSavingsMicroUsd?: readonly [number, number] | null;
  readonly evidenceOverride?: EconomicEvidenceKind;
  readonly codeRefs?: Finding["codeRefs"];
  readonly traceEvidenceRefs?: readonly string[];
  readonly formula: string;
  readonly codeHint?: string;
  readonly benchHint?: string;
  readonly requiresBench?: boolean;
}): Finding {
  const spend = opts.spendMicroUsd;
  const hasSpend = typeof spend === "number" && spend > 0;
  const hasSav = Boolean(opts.exactSavingsMicroUsd && opts.exactSavingsMicroUsd[1] > 0);
  const evidence: EconomicEvidenceKind =
    opts.evidenceOverride ??
    (opts.rule.isLedgerHealth ? "L" : hasSav ? opts.rule.defaultEvidence : "A");

  return {
    id: `${opts.rule.ruleId.toLowerCase()}-${opts.rule.rootKey}-${opts.featureKey}`,
    ruleId: opts.rule.ruleId,
    rootKey: opts.rule.rootKey,
    uxLevel: opts.rule.uxLevel as UxSafetyLevel,
    economicEvidence: evidence,
    ...(opts.rule.isLedgerHealth ? { isLedgerHealth: true } : {}),
    category: opts.rule.category as FindingCategory,
    severity:
      opts.severity ??
      (hasSpend && spend >= 10_000_000 ? "high" : hasSpend && spend >= 1_000_000 ? "medium" : "low"),
    featureKey: opts.featureKey,
    title: opts.title,
    currentSpendMicroUsd: hasSpend ? known(spend) : unavailable("static_only"),
    addressableSpendMicroUsd: hasSpend ? known(spend) : unavailable("static_only"),
    estimatedSavings: {
      microUsdRange: hasSav
        ? known<[number, number]>([opts.exactSavingsMicroUsd![0], opts.exactSavingsMicroUsd![1]])
        : unavailable(hasSpend ? "requires_replay" : "static_only"),
      tokensRange: unavailable(hasSpend ? "requires_replay" : "static_only"),
      confidence: hasSav ? "high" : "medium",
      requiresBenchVerification:
        opts.requiresBench ?? (opts.rule.uxLevel === "L2" || opts.rule.uxLevel === "L1"),
      formula: opts.formula,
    },
    codeRefs: opts.codeRefs ?? [],
    traceEvidenceRefs: [...(opts.traceEvidenceRefs ?? [])],
    falsePositiveGuards: [...opts.rule.falsePositiveGuards],
    ...(opts.rule.qualityRisks.length > 0 ? { qualityRisks: [...opts.rule.qualityRisks] } : {}),
    remediation: {
      summary: opts.rule.copy.en.actionSummary,
      steps: [...opts.rule.copy.en.steps],
      ...(opts.codeHint ? { codeHint: opts.codeHint } : {}),
      ...(opts.benchHint ? { benchHint: opts.benchHint } : {}),
    },
  };
}

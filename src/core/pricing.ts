import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CanonicalLlmEvent,
  type CostBucketsMicroUsd,
  type ModelTier,
  type Value,
  known,
  unavailable,
} from "./types.js";

export interface ModelPriceRule {
  readonly pattern: string;
  readonly provider: string;
  readonly tier: ModelTier;
  readonly inputSemantics: "disjoint" | "inclusive";
  readonly inputPerMTok: number;
  readonly cacheReadPerMTok: number;
  readonly cacheWriteShortPerMTok?: number;
  readonly cacheWriteLongPerMTok?: number;
  readonly outputPerMTok: number;
  readonly longContextThreshold?: number;
  readonly longContextInputMultiplier?: number;
  readonly longContextOutputMultiplier?: number;
  readonly suggestedMidTier?: string;
  readonly effectiveFrom?: string;
  readonly sourceUrl?: string;
}

export interface PriceCatalog {
  readonly catalogVersion: string;
  readonly models: ModelPriceRule[];
}

export interface PricedEventResult {
  readonly costMicroUsd: Value<number>;
  /** Marginal cash cost (0 for fixed subscription quota calls). */
  readonly cashCostMicroUsd: Value<number>;
  readonly buckets: CostBucketsMicroUsd;
  /** True when per-bucket amounts were proportionally allocated from a reported total or are unverified due to unknown pricing. */
  readonly bucketsAllocated: boolean;
  readonly pricingUnknown: boolean;
  readonly rule: ModelPriceRule | null;
  readonly appliedLongContextCliff: boolean;
  readonly priceSource: "reported" | "catalog" | "unpriced" | "subscription";
}

const ZERO_BUCKETS: CostBucketsMicroUsd = {
  uncachedInput: 0,
  cacheRead: 0,
  cacheWriteShort: 0,
  cacheWriteLong: 0,
  output: 0,
  longContextSurcharge: 0,
  tierSurcharge: 0,
  serverTool: 0,
  unallocated: 0,
};

let cachedCatalog: PriceCatalog | null = null;

export function loadPriceCatalog(overridePath?: string): PriceCatalog {
  if (!overridePath && cachedCatalog) return cachedCatalog;
  const here = dirname(fileURLToPath(import.meta.url));
  const bundledPaths = [
    resolve(here, "../data/prices.json"),
    resolve(here, "../../src/data/prices.json"),
  ];
  let base: PriceCatalog = { catalogVersion: "empty", models: [] };
  for (const p of bundledPaths) {
    if (existsSync(p)) {
      base = JSON.parse(readFileSync(p, "utf8")) as PriceCatalog;
      break;
    }
  }

  const userPath = overridePath ?? resolve(homedir(), ".config/trimto/prices.json");
  if (existsSync(userPath)) {
    try {
      const custom = JSON.parse(readFileSync(userPath, "utf8")) as Partial<PriceCatalog>;
      if (Array.isArray(custom.models) && custom.models.length > 0) {
        base = {
          catalogVersion: custom.catalogVersion ?? `${base.catalogVersion}+user`,
          models: [...custom.models, ...base.models],
        };
      }
    } catch {
      // Ignore malformed user override silently
    }
  }

  if (!overridePath) cachedCatalog = base;
  return base;
}

/** Strips provider prefixes like `openai/`, `anthropic/`, `google/`, `vertex/` and normalizes case. */
export function normalizeModelId(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const slashIdx = trimmed.lastIndexOf("/");
  const bare = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return bare.replace(/^models\//, "");
}

function extractProviderHint(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0) return undefined;
  const prefix = trimmed.slice(0, slashIdx);
  if (prefix === "vertex" || prefix === "gemini") return "google";
  if (prefix === "bedrock") return undefined;
  return prefix;
}

function wildcardMatch(pattern: string, value: string): boolean {
  const normPat = pattern.toLowerCase();
  const normVal = value.toLowerCase();
  const escaped = normPat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(normVal);
}

/**
 * Specificity score for model pattern matching:
 * exact literal > longer literal prefix (excluding `*`) > wildcard fallback.
 * Prevents generic patterns like `gpt-5*` from shadowing specific variants like `gpt-5.4-mini*`.
 */
function patternSpecificity(pattern: string, matchedExact: boolean): number {
  const literalLen = pattern.replaceAll("*", "").length;
  const wildcardCount = (pattern.match(/\*/g) ?? []).length;
  return (matchedExact ? 10_000 : 0) + literalLen * 10 - wildcardCount * 5;
}

export function resolveModelPrice(
  catalog: PriceCatalog,
  rawModelId: string,
  providerHint?: string,
): ModelPriceRule | null {
  if (!rawModelId) return null;
  const norm = normalizeModelId(rawModelId);
  const hyphenated = norm.replace(/(\d)\.(\d)/g, "$1-$2");
  const effectiveProvider = (providerHint?.trim().toLowerCase() || extractProviderHint(rawModelId)) ?? undefined;

  let bestRule: ModelPriceRule | null = null;
  let bestScore = -1;

  for (let i = 0; i < catalog.models.length; i++) {
    const rule = catalog.models[i];
    if (effectiveProvider && rule.provider !== effectiveProvider) {
      // Allow gateway/bedrock/openrouter prefixes that don't match canonical vendor names
      if (["openai", "anthropic", "google", "deepseek"].includes(effectiveProvider)) {
        continue;
      }
    }
    const normPat = rule.pattern.toLowerCase();
    const matchedExact = normPat === norm || normPat === hyphenated;
    const matched = matchedExact || wildcardMatch(rule.pattern, norm) || wildcardMatch(rule.pattern, hyphenated);
    if (!matched) continue;

    // Slight tie-breaker favoring earlier entries (e.g. user overrides prepended to catalog)
    const score = patternSpecificity(rule.pattern, matchedExact) * 1000 - i;
    if (score > bestScore) {
      bestScore = score;
      bestRule = rule;
    }
  }
  return bestRule;
}

/** Exact micro-USD conversion using BigInt so billion-token sums never overflow IEEE-754. */
export function tokensToMicroUsd(tokens: number, usdPerMTok: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(usdPerMTok) || usdPerMTok <= 0) {
    return 0;
  }
  // 1 USD = 1_000_000 micro-USD; 1M tokens = 1_000_000 tokens -> tokens * usdPerMTok = micro-USD!
  // Scale usdPerMTok by 10_000 to preserve 4 decimal places in BigInt math.
  const scaledRate = BigInt(Math.round(usdPerMTok * 10_000));
  const bigTok = BigInt(Math.round(tokens));
  const micro = (bigTok * scaledRate + 5_000n) / 10_000n;
  return Number(micro);
}

export function priceEvent(event: CanonicalLlmEvent, catalog: PriceCatalog): PricedEventResult {
  const rule = resolveModelPrice(catalog, event.modelId, event.provider);
  const isSubscription = event.billingMode === "subscription";

  // Fixed-quota subscription calls have $0 marginal cash cost (never fabricate cash savings!).
  if (isSubscription && (event.reportedCostUsd === undefined || event.reportedCostUsd === 0)) {
    return {
      costMicroUsd: known(0),
      cashCostMicroUsd: known(0),
      buckets: ZERO_BUCKETS,
      bucketsAllocated: false,
      pricingUnknown: !rule,
      rule,
      appliedLongContextCliff: false,
      priceSource: "subscription",
    };
  }

  if (typeof event.reportedCostUsd === "number" && Number.isFinite(event.reportedCostUsd) && event.reportedCostUsd >= 0) {
    const reportedMicro = Math.round(event.reportedCostUsd * 1_000_000);
    const cashMicro = isSubscription ? 0 : reportedMicro;
    if (rule) {
      const est = computeRuleCost(event, rule);
      const estTotal = sumBuckets(est.buckets);
      if (estTotal > 0) {
        const scale = reportedMicro / estTotal;
        const scaled: CostBucketsMicroUsd = {
          uncachedInput: Math.round(est.buckets.uncachedInput * scale),
          cacheRead: Math.round(est.buckets.cacheRead * scale),
          cacheWriteShort: Math.round(est.buckets.cacheWriteShort * scale),
          cacheWriteLong: Math.round(est.buckets.cacheWriteLong * scale),
          output: Math.round(est.buckets.output * scale),
          longContextSurcharge: Math.round(est.buckets.longContextSurcharge * scale),
          tierSurcharge: Math.round(est.buckets.tierSurcharge * scale),
          serverTool: Math.round(est.buckets.serverTool * scale),
        };
        return {
          costMicroUsd: known(reportedMicro),
          cashCostMicroUsd: known(cashMicro),
          buckets: scaled,
          bucketsAllocated: true,
          pricingUnknown: false,
          rule,
          appliedLongContextCliff: est.appliedLongContextCliff,
          priceSource: isSubscription ? "subscription" : "reported",
        };
      }
    }
    // P0 invariant: when pricing rule is unknown, preserve authoritative reported total
    // in `unallocated` WITHOUT mislabeling it as 100% uncachedInput or fabricating synthetic cliffs!
    return {
      costMicroUsd: known(reportedMicro),
      cashCostMicroUsd: known(cashMicro),
      buckets: { ...ZERO_BUCKETS, unallocated: reportedMicro },
      bucketsAllocated: true,
      pricingUnknown: !rule,
      rule,
      appliedLongContextCliff: false,
      priceSource: isSubscription ? "subscription" : "reported",
    };
  }

  if (!rule) {
    return {
      costMicroUsd: unavailable(`unpriced_model:${event.modelId}`),
      cashCostMicroUsd: unavailable(`unpriced_model:${event.modelId}`),
      buckets: ZERO_BUCKETS,
      bucketsAllocated: false,
      pricingUnknown: true,
      rule: null,
      appliedLongContextCliff: false,
      priceSource: "unpriced",
    };
  }

  const computed = computeRuleCost(event, rule);
  const total = sumBuckets(computed.buckets);
  return {
    costMicroUsd: known(total),
    cashCostMicroUsd: known(isSubscription ? 0 : total),
    buckets: computed.buckets,
    bucketsAllocated: false,
    pricingUnknown: false,
    rule,
    appliedLongContextCliff: computed.appliedLongContextCliff,
    priceSource: isSubscription ? "subscription" : "catalog",
  };
}

export function estimateCatalogCostMicroUsd(
  event: CanonicalLlmEvent,
  catalog: PriceCatalog,
): number | null {
  const rule = resolveModelPrice(catalog, event.modelId, event.provider);
  if (!rule) return null;
  return sumBuckets(computeRuleCost(event, rule).buckets);
}

function computeRuleCost(
  event: CanonicalLlmEvent,
  rule: ModelPriceRule,
): { buckets: CostBucketsMicroUsd; appliedLongContextCliff: boolean } {
  const baseUncached = tokensToMicroUsd(event.inputTokens, rule.inputPerMTok);
  const baseCacheRead = tokensToMicroUsd(event.cacheReadTokens, rule.cacheReadPerMTok);
  const cwShortRate = rule.cacheWriteShortPerMTok ?? rule.inputPerMTok;
  const cwLongRate = rule.cacheWriteLongPerMTok ?? cwShortRate;
  const baseCacheWriteShort = tokensToMicroUsd(event.cacheWriteShortTokens, cwShortRate);
  const baseCacheWriteLong = tokensToMicroUsd(event.cacheWriteLongTokens, cwLongRate);
  // Gemini reports thoughtsTokenCount separately from candidatesTokenCount; OpenAI includes reasoning inside outputTokens.
  const baseOutput = tokensToMicroUsd(event.outputTokens, rule.outputPerMTok);

  let longContextSurcharge = 0;
  let appliedLongContextCliff = false;
  if (
    rule.longContextThreshold &&
    event.totalInputTokens > rule.longContextThreshold
  ) {
    appliedLongContextCliff = true;
    const inMult = (rule.longContextInputMultiplier ?? 1) - 1;
    const outMult = (rule.longContextOutputMultiplier ?? 1) - 1;
    if (inMult > 0) {
      longContextSurcharge += Math.round(
        (baseUncached + baseCacheRead + baseCacheWriteShort + baseCacheWriteLong) * inMult,
      );
    }
    if (outMult > 0) {
      longContextSurcharge += Math.round(baseOutput * outMult);
    }
  }

  const subTotal =
    baseUncached +
    baseCacheRead +
    baseCacheWriteShort +
    baseCacheWriteLong +
    baseOutput +
    longContextSurcharge;

  let tierSurcharge = 0;
  let tierScale = 1.0;
  if (event.serviceTier === "priority") {
    tierSurcharge = Math.round(subTotal * 0.5);
  } else if (event.serviceTier === "batch" || event.serviceTier === "flex") {
    tierScale = 0.5;
  } else if (event.backgroundCompletionWindow === "8h") {
    tierScale = 0.6; // 40% discount
  } else if (event.backgroundCompletionWindow === "2h") {
    tierScale = 0.7; // 30% discount
  }

  // Server web search / grounding calls (~$10 / 1,000 calls = 10,000 micro-USD per call)
  const serverTool = (event.serverToolCalls ?? 0) * 10_000;

  return {
    appliedLongContextCliff,
    buckets: {
      uncachedInput: Math.round(baseUncached * tierScale),
      cacheRead: Math.round(baseCacheRead * tierScale),
      cacheWriteShort: Math.round(baseCacheWriteShort * tierScale),
      cacheWriteLong: Math.round(baseCacheWriteLong * tierScale),
      output: Math.round(baseOutput * tierScale),
      longContextSurcharge: Math.round(longContextSurcharge * tierScale),
      tierSurcharge,
      serverTool,
    },
  };
}

export function sumBuckets(b: CostBucketsMicroUsd): number {
  return (
    b.uncachedInput +
    b.cacheRead +
    b.cacheWriteShort +
    b.cacheWriteLong +
    b.output +
    b.longContextSurcharge +
    b.tierSurcharge +
    b.serverTool +
    (b.unallocated ?? 0)
  );
}

export function formatUsd(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  const abs = Math.abs(usd);
  const sign = usd < 0 ? "-" : "";
  if (abs === 0) return "$0.00";
  if (abs >= 1000) return `${sign}$${abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`;
  if (abs >= 0.01) return `${sign}$${abs.toFixed(3)}`;
  return `${sign}$${abs.toFixed(4)}`;
}

export function formatUsdCompact(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  if (Math.abs(usd) >= 100) {
    const sign = usd < 0 ? "-" : "";
    return `${sign}$${Math.round(Math.abs(usd)).toLocaleString("en-US")}`;
  }
  return formatUsd(microUsd);
}

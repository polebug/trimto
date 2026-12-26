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
}

export interface PriceCatalog {
  readonly catalogVersion: string;
  readonly models: ModelPriceRule[];
}

export interface PricedEventResult {
  readonly costMicroUsd: Value<number>;
  readonly buckets: CostBucketsMicroUsd;
  readonly rule: ModelPriceRule | null;
  readonly appliedLongContextCliff: boolean;
  readonly priceSource: "reported" | "catalog" | "unpriced";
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

/** Strips provider prefixes like `openai/`, `anthropic/`, `google/`, `vertex/` and normalizes dots/hyphens. */
export function normalizeModelId(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const slashIdx = trimmed.lastIndexOf("/");
  const bare = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return bare.replace(/^models\//, "");
}

function wildcardMatch(pattern: string, value: string): boolean {
  const normPat = pattern.toLowerCase();
  const normVal = value.toLowerCase();
  const escaped = normPat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(normVal);
}

export function resolveModelPrice(catalog: PriceCatalog, rawModelId: string): ModelPriceRule | null {
  if (!rawModelId) return null;
  const norm = normalizeModelId(rawModelId);
  // Also allow matching dots vs hyphens for versions like claude-haiku-4.5 vs claude-haiku-4-5
  const hyphenated = norm.replace(/(\d)\.(\d)/g, "$1-$2");
  for (const rule of catalog.models) {
    if (wildcardMatch(rule.pattern, norm) || wildcardMatch(rule.pattern, hyphenated)) {
      return rule;
    }
  }
  return null;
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
  const rule = resolveModelPrice(catalog, event.modelId);

  if (typeof event.reportedCostUsd === "number" && Number.isFinite(event.reportedCostUsd) && event.reportedCostUsd >= 0) {
    const reportedMicro = Math.round(event.reportedCostUsd * 1_000_000);
    // Still compute proportional bucket breakdown when rule exists so Cost Composition chart is accurate.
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
          buckets: scaled,
          rule,
          appliedLongContextCliff: est.appliedLongContextCliff,
          priceSource: "reported",
        };
      }
    }
    // When rule is unknown (e.g., custom/internal gateway alias) but reportedCostUsd is known,
    // apportion reported spend across token buckets using standard industry relative weights
    // (1.0 uncached, 0.1 cache read, 1.25 5m write, 2.0 1h write, 5.0 output), including standard
    // 2× input / 1.5× output long-context cliff surcharge above 200k (or 272k for OpenAI gpt-*).
    const wUncached = event.inputTokens * 1.0;
    const wCacheRead = event.cacheReadTokens * 0.1;
    const wCwShort = event.cacheWriteShortTokens * 1.25;
    const wCwLong = event.cacheWriteLongTokens * 2.0;
    const wInputTotal = wUncached + wCacheRead + wCwShort + wCwLong;
    const wOutput = event.outputTokens * 5.0;
    const wBaseSum = wInputTotal + wOutput;
    if (wBaseSum > 0 && reportedMicro > 0) {
      const cliffThreshold = /(?:^|\/)gpt-/i.test(event.modelId) ? 272_000 : 200_000;
      const isCliff = event.totalInputTokens > cliffThreshold;
      let longContextSurcharge = 0;
      if (isCliff) {
        const wSurcharge = wInputTotal * 1.0 + wOutput * 0.5;
        longContextSurcharge = Math.round((reportedMicro * wSurcharge) / (wBaseSum + wSurcharge));
      }
      const baseMicro = Math.max(0, reportedMicro - longContextSurcharge);
      const u = Math.round((baseMicro * wUncached) / wBaseSum);
      const cr = Math.round((baseMicro * wCacheRead) / wBaseSum);
      const cws = Math.round((baseMicro * wCwShort) / wBaseSum);
      const cwl = Math.round((baseMicro * wCwLong) / wBaseSum);
      const out = Math.max(0, baseMicro - u - cr - cws - cwl);
      return {
        costMicroUsd: known(reportedMicro),
        buckets: {
          ...ZERO_BUCKETS,
          uncachedInput: u,
          cacheRead: cr,
          cacheWriteShort: cws,
          cacheWriteLong: cwl,
          output: out,
          longContextSurcharge,
        },
        rule,
        appliedLongContextCliff: isCliff,
        priceSource: "reported",
      };
    }
    return {
      costMicroUsd: known(reportedMicro),
      buckets: { ...ZERO_BUCKETS, uncachedInput: reportedMicro },
      rule,
      appliedLongContextCliff: false,
      priceSource: "reported",
    };
  }

  if (!rule) {
    return {
      costMicroUsd: unavailable(`unpriced_model:${event.modelId}`),
      buckets: ZERO_BUCKETS,
      rule: null,
      appliedLongContextCliff: false,
      priceSource: "unpriced",
    };
  }

  const computed = computeRuleCost(event, rule);
  return {
    costMicroUsd: known(sumBuckets(computed.buckets)),
    buckets: computed.buckets,
    rule,
    appliedLongContextCliff: computed.appliedLongContextCliff,
    priceSource: "catalog",
  };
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
  let batchScale = 1.0;
  if (event.serviceTier === "priority") {
    tierSurcharge = Math.round(subTotal * 0.5);
  } else if (event.serviceTier === "batch" || event.serviceTier === "flex") {
    batchScale = 0.5;
  }

  // Server web search / grounding calls (~$10 / 1,000 calls = 10,000 micro-USD per call)
  const serverTool = (event.serverToolCalls ?? 0) * 10_000;

  return {
    appliedLongContextCliff,
    buckets: {
      uncachedInput: Math.round(baseUncached * batchScale),
      cacheRead: Math.round(baseCacheRead * batchScale),
      cacheWriteShort: Math.round(baseCacheWriteShort * batchScale),
      cacheWriteLong: Math.round(baseCacheWriteLong * batchScale),
      output: Math.round(baseOutput * batchScale),
      longContextSurcharge: Math.round(longContextSurcharge * batchScale),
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
    b.serverTool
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

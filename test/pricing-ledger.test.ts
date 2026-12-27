import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildLedger } from "../src/core/ledger.js";
import { loadPriceCatalog, priceEvent, resolveModelPrice, tokensToMicroUsd } from "../src/core/pricing.js";
import { normalizeLlmRecord } from "../src/traces/normalize.js";

describe("Pricing & Ledger Invariants", () => {
  const catalog = loadPriceCatalog();

  it("prices Anthropic disjoint tokens with 5m vs 1h cache writes and >200k cliff accurately", () => {
    const ev = normalizeLlmRecord(
      {
        modelId: "anthropic/claude-opus-4-5",
        rawInputTokens: 100_000,
        cacheReadTokens: 150_000, // total input = 250k > 200k cliff!
        cacheWriteShortTokens: 10_000,
        cacheWriteLongTokens: 20_000,
        outputTokens: 10_000,
      },
      "e1",
      catalog,
    )!;
    assert.equal(ev.inputTokens, 100_000);
    assert.equal(ev.totalInputTokens, 280_000);

    const res = priceEvent(ev, catalog);
    assert.equal(res.costMicroUsd.kind, "known");
    assert.equal(res.appliedLongContextCliff, true);
    // Base: in 100k*5=$0.50, cr 150k*0.5=$0.075, cw5m 10k*6.25=$0.0625, cw1h 20k*10=$0.20 => inTotal=$0.8375; out 10k*25=$0.25
    // Cliff surcharge: +100% input ($0.8375) +50% output ($0.125) = $0.9625 -> total $2.05
    assert.equal(res.costMicroUsd.value, 2_050_000);
  });

  it("normalizes OpenAI inclusive input_tokens and prefers authoritative reportedCostUsd", () => {
    const ev = normalizeLlmRecord(
      {
        modelId: "openai/gpt-5",
        rawInputTokens: 100_000,
        cacheReadTokens: 80_000,
        outputTokens: 5_000,
        reportedCostUsd: 0.1234,
      },
      "e2",
      catalog,
    )!;
    assert.equal(ev.inputTokens, 20_000);
    assert.equal(ev.totalInputTokens, 100_000);

    const res = priceEvent(ev, catalog);
    assert.equal(res.priceSource, "reported");
    assert.equal(res.costMicroUsd.kind, "known");
    assert.equal(res.costMicroUsd.value, 123_400);
  });

  it("tracks unknown models honestly as unpriced without fabricating $0 and handles billion-token BigInt math", () => {
    assert.equal(resolveModelPrice(catalog, "custom-internal-v99"), null);
    assert.equal(tokensToMicroUsd(10_000_000_000, 5.0), 50_000_000_000);

    const unknownEv = normalizeLlmRecord(
      { modelId: "custom-internal-v99", rawInputTokens: 500_000, outputTokens: 10_000, functionId: "custom.fn" },
      "e3",
      catalog,
    )!;
    const ledger = buildLedger([unknownEv], catalog);
    assert.equal(ledger.overall.costMicroUsd.kind, "unavailable");
    assert.deepEqual(ledger.overall.unpricedModels, ["custom-internal-v99"]);

    // Custom/unlisted model WITH reportedCostUsd preserves authoritative total WITHOUT fabricating a synthetic long-context cliff!
    const customCliffEv = normalizeLlmRecord(
      {
        modelId: "openai/custom-long-v1",
        rawInputTokens: 300_000,
        cacheReadTokens: 200_000,
        outputTokens: 2_000,
        reportedCostUsd: 0.4,
      },
      "e4",
      catalog,
    )!;
    const customPriced = priceEvent(customCliffEv, catalog);
    assert.equal(customPriced.costMicroUsd.kind, "known");
    assert.equal(customPriced.costMicroUsd.value, 400_000);
    assert.equal(customPriced.pricingUnknown, true);
    assert.equal(customPriced.appliedLongContextCliff, false);
    assert.equal(customPriced.buckets.longContextSurcharge, 0);
  });
});

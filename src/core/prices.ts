import { z } from 'zod'

// Billionths of one USD per token. Keep the sum exact through aggregation.
const rate = z.int().nonnegative()
const rates = z.strictObject({
  input: rate, read: rate, write5m: rate, write1h: rate, output: rate,
})
export const priceTable = z.record(z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/).refine(key => key === key.trim()), rates)
export type Prices = z.infer<typeof priceTable>

// Standard global token rates, https://platform.claude.com/docs/en/about-claude/pricing
export const priceVersion = 'anthropic-standard-2026-12-17'
export const standard: Prices = {
  'claude-haiku-4-5-20251001': { input: 1000, read: 100, write5m: 1250, write1h: 2000, output: 5000 },
  'claude-sonnet-4-6': { input: 3000, read: 300, write5m: 3750, write1h: 6000, output: 15000 },
  'claude-opus-4-6': { input: 5000, read: 500, write5m: 6250, write1h: 10000, output: 25000 },
}

export function tokenPrice(price: Prices[string] | undefined, tokens: {
  input: number, read: number, write: number, write5m?: number, write1h?: number, output: number,
}) {
  if (!price) return { gap: 'unknown-model' } as const
  const { input, read, write, write5m = 0, write1h = 0, output } = tokens
  if (write5m + write1h !== write || (write && (tokens.write5m == null || tokens.write1h == null))) {
    return { gap: 'unknown-cache-lifetime' } as const
  }
  const nanoUsd = BigInt(input) * BigInt(price.input) + BigInt(read) * BigInt(price.read) +
    BigInt(write5m) * BigInt(price.write5m) + BigInt(write1h) * BigInt(price.write1h) +
    BigInt(output) * BigInt(price.output)
  return { nanoUsd } as const
}

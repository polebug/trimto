// A scheduling hint, never permission to spend. Inputs use one shared integer unit
// for comparable complete task runs, including failures and child work.
export function forecast(input: {
  limit: bigint
  settled: bigint
  pending: bigint
  previous: readonly bigint[]
  remainingArms: 1 | 2
}) {
  const { limit, settled, pending, previous, remainingArms } = input
  if ([limit, settled, pending, ...previous].some(amount => amount < 0n)) {
    throw new RangeError('Costs cannot be negative')
  }
  const remaining = limit - settled - pending
  const peak = previous.reduce((max, cost) => cost > max ? cost : max, 0n)
  const expected = previous.length ? peak * BigInt(remainingArms) : null
  const status = remaining <= 0n ? 'pause' : expected === null ? 'unknown' :
    expected > remaining ? 'pause' : 'within-forecast'
  return { status, remaining, expected }
}

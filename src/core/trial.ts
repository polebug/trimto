import { z } from 'zod'

const text = z.string().min(1).max(4096).regex(/^[^\0\uD800-\uDFFF]*$/u).refine(s => !!s.trim())
export const taskPack = z.strictObject({
  tasks: z.array(z.strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    prompt: text,
    expected: text,
    allowLoss: z.boolean().default(false),
  })).min(1).max(12),
  maxPassLoss: z.int().nonnegative().default(0),
}).refine(({ tasks, maxPassLoss }) =>
  new Set(tasks.map(t => t.id)).size === tasks.length && maxPassLoss <= tasks.filter(t => t.allowLoss).length)

export type TaskPack = z.infer<typeof taskPack>
export type Arm = 'baseline' | 'candidate'
const count = z.int().nonnegative()
const receipt = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  arm: z.enum(['baseline', 'candidate']),
  passed: z.boolean().nullable(),
  loaded: z.boolean(),
  nanoUsd: z.string().regex(/^(0|[1-9][0-9]{0,49})$/).nullable(),
  tokens: z.strictObject({ input: count, read: count, output: count }).nullable(),
  failure: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).optional(),
})
export type Attempt = z.infer<typeof receipt>

function outcome(run?: Attempt) {
  return run?.loaded && run.failure === undefined ? run.passed : null
}

export function schedule(pack: TaskPack) {
  const arms: Arm[] = ['baseline', 'candidate']
  return pack.tasks.flatMap((task, index) =>
    (index % 2 ? [...arms].reverse() : arms).map(arm => ({ task, arm })))
}

// Receipts belong to one fixed plan. No caller-provided verdict or prose
// participates in this decision. Preserve every failure, including partial pairs.
export function evaluateTrial(plan: TaskPack, rows: Attempt[], stopped?: string) {
  const pack = taskPack.parse(plan)
  const order = schedule(pack)
  const gaps = new Set<string>()
  if (stopped !== undefined) gaps.add(stopped || 'stopped')
  const attempts = rows.map((row, index): Attempt => {
    const parsed = receipt.safeParse(row)
    if (parsed.success) return parsed.data
    gaps.add('invalid-receipt')
    const step = order[index]
    return { id: step?.task.id ?? 'unknown', arm: step?.arm ?? 'baseline', passed: null,
      loaded: false, nanoUsd: null, tokens: null, failure: 'invalid-receipt' }
  })
  if (attempts.length !== order.length) gaps.add('incomplete-pairs')
  for (const [index, run] of attempts.entries()) {
    const step = order[index]
    if (step?.task.id !== run.id || step.arm !== run.arm) gaps.add('unexpected-attempt')
    if (!run.loaded) gaps.add('unverified-instructions')
    if (run.passed === null || run.failure) gaps.add('interrupted')
    if (run.nanoUsd === null || !run.tokens) gaps.add('missing-usage')
  }

  function totals(arm: Arm) {
    const rows = attempts.filter(run => run.arm === arm)
    const passed = rows.filter(outcome).length
    const total = !rows.length || rows.some(run => run.nanoUsd === null) ? null :
      rows.reduce((sum, run) => sum + BigInt(run.nanoUsd!), 0n).toString()
    return { attempted: rows.length, passed, nanoUsd: total,
      perPass: !passed || total === null ? null : { nanoUsd: total, divisor: passed } }
  }
  const baseline = totals('baseline')
  const candidate = totals('candidate')
  if (!baseline.passed) {
    gaps.add('no-baseline-pass')
    candidate.perPass = null
  }
  const lost: string[] = []
  const gained: string[] = []
  const blocked: string[] = []
  for (const task of pack.tasks) {
    const passed = (arm: Arm) => outcome(attempts.find(a => a.id === task.id && a.arm === arm))
    const a = passed('baseline')
    const b = passed('candidate')
    if (a && b === false) {
      lost.push(task.id)
      if (!task.allowLoss) blocked.push(task.id)
    }
    if (a === false && b) gained.push(task.id)
  }

  let verdict = 'incomplete'
  let tradeoff = false
  let opposingCosts = false
  if (!gaps.size) {
    const a = BigInt(baseline.nanoUsd!)
    const b = BigInt(candidate.nanoUsd!)
    const change = b * BigInt(baseline.passed) - a * BigInt(candidate.passed)
    const loss = baseline.passed - candidate.passed
    tradeoff = loss < 0 && change > 0n
    opposingCosts = candidate.passed > 0 && (b - a) * change < 0n
    if (blocked.length || !candidate.passed || loss > pack.maxPassLoss || (loss >= 0 && change > 0n)) {
      verdict = 'regressed'
    } else verdict = change < 0n ? 'promising' : 'unchanged'
  }
  return {
    kind: 'trimto.trial.v1', preliminary: true, verdict, gaps: [...gaps],
    blocked, lost, gained, tradeoff, opposingCosts, baseline, candidate, attempts,
  }
}

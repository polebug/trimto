import assert from 'node:assert/strict'
import { test } from 'node:test'
import { taskPack, schedule, evaluateTrial } from '../dist/src/core/trial.js'

const tasks = ['ordinary', 'migration'].map(id => ({ id, prompt: 'What check?', expected: 'all' }))
const pack = taskPack.parse({ tasks })
const pair = (passes, costs, plan = pack) => schedule(plan).map(({ task, arm }, index) => ({
  id: task.id, arm, passed: passes[index] === '1', loaded: true,
  nanoUsd: costs[index] === null ? null : String(costs[index]),
  tokens: { input: 20, read: 0, output: 5 },
}))

test('plans enforce unique tasks, explicit permissions and alternating order', () => {
  assert.deepEqual(schedule(pack).map(s => s.arm), ['baseline', 'candidate', 'candidate', 'baseline'])
  for (const invalid of [[], [tasks[0], tasks[0]], [{ ...tasks[0], expected: ' ' }], [{ ...tasks[1], shell: 'run' }]]) {
    assert.equal(taskPack.safeParse({ tasks: invalid }).success, false)
  }
  assert.equal(taskPack.safeParse({ tasks, maxPassLoss: 1 }).success, false)
})

test('include failures and compare exact ratios even when total spending falls', () => {
  const plan = taskPack.parse({ tasks: [tasks[0], { ...tasks[1], allowLoss: true }], maxPassLoss: 1 })
  const result = evaluateTrial(plan, pair('1101', [5, 4, 3, 5], plan))
  assert.equal(result.verdict, 'regressed')
  assert.deepEqual(result.candidate.perPass, { nanoUsd: '7', divisor: 1 })
  assert.equal(result.opposingCosts, true)
  assert.deepEqual(result.lost, ['migration'])
  const large = pair('1111', ['9007199254740993', '9007199254740992', 1, 1])
  assert.equal(evaluateTrial(pack, large).verdict, 'promising')
  assert.equal(evaluateTrial(pack, pair('1111', [3, 2, 3, 2])).verdict, 'unchanged')
})

test('a lost critical task cannot hide behind a new pass or a cheaper total', () => {
  const result = evaluateTrial(pack, pair('0101', [5, 1, 1, 5]))
  assert.deepEqual(result.blocked, ['migration'])
  assert.deepEqual(result.gained, ['ordinary'])
  assert.equal(result.verdict, 'regressed')
  const more = evaluateTrial(pack, pair('1110', [2, 7, 7, 2]))
  assert.equal(more.verdict, 'unchanged')
  assert.equal(more.tradeoff, true)
})

test('unknowns and missing receipts take precedence over every other outcome', () => {
  const noBaseline = evaluateTrial(pack, pair('0110', [3, 2, 1, 2]))
  assert.equal(noBaseline.verdict, 'incomplete')
  assert.equal(noBaseline.candidate.passed, 2)
  assert.equal(noBaseline.candidate.perPass, null)
  const runs = pair('1001', [5, 0, 0, 5])
  assert.equal(evaluateTrial(pack, runs).verdict, 'regressed')
  assert.equal(evaluateTrial(pack, runs).candidate.perPass, null)
  assert.equal(evaluateTrial(pack, runs, 'budget').verdict, 'incomplete')
  for (const partial of [[], runs.slice(0, 2), [...runs].reverse(), pair('0000', [1, 2, 3, 4]),
    ...[{ nanoUsd: null }, { loaded: false }, { tokens: null }, { passed: null }, { failure: 'timeout' }]
      .map(patch => [{ ...runs[0], ...patch }, ...runs.slice(1)])]) {
    const result = evaluateTrial(pack, partial)
    assert.equal(result.verdict, 'incomplete')
    assert.ok(result.gaps.length)
    assert.deepEqual(result.attempts, partial)
  }
  assert.equal(evaluateTrial(pack, [...runs, ...runs]).verdict, 'incomplete')
  for (const fields of [{ nanoUsd: '-2' }, { nanoUsd: '01' }, { passed: undefined }, { passed: 'true' },
    { tokens: { input: -1, read: 1, output: 0 } }, { failure: '' }]) {
    const result = evaluateTrial(pack, [runs[0], { ...runs[1], ...fields }, ...runs.slice(2)])
    assert.equal(result.verdict, 'incomplete')
    assert.equal(result.attempts[1].failure, 'invalid-receipt')
  }
  assert.equal(evaluateTrial(pack, [{ ...runs[0], loaded: false }, ...runs.slice(1)]).baseline.passed, 1)
  assert.throws(() => evaluateTrial({ tasks: [tasks[0], tasks[0]] }, runs))
})

test('explicitly allowed losses still respect the total pass limit', () => {
  const plan = taskPack.parse({ tasks: [tasks[0], { ...tasks[1], allowLoss: true },
    { ...tasks[0], id: 'third', allowLoss: true }], maxPassLoss: 1 })
  const costs = [20, 1, 1, 20, 20, 1]
  const runs = pair('110110', costs, plan)
  const result = evaluateTrial(plan, runs)
  assert.equal(result.verdict, 'regressed')
  assert.deepEqual(result.blocked, [])
  runs[2].passed = true
  assert.equal(result.attempts[2].passed, false)
  assert.equal(evaluateTrial(plan, runs).verdict, 'promising')
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { summarizeRequests } from '../dist/src/adapters/claude/usage.js'
import { forecast } from '../dist/src/core/budget.js'

const event = {
  'event.name': 'api_request', model: 'mock-model', request_id: 'request-one',
  input_tokens: 30, cache_read_tokens: 60, cache_creation_tokens: 10,
  cache_creation_5m_tokens: 7, cache_creation_1h_tokens: 3,
  output_tokens: 8, cost_usd_micros: 230,
}
const lines = (...rows) => rows.map(row => JSON.stringify(row)).join('\n')

test('request attributes stay private and repeated events count once', () => {
  const repeat = { ...event, prompt: 'secret', 'session.id': 'secret' }
  const second = { ...event, request_id: 'request-two', query_source: 'compact' }
  const result = summarizeRequests(lines(event, repeat, second))
  assert.equal(result.requests, 2)
  assert.equal(result.repeatedRows, 1)
  assert.equal(result.clientEstimateUsdMicros, 460)
  assert.deepEqual(result.observed, {
    inputTokens: 200, ordinaryInputTokens: 60, cacheReadTokens: 120,
    cacheWriteTokens: 20, outputTokens: 16,
  })
  assert.doesNotMatch(JSON.stringify(result), /secret|request-one|mock-model/)
})

test('conflicts exclude the entire ID independent of order or subsequent repeats', () => {
  for (const mismatch of [{ output_tokens: 9 }, { model: 'other' }, { cost_usd_micros: 231 }]) {
    const conflict = { ...event, ...mismatch }
    const input = [event, conflict, conflict, { ...event, request_id: 'separate' }]
    const result = summarizeRequests(lines(...input))
    assert.deepEqual(result, summarizeRequests(lines(...input.reverse())))
    assert.equal(result.requests, 1)
    assert.equal(result.conflicts, 1)
    assert.equal(result.observed.inputTokens, 100)
    assert.equal(result.clientEstimateUsdMicros, null)
  }
})

test('invalid data cannot silently become zero or turn into a complete cost', () => {
  assert.equal(summarizeRequests('').observed, null)
  assert.equal(summarizeRequests('').clientEstimateUsdMicros, null)
  const broken = lines(...[
    { input_tokens: 1.2 }, { output_tokens: -1 }, { cache_read_tokens: undefined },
    { request_id: ' ' }, { 'event.name': 'api_error' }, { cost_usd_micros: '1.25' },
    { model: null }, { input_tokens: 2 ** 53 },
  ].map(patch => ({ ...event, ...patch })))
  const result = summarizeRequests(lines(event) + '\n' + broken + '\n{"truncated":')
  assert.equal(result.invalidRows, 9)
  assert.equal(result.observed.inputTokens, 100)
  assert.equal(result.clientEstimateUsdMicros, null)
})

test('token counts survive missing estimates or interruption without implying billing', () => {
  for (const patch of [{ cost_usd_micros: undefined }, { request_status: 'cancelled' }, { request_status: 'failed' }]) {
    const result = summarizeRequests(lines({ ...event, ...patch }))
    assert.equal(result.observed.outputTokens, 8)
    assert.equal(result.interrupted, patch.request_status ? 1 : 0)
    assert.equal(result.clientEstimateUsdMicros, null)
  }
  assert.equal(summarizeRequests(lines({ ...event, cost_usd_micros: 0 })).clientEstimateUsdMicros, 0)
  assert.throws(() => summarizeRequests(lines({ ...event, input_tokens: Number.MAX_SAFE_INTEGER })), RangeError)
})

test('usage CLI reads stdin and stdout contains a single JSON object', () => {
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  function run(input) {
    return spawnSync(process.execPath, [script, 'usage', '--json'], { encoding: 'utf8', input })
  }
  const input = lines(event, event)
  const response = run(input)
  assert.equal(response.status, 0, response.stderr)
  assert.deepEqual(JSON.parse(response.stdout), summarizeRequests(input))
  assert.notEqual(run(Buffer.from([0xff])).status, 0)
  assert.notEqual(run(Buffer.alloc(8 * 1024 * 1024 + 1)).status, 0)
})

test('budget forecast considers a complete pair, pending spend and a rising peak', () => {
  const plan = {
    limit: 2000000n, settled: 600000n, pending: 0n,
    previous: [300000n, 800000n, 700000n], remainingArms: 2,
  }
  assert.deepEqual(forecast(plan), { status: 'pause', remaining: 1400000n, expected: 1600000n })
  assert.equal(forecast({ ...plan, remainingArms: 1 }).status, 'within-forecast')
  const exact = { ...plan, settled: 400000n }
  assert.equal(forecast(exact).status, 'within-forecast')
  assert.equal(forecast({ ...exact, pending: 1n }).status, 'pause')
  assert.equal(forecast({ ...exact, previous: [...plan.previous, 900000n] }).status, 'pause')
  assert.equal(forecast({ ...plan, previous: [] }).status, 'unknown')
  assert.equal(forecast({ ...plan, pending: 1400000n, previous: [] }).status, 'pause')
  assert.throws(() => forecast({ ...plan, settled: -1n }), RangeError)
})

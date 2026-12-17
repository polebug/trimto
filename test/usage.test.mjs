import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { summarizeRequests } from '../dist/src/adapters/claude/usage.js'
import { forecast } from '../dist/src/core/budget.js'

const event = {
  'event.name': 'api_request', model: 'mock-model', speed: 'normal', request_id: 'request-one',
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

test('pinned token pricing separates client estimates, TTLs, duplicates and missing prices', () => {
  const sonnet = { ...event, model: 'claude-sonnet-4-6' }
  const priced = (...rows) => summarizeRequests(lines(...rows)).tokenEstimate
  assert.equal(priced(sonnet, sonnet).nanoUsd, '272250')
  assert.equal(priced(event).nanoUsd, null)
  assert.deepEqual(priced(event).gaps, ['unknown-model'])
  assert.equal(priced({ ...sonnet, speed: 'fast' }).nanoUsd, null)
  assert.equal(priced({ ...sonnet, request_status: 'failed' }).nanoUsd, null)
  assert.equal(priced(sonnet, { ...sonnet, cache_creation_5m_tokens: 6 }).nanoUsd, null)
  for (const write of [0, 1, undefined]) {
    const missing = { ...sonnet, cache_creation_5m_tokens: write, cache_creation_1h_tokens: 0 }
    assert.deepEqual(priced(missing).gaps, ['unknown-cache-lifetime'])
    assert.equal(summarizeRequests(lines(missing)).observed.cacheWriteTokens, 10)
  }
  const huge = { ...sonnet, output_tokens: Number.MAX_SAFE_INTEGER }
  assert.equal(priced(huge).nanoUsd, (9007199254740991n * 15000n + 152250n).toString())
})

test('local rates replace the entire table and never echo names or invalid input', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'trimto-rates-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const path = join(dir, 'prices.json')
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  const run = data => {
    writeFileSync(path, JSON.stringify(data))
    return spawnSync(process.execPath, [script, 'usage', '--json', '--rates', path], {
      input: lines(event), encoding: 'utf8',
    })
  }
  const result = run({ 'mock-model': { input: 2, read: 1, write5m: 3, write1h: 4, output: 5 } })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).tokenEstimate.nanoUsd, '193')
  assert.doesNotMatch(result.stdout, /mock-model|prices.json/)
  const invalid = run({ secret: { input: -1 } })
  assert.equal(invalid.status, 1)
  assert.doesNotMatch(invalid.stderr, /secret|prices.json/)
})

test('one million standard input tokens, zero writes and absent or unrecognized speed', () => {
  for (const [model, dollars] of [
    ['claude-opus-4-6', 5], ['claude-sonnet-4-6', 3], ['claude-haiku-4-5-20251001', 1],
  ]) {
    const row = { ...event, model, input_tokens: 1000000, output_tokens: 0, cache_read_tokens: 0,
      cache_creation_tokens: 0, cache_creation_5m_tokens: undefined, cache_creation_1h_tokens: undefined }
    const result = summarizeRequests(lines(row))
    assert.equal(result.tokenEstimate.nanoUsd, String(dollars * 1e9))
    assert.equal(result.tokenEstimate.table, 'anthropic-standard-2026-12-17')
    for (const speed of [undefined, 'other']) {
      const unpriced = summarizeRequests(lines({ ...row, speed }))
      assert.equal(unpriced.observed.inputTokens, 1000000)
      assert.equal(unpriced.tokenEstimate.nanoUsd, null)
    }
  }
})

test('CLI refuses empty rates paths and handles provider IDs and key order', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'trimto-local-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const model = 'provider/a:b@version[1m]'
  const price = { input: 2, read: 1, write5m: 3, write1h: 4, output: 5 }
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  const run = name => spawnSync(process.execPath, [script, 'usage', '--rates', name], {
    input: lines({ ...event, model }), cwd: dir, encoding: 'utf8',
  })
  assert.equal(run('').status, 1)
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ [model]: price, other: price }))
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ other: price, [model]: price }))
  const first = run('a.json')
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /0\.000000193/)
  assert.equal(first.stdout, run('b.json').stdout)
})

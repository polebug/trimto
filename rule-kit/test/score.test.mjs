import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const rule = { ruleId: 'instruction-bloat', revision: 1, scope: 'instruction' }
const row = { agent: 'claude-code', convention: 'claude-md', id: 'private-example',
  actionable: true, facts: { startupBytes: 8192 } }

function run(input, id = rule.ruleId) {
  return spawnSync(process.execPath, [cli, 'score', id], { input, encoding: 'utf8' })
}

function score(dataset) {
  const result = run(JSON.stringify(dataset), dataset.ruleId)
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /private-example|startupBytes|8192/)
  const report = JSON.parse(result.stdout)
  assert.equal(report.calibrated, false)
  return report.groups
}

test('separate agent and convention denominators include misses, false positives and unknowns', () => {
  const [first, fallback, other] = score({ ...rule, rows: [
    row,
    { ...row, id: 'false-alarm', actionable: false },
    { ...row, id: 'miss', facts: { startupBytes: 8191 } },
    { ...row, id: 'restricted', facts: {}, gaps: { startupBytes: 'restricted' } },
    { ...row, id: 'another', convention: 'agents-md', actionable: false, facts: { startupBytes: 0 } },
    { ...row, id: 'invalid', agent: 'another-agent', facts: { startupBytes: -1 } },
  ] })
  assert.deepEqual(first, {
    agent: 'claude-code', convention: 'claude-md', total: 4, actionable: 3, hits: 2, truePositives: 1,
    unknown: 1, reasons: { restricted: 1 }, precision: 0.5, coverage: 0.75, recall: 1 / 3, unknownRate: 0.25,
  })
  assert.equal(fallback.precision, null)
  assert.equal(fallback.recall, null)
  assert.equal(fallback.coverage, 1)
  assert.deepEqual(other.reasons, { invalid: 1 })
  assert.equal(other.coverage, 0)
  assert.equal(other.recall, 0)
})

test('one observation with multiple missing facts counts once per gap code', () => {
  const [group] = score({ ruleId: 'retry-loop', revision: 1, scope: 'retry',
    rows: [{ ...row, convention: 'sequence', facts: {}, gaps: { madeProgress: 'restricted' } }] })
  assert.equal(group.unknown, 1)
  assert.deepEqual(group.reasons, { missing: 1, restricted: 1 })
})

test('reject invalid datasets without emitting labels, samples or partial scores', () => {
  const dataset = { ...rule, rows: [row] }
  const invalid = [{ ...dataset, revision: 2 }, { ...dataset, ruleId: 'retry-loop' },
    { ...dataset, scope: 'retry' }, { ...rule, rows: [] }, { ...rule, rows: [row, row] },
    ...[{ actionable: null }, { convention: '../else' }, { facts: { wrongKey: 1 } }, { gaps: [] }, { gaps: { startupBytes: 'typo' } }]
      .map(change => ({ ...rule, rows: [{ ...row, ...change }] }))]
  for (const input of [...invalid.map(data => JSON.stringify(data)), 'private-example', Buffer.from([255]), Buffer.alloc(8 * 1024 * 1024 + 1, 32)]) {
    const result = run(input)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /private-example|8192/)
  }
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { sample, candidate } from '../dist/rule-kit/src/example.js'

test('portable demo shows audit, example prose and a real offline comparison in order', () => {
  const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  assert.equal(run('--version').trim(), metadata.version)
  const report = JSON.parse(run('demo', '--json'))
  assert.equal(report.synthetic, true)
  assert.equal(report.exampleNotes.prewritten, true)
  assert.ok(!('agentDrafts' in report))
  const fixture = new URL('../rule-kit/test/fixtures/agent-audit/candidate.txt', import.meta.url)
  assert.equal(candidate, readFileSync(fixture, 'utf8'))
  assert.equal(report.comparison.before.graphStartupBytes, 9506)
  assert.equal(report.comparison.after.graphStartupBytes, 361)
  assert.equal(report.comparison.startupDelta, -9145)
  const distinct = str => [...new Set(str.split('\n'))]
  assert.deepEqual(distinct(sample), distinct(candidate))
  const output = run('demo')
  assert.match(output, /Synthetic/)
  assert.ok(output.includes(report.exampleNotes.audit))
  assert.ok(output.indexOf(report.exampleNotes.audit) < output.indexOf('static comparison'))
  assert.ok(output.indexOf(report.exampleNotes.verification) > output.indexOf('static comparison'))
  assert.doesNotMatch(output, /verified savings/)
})

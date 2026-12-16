import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { defineRule, evaluate } from '../src/rule.ts'
import rule from '../rules/instruction-bloat/rule.ts'

const cwd = new URL('../', import.meta.url)
const fixture = name => readFileSync(new URL('test/fixtures/agent-audit/' + name, cwd), 'utf8')
const run = (args, input) => execFileSync(process.execPath, ['evidence-demo.mjs', ...args], {
  cwd, input, encoding: 'utf8',
})

test('the agent can reproduce the evidence for each version and check preservation independently', () => {
  const original = run(['--sample'])
  const candidate = fixture('candidate.txt')
  assert.deepEqual(candidate.trimEnd().split('\n'), [...new Set(original.trimEnd().split('\n'))])
  const before = JSON.parse(run(['--stdin'], original))
  const after = JSON.parse(run(['--stdin'], candidate))
  assert.deepEqual(before, JSON.parse(fixture('before.json')))
  assert.deepEqual(after, JSON.parse(fixture('after.json')))
  assert.notEqual(before.snapshot, after.snapshot)
  assert.equal(before.observations[0].state, 'suspected')
  assert.equal(before.observations[0].followUp.preserve, rule.followUp.preserve)
  assert.equal(after.observations[0].state, 'clear')
  assert.equal(after.observations[0].followUp, undefined)
  for (const packet of [before, after]) {
    assert.equal(packet.kind, 'trimto.evidence.v1')
    assert.ok(packet.unavailable.includes('taskOutcomes'))
    assert.ok(packet.unavailable.includes('cost'))
    assert.ok(!('report' in packet) && !('verdict' in packet))
  }
})

test('incomplete evidence carries no suggested edit or hidden source text', () => {
  const raw = run(['--stdin'], '@private-details.md')
  const observation = JSON.parse(raw).observations[0]
  assert.equal(observation.state, 'unknown')
  assert.equal(observation.followUp, undefined)
  assert.doesNotMatch(raw, /private-details/)
})

test('guidance is optional and accepts only the two advisory fields', () => {
  assert.throws(() => defineRule({ ...rule, followUp: { preserve: 'x' } }), /both/)
  const reviewed = defineRule({ ...rule, followUp: { ...rule.followUp, command: 'untrusted' } })
  const result = evaluate(reviewed, {
    agent: 'test', subject: 'one', scope: 'instruction', facts: { startupBytes: 10000 },
  })
  assert.deepEqual(result.followUp, rule.followUp)
})

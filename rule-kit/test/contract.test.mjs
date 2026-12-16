import test from 'node:test'
import assert from 'node:assert/strict'
import { defineRule, evaluate, threshold } from '../src/rule.ts'
import size from '../rules/instruction-bloat/rule.ts'
import retries from '../rules/retry-loop/rule.ts'

const row = { scope: 'instruction', agent: 'test-agent', subject: 'file-1', facts: { startupBytes: 8192 } }

test('results keep core-owned evidence and credit, including the exact cutoff', () => {
  const result = evaluate(size, row)
  assert.equal(result.state, 'suspected')
  assert.equal(result.evidence.startupBytes, 8192)
  assert.equal(result.subject, row.subject)
  assert.deepEqual(result.authors, size.authors)
  assert.equal(result.revision, size.revision)
  assert.ok(result.advice)
})

test('a rule only sees its declared fields and cannot edit its view or add result keys', () => {
  const rule = defineRule({
    ...size, cost: 50, verdict: 'verified',
    matches(facts) {
      assert.deepEqual(Object.keys(facts), ['startupBytes'])
      assert.throws(() => { facts.startupBytes = 0 }, TypeError)
      return true
    },
  })
  const result = evaluate(rule, { ...row, facts: { ...row.facts, fileBytes: 9000, raw: 'PRIVATE' } })
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|fileBytes|verified|cost/)
})

test('absent, malformed or conflicting evidence never runs the predicate', () => {
  const rule = defineRule({ ...size, matches: () => assert.fail('predicate should not run') })
  for (const value of [undefined, null, -1, NaN, Infinity, 0.5, 2 ** 53, '123', false]) {
    const result = evaluate(rule, { ...row, facts: { startupBytes: value } })
    assert.equal(result.state, 'unknown')
    assert.equal(result.gaps[0].code, value == null ? 'missing' : 'invalid')
  }
  const conflict = evaluate(rule, { ...row, gaps: { startupBytes: 'restricted' } })
  assert.equal(conflict.gaps[0].code, 'invalid')
  assert.equal(evaluate(rule, { ...row, facts: {}, gaps: { startupBytes: 'restricted' } }).gaps[0].code, 'restricted')
})

test('zero is observed, an inherited field is missing, unrelated scopes are skipped', () => {
  assert.equal(evaluate(size, { ...row, facts: { startupBytes: 0 } }).state, 'clear')
  assert.equal(evaluate(size, { ...row, facts: Object.create(row.facts) }).state, 'unknown')
  assert.equal(evaluate(retries, row), null)
})

test('all missing fields are explained and invalid flags cannot silently become false', () => {
  const result = evaluate(retries, { ...row, scope: 'retry', facts: { expectedPolling: 0 } })
  assert.deepEqual(result.gaps, [
    { field: 'consecutiveFailures', code: 'missing' },
    { field: 'madeProgress', code: 'missing' },
    { field: 'expectedPolling', code: 'invalid' },
  ])
})

test('a proposed rule cannot return an arbitrary finding, promises or a savings verdict', () => {
  for (const bad of [{ state: 'found', savings: 20 }, Promise.resolve(true), 'found', undefined]) {
    assert.throws(() => evaluate(defineRule({ ...size, matches: () => bad }), row), /boolean/)
  }
  assert.throws(() => defineRule({ ...size, onMatch: 'verified' }), /match state/)
})

test('new rule on a third scope uses existing logic and never needs agent internals', () => {
  const tool = threshold({ ...size, id: 'large-output', scope: 'tool', metric: 'outputBytes', atLeast: 100 })
  const input = { ...row, scope: 'tool', facts: { outputBytes: 100 } }
  assert.equal(evaluate(tool, input).state, 'suspected')
  assert.equal(evaluate(tool, { ...input, agent: 'new-agent' }).state, 'suspected')
})

test('a directly specified size policy may report a fact without assigning cost', () => {
  const policy = defineRule({
    id: 'file-limit', revision: 1, authors: ['Example'], scope: 'instruction',
    title: 'Local file limit', requires: ['fileBytes'], onMatch: 'found',
    matches: ({ fileBytes }) => fileBytes > 4096,
    reason: 'File exceeds the declared 4096 byte project limit.',
    advice: 'Review the content with the policy owner.',
  })
  assert.equal(evaluate(policy, { ...row, facts: { fileBytes: 4096 } }).state, 'clear')
  assert.equal(evaluate(policy, { ...row, facts: { fileBytes: 4097 } }).state, 'found')
  assert.equal(evaluate(policy, row).state, 'unknown')
})

test('metadata, fields, references and cutoff validation reject ambiguous definitions', () => {
  for (const bad of [{ id: '../x' }, { authors: [] }, { revision: 0 }, { scope: 'other' },
    { requires: [] }, { requires: ['__proto__'] }, { requires: ['outputBytes'] },
    { requires: ['startupBytes', 'startupBytes'] }, { reason: '\u001b[0m' }]) {
    assert.throws(() => defineRule({ ...size, ...bad }))
  }
  assert.throws(() => evaluate(size, { ...row, subject: '\n' }))
  assert.throws(() => threshold({ ...size, metric: 'startupBytes', atLeast: -1 }))
  assert.throws(() => threshold({ ...retries, metric: 'madeProgress', atLeast: 1 }))
})

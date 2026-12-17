import { showSummary } from '../dist/src/app/summary.js'
import { exampleReceipt } from './receipt.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSession } from '../dist/src/app/session.js'
import { taskPack } from '../dist/src/core/trial.js'
import { prepare, runPairs } from '../dist/src/runner/trial.js'

const tasks = [
  { id: 'label', prompt: 'Label?', expected: 'RED' },
  { id: 'second', prompt: 'Next?', expected: 'BLUE' },
]
const config = {
  suite: taskPack.parse({ tasks }), referenceNanoUsd: { input: 10, output: 20, read: 1 }, stopAtNanoUsd: 1000,
}
const instructions = { baseline: 'before', candidate: 'after' }

test('the local runner alternates arms and measures failures with supplied reference rates', async () => {
  const calls = []
  const result = await runPairs(config, instructions, async (text, prompt) => {
    calls.push([text, prompt])
    const answer = prompt === 'Label?' ? 'RED' : text === 'after' ? 'missing' : 'BLUE'
    return { answer, tokens: { input: text === 'before' ? 12 : 2, read: 5, output: 1 } }
  })
  assert.deepEqual(calls, [['before','Label?'], ['after','Label?'], ['after','Next?'], ['before','Next?']])
  assert.equal(result.baseline.nanoUsd, '290')
  assert.equal(result.candidate.nanoUsd, '90')
  assert.equal(result.verdict, 'regressed')
  assert.deepEqual(result.blocked, ['second'])
  assert.doesNotMatch(JSON.stringify(result), /RED|BLUE|missing|Label/)
})

test('forecast uses the largest observed attempt, and a client failure halts scheduling', async () => {
  const response = async () => ({ answer: 'RED', tokens: { input: 10, read: 0, output: 0 } })
  for (const [limit, count] of [[99,1], [199,1], [399,2], [400,4]]) {
    const result = await runPairs({ ...config, stopAtNanoUsd: limit }, instructions, response)
    assert.equal(result.attempts.length, count)
    if (count < 4) assert.equal(result.verdict, 'incomplete')
  }
  const failed = await runPairs(config, instructions, async () => { throw new Error('private') })
  assert.equal(failed.attempts.length, 1)
  assert.equal(failed.verdict, 'incomplete')
  assert.doesNotMatch(JSON.stringify(failed), /private/)
})

test('trial requires a resolved, changed, current root file and an interactive terminal', t => {
  const area = mkdtempSync(join(tmpdir(), 'trimto-trial-'))
  const root = join(area, 'project')
  const store = join(area, 'state')
  const pack = join(area, 'tasks.json')
  mkdirSync(root)
  const path = 'CLAUDE.md'
  writeFileSync(join(root, path), 'before')
  writeFileSync(pack, JSON.stringify(config))
  const session = openSession(root, store)
  t.after(() => { session.close(); rmSync(area, { recursive: true, force: true }) })
  const { snapshotId } = session.call('audit_summary', {})
  const { reportId } = session.call('submit_report', { snapshotId, text: 'check tasks' })
  const propose = text => session.call('propose_change', { snapshotId, reportId, text, path }).candidateId
  for (const text of ['before', '', '@other.md']) {
    assert.throws(() => prepare(session, propose(text), pack))
  }
  const candidate = propose('after')
  assert.deepEqual(prepare(session, candidate, pack).instructions, instructions)
  const cli = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  const denied = spawnSync(process.execPath, [cli, 'trial', root, '--store', store,
    '--candidate', candidate, '--tasks', pack], { encoding: 'utf8', input: 'yes\n' })
  assert.equal(denied.status, 1)
  assert.match(denied.stderr, /terminal/)
  writeFileSync(join(root, path), 'changed')
  assert.throws(() => prepare(session, candidate, pack))
})

test('the final local attempt can exceed the illustrative forecast without hiding the completed pair', async () => {
  const result = await runPairs({ ...config, suite: taskPack.parse({ tasks: [tasks[0]] }), stopAtNanoUsd: 200 },
    instructions, async text => ({ answer: 'RED', tokens: { input: text === 'after' ? 15 : 10, output: 0, read: 0 } }))
  assert.equal(result.referenceExceeded, true)
  assert.equal(result.verdict, 'regressed')
})

test('local request and response checks reject duplicate instructions and unmetered SSE', async () => {
  const { matchesRequest, finalCounters, model } = await import('../dist/src/runner/local.js')
  const text = 'Run tests.\r\n'
  const request = {
    model, system: [{ text: 'Setup\n\n' + text }],
    messages: [{ role: 'user', content: [{ text: 'Question' }] }],
  }
  const matches = extra => matchesRequest(JSON.stringify({ ...request, ...extra }), text, 'Question')
  assert.ok(matches({}))
  assert.equal(matches({ model: 'other' }), false)
  assert.equal(matches({ tools: ['x'] }), false)
  assert.equal(matches({ system: [...request.system, ...request.system] }), false)
  const usage = { input_tokens: 20, cache_read_input_tokens: 5, output_tokens: 4 }
  const delta = 'data: ' + JSON.stringify({ type: 'message_delta', usage }) + '\n'
  const stop = 'data: {"type":"message_stop"}\n'
  assert.deepEqual(finalCounters(delta + stop), usage)
  for (const events of [delta, stop, delta + delta + stop]) assert.throws(() => finalCounters(events))
})

test('interrupted attempts stay visible and never schedule the other arm', async () => {
  const result = await runPairs(config, instructions, async () => { throw new DOMException('stop', 'AbortError') })
  assert.equal(result.attempts.length, 1)
  assert.equal(result.attempts[0].failure, 'interrupted')
  assert.equal(result.verdict, 'incomplete')
})

test('a result must be produced by the runner for this candidate and cannot be edited by a report', async t => {
  const area = mkdtempSync(join(tmpdir(), 'trimto-link-'))
  const root = join(area, 'project')
  mkdirSync(root)
  writeFileSync(join(root, 'CLAUDE.md'), 'old')
  const session = openSession(root, join(area, 'store'))
  t.after(() => { session.close(); rmSync(area, { recursive: true, force: true }) })
  const { snapshotId } = session.call('audit_summary', {})
  const { reportId } = session.call('submit_report', { snapshotId, text: 'audit' })
  const propose = text => session.call('propose_change', { snapshotId, reportId, text, path: 'CLAUDE.md' }).candidateId
  const candidateId = propose('new')
  const saved = []
  const record = result => session.record(exampleReceipt(candidateId, result))
  const result = await runPairs(config, instructions,
    async () => ({ answer: 'RED', tokens: { input: 1, read: 0, output: 2 } }),
    partial => saved.push(record(partial)))
  const resultId = record(result)
  const ref = { candidateId, resultId }
  assert.throws(() => session.call('record', { candidateId, result }))
  assert.throws(() => session.call('submit_verification', { ...ref, text: 'draft', localTrial: result }))
  for (const other of [{ ...ref, candidateId: propose('different') }, { ...ref, resultId: reportId }]) {
    assert.throws(() => session.call('get_result', other))
    assert.throws(() => session.call('submit_verification', { ...other, text: 'bad' }))
  }
  assert.throws(() => session.call('submit_verification', { ...ref, text: 'bad', verdict: 'promising' }))
  const { verificationId } = session.call('submit_verification', { ...ref, text: 'Review partial failures' })
  const report = session.exportReport(verificationId)
  assert.deepEqual(report.localTrial.result, result)
  const guarded = session.record({ ...exampleReceipt(candidateId, result), requiredLineCount: 2 })
  const note = session.call('submit_verification', { candidateId, resultId: guarded, text: 'reviewed' })
  assert.match(showSummary(session.exportReport(note.verificationId)), /Required lines present in both versions  2/)
  assert.equal(report.localTrial.result.attempts.length, 4)
  assert.equal(saved.length, 4)
  const checkpoint = session.call('submit_verification', { candidateId, resultId: saved[0], text: 'None yet' })
  const summary = showSummary(session.exportReport(checkpoint.verificationId))
  assert.match(summary, /Incomplete evidence  in-progress/)
  assert.match(summary, /candidate  no recorded attempts/)
  assert.doesNotMatch(summary, /0\/0|None yet/)
  const interrupted = await runPairs(config, instructions, async () => { throw new Error('unavailable') })
  const failed = session.call('submit_verification', { candidateId, resultId: record(interrupted), text: 'unverified' })
  const details = showSummary(session.exportReport(failed.verificationId))
  assert.match(details, /incomplete usage  cost unknown/)
  assert.match(details, /label  baseline  unverified-local-run/)
  const partial = session.call('get_result', { candidateId, resultId: saved[2] }).localTrial.result
  assert.equal(partial.verdict, 'incomplete')
  assert.equal(partial.attempts.length, 2)
  assert.doesNotMatch(JSON.stringify(partial), /Label\?|RED|BLUE/)
})

test('operator-required lines must survive in both versions before any local model check', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trimto-lines-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'tasks.json')
  const required = 'Respond with a single word.'
  const original = 'Run lint.\r\n' + required + '\r\n' + required
  const preview = (candidate, requiredLines) => {
    writeFileSync(path, JSON.stringify({ ...config, requiredLines }))
    return prepare({ trialInputs: () => ({ baseline: original, candidate }) }, 'example', path)
  }
  const lines = ['Run lint.', required]
  assert.deepEqual(preview(required + '\rRun lint.', lines).tasks.requiredLines, lines)
  const plan = preview(required + '\nRun lint.\n', lines)
  assert.deepEqual(plan.tasks.requiredLines, lines)
  for (const replacement of ['', 'Do not ' + required, required + ' ', required.toLowerCase()]) {
    assert.throws(() => preview('Run lint.\n' + replacement, lines), { message: 'Missing required line 2 in candidate.' })
  }
  assert.throws(() => preview('new', ['new']), { message: 'Missing required line 1 in baseline.' })
  const tooMany = Array.from({ length: 33 }, (_, i) => String(i))
  for (const invalid of [[], tooMany, [' '], ['a\tb'], ['a\rb'], ['a\u2028b'], [required, required], ['two\nlines'], ['\u0000'], ['\u200b'], ['\ud800'], ['a'.repeat(4097)]]) {
    assert.throws(() => preview('new', invalid), /task pack format/)
  }
})

test('a leading UTF-8 BOM is decoded consistently for protected lines in a real session', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trimto-bom-'))
  const root = join(dir, 'project')
  const tasks = join(dir, 'tasks.json')
  mkdirSync(root)
  writeFileSync(join(root, 'CLAUDE.md'), '\uFEFFRequired.\r\nExtra.')
  writeFileSync(tasks, JSON.stringify({ ...config, requiredLines: ['Required.'] }))
  const session = openSession(root, join(dir, 'archive'))
  t.after(() => { session.close(); rmSync(dir, { recursive: true, force: true }) })
  const { snapshotId } = session.call('audit_summary', {})
  const { reportId } = session.call('submit_report', { snapshotId, text: 'Remove extra text' })
  const { candidateId } = session.call('propose_change',
    { snapshotId, reportId, path: 'CLAUDE.md', text: '\uFEFFRequired.' })
  assert.deepEqual(prepare(session, candidateId, tasks).instructions,
    { baseline: 'Required.\r\nExtra.', candidate: 'Required.' })
})

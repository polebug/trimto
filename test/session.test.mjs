import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, readdirSync } from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exampleTrial } from './receipt.mjs'
import { openSession } from '../dist/src/app/session.js'

function setup(t) {
  const area = mkdtempSync(join(tmpdir(), 'trimto-session-'))
  t.after(() => rmSync(area, { recursive: true, force: true }))
  const [root, other, store] = ['one', 'two', 'archive'].map(name => join(area, name))
  for (const dir of [root, other]) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'CLAUDE.md'), 'confidential baseline')
  }
  return { root, other, store }
}

test('CLI retains a complete report across invocations, keeping agent text separate', t => {
  const { root, store } = setup(t)
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  function cli(name, args, ...options) {
    const output = spawnSync(process.execPath, [script, 'session', root, '--store', store, '--threshold', '8', ...options],
      { encoding: 'utf8', input: JSON.stringify({ name, arguments: args }) })
    assert.equal(output.status, 0, output.stderr)
    assert.doesNotMatch(output.stdout, /confidential baseline|secret candidate/)
    return JSON.parse(output.stdout)
  }
  const { snapshotId } = cli('audit_summary', {})
  const path = 'CLAUDE.md'
  const file = cli('get_evidence', { snapshotId, path }).file
  assert.equal(file.state, 'suspected')
  assert.equal('hash' in file, false)
  const { reportId } = cli('submit_report', { snapshotId, text: 'Keep\r\nchecks' })
  const proposal = { snapshotId, reportId, path, text: 'secret candidate' }
  const { candidateId, comparison } = cli('propose_change', proposal)
  assert.equal(cli('propose_change', proposal).candidateId, candidateId)
  assert.deepEqual(cli('get_result', { candidateId }).comparison, comparison)
  const { verificationId } = cli('submit_verification', { candidateId, text: 'Still suspected' })
  const report = cli('', {}, '--export', verificationId)
  assert.deepEqual(report.agentDrafts, { audit: 'Keep\nchecks', verification: 'Still suspected' })
  assert.equal(report.facts.startupDelta, -5)
  assert.equal(readFileSync(join(root, path), 'utf8'), 'confidential baseline')
  writeFileSync(join(root, path), 'changed')
  const session = openSession(root, store, 8)
  t.after(session.close)
  assert.throws(() => session.exportReport(verificationId), /Stale/)
})

test('project, report, threshold and snapshot must match even when files are identical', t => {
  const { root, other, store } = setup(t)
  function connect(dir, threshold = 5) {
    const session = openSession(dir, store, threshold)
    t.after(session.close)
    return session.call
  }
  const call = connect(root)
  const { snapshotId } = call('audit_summary', {})
  const payload = { snapshotId, text: 'Hello' }
  const { reportId } = call('submit_report', payload)
  const change = { snapshotId, reportId, path: 'CLAUDE.md', text: 'new' }
  assert.throws(() => call('propose_change', { ...change, reportId: snapshotId }))
  assert.throws(() => call('get_evidence', { snapshotId, path: '../secret' }))
  for (const extra of [{ verdict: 'fixed' }, { agent: 'other' }, { project: other }, { text: '\x1b[2J' }]) {
    assert.throws(() => call('submit_report', { ...payload, ...extra }))
  }
  assert.throws(() => connect(other)('propose_change', change))
  assert.throws(() => connect(root, 6)('propose_change', change))
  writeFileSync(join(root, 'CLAUDE.md'), 'stale')
  assert.throws(() => call('propose_change', change), /Stale/)
  const next = call('audit_summary', {})
  assert.throws(() => call('propose_change', { ...change, snapshotId: next.snapshotId }))
})

test('archives stay separate and reject symlinks', t => {
  const { root, other, store } = setup(t)
  assert.throws(() => openSession(root, join(root, 'cache')))
  symlinkSync(other, store)
  assert.throws(() => openSession(root, store))
})

test('concurrent first writers share one snapshot and damaged rows fail closed', async t => {
  const { root, store } = setup(t)
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  const writers = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, 'session', root, '--store', store])
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(output) : reject(new Error('session failed')))
    child.stdin.end('{"name":"audit_summary","arguments":{}}')
  }))
  const results = await Promise.all(writers)
  assert.equal(new Set(results).size, 1)
  const { snapshotId } = JSON.parse(results[0])
  const db = new DatabaseSync(join(store, readdirSync(store)[0]))
  db.exec("UPDATE objects SET body = '{}'")
  db.close()
  const session = openSession(root, store)
  assert.throws(() => session.call('get_evidence', { snapshotId, path: 'CLAUDE.md' }))
  assert.throws(() => session.call('audit_summary', {}))
  session.close()
  chmodSync(store, 0o755)
  assert.throws(() => openSession(root, store))
})

test('an alternate path to the project cannot host the archive', t => {
  const { root, store } = setup(t)
  const alias = join(root, '..', 'link')
  symlinkSync(root, alias)
  assert.throws(() => openSession(root, join(alias, 'inside')), /Overlapping/)
  const upper = join(root, '..', 'ONE')
  const session = openSession(root, store)
  t.after(session.close)
  const { snapshotId } = session.call('audit_summary', {})
  for (const text of ['bad\rnote', 'bad\u202enote', 'bad\u2060note']) {
    assert.throws(() => session.call('submit_report', { snapshotId, text }))
  }
  if (!existsSync(upper)) return
  assert.throws(() => openSession(root, join(upper, 'inside')), /Overlapping/)
  assert.equal(existsSync(join(root, 'inside')), false)
  const same = openSession(upper, store)
  t.after(same.close)
  assert.equal(same.call('audit_summary', {}).snapshotId, snapshotId)
})

test('the operator sees program evidence without contradictory drafts or private inputs', async t => {
  const { root, store } = setup(t)
  const session = openSession(root, store)
  t.after(session.close)
  const { snapshotId } = session.call('audit_summary', {})
  const { reportId } = session.call('submit_report', { snapshotId, text: 'unverified claim' })
  const { candidateId } = session.call('propose_change', { snapshotId, reportId, path: 'CLAUDE.md', text: 'new' })
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  const args = [script, 'session', root, '--store', store, '--summary']
  const missing = spawnSync(process.execPath, args, { input: '', encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /--export/)
  function summary(resultId) {
    const { verificationId } = session.call('submit_verification',
      { candidateId, resultId, text: 'Unconditional savings of $500.' })
    const output = spawnSync(process.execPath, [...args, '--export', verificationId], { encoding: 'utf8' })
    assert.equal(output.status, 0, output.stderr)
    assert.match(output.stdout, new RegExp(verificationId))
    assert.doesNotMatch(output.stdout, /savings of|unverified claim|confidential baseline|Unconditional/)
    return output.stdout
  }
  assert.match(summary(), /Static only/)
  const resultId = session.record(await exampleTrial(candidateId))
  const text = summary(resultId)
  assert.ok(text.includes(resultId))
  assert.match(text, /Preliminary verdict  unchanged/)
  assert.match(text, /candidate  2\/2 passed  input incl. reads 2  output 2  total 60  per pass 60\/2/)
  assert.match(text, /actual billing unknown/)
  assert.match(text, /second  candidate  pass/)
})

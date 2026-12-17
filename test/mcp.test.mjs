import { exampleTrial } from './receipt.mjs'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { openSession } from '../dist/src/app/session.js'

test('MCP is confined to session tools and agrees with the CLI on the same evidence', async t => {
  const area = mkdtempSync(join(tmpdir(), 'trimto-mcp-'))
  const root = join(area, 'project')
  const store = join(area, 'store')
  mkdirSync(root)
  writeFileSync(join(root, 'CLAUDE.md'), 'private source')
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  const transport = new StdioClientTransport({
    command: process.execPath, args: [script, 'mcp', root, '--store', store, '--threshold', '8'],
    stderr: 'ignore',
  })
  const client = new Client({ name: 'local-test', version: '1' })
  const session = openSession(root, store, 8)
  t.after(async () => {
    await client.close()
    session.close()
    rmSync(area, { recursive: true, force: true })
  })
  await client.connect(transport)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'audit_summary', 'get_evidence', 'get_result', 'propose_change',
    ...(process.platform === 'darwin' ? ['propose_trial'] : []), 'submit_report', 'submit_verification',
  ])
  async function call(name, args) {
    const response = await client.callTool({ name, arguments: args })
    assert.ok(!response.isError)
    const text = response.content[0].text
    assert.ok(!text.includes(area))
    assert.doesNotMatch(text, /private source|private draft/)
    const value = JSON.parse(text)
    assert.deepEqual(value, JSON.parse(JSON.stringify(session.call(name, args))))
    return value
  }
  const { snapshotId } = await call('audit_summary', {})
  const path = 'CLAUDE.md'
  assert.equal((await call('get_evidence', { snapshotId, path })).file.state, 'suspected')
  const { reportId } = await call('submit_report', { snapshotId, text: '⚠️ private draft' })
  const { candidateId } = await call('propose_change', { snapshotId, reportId, path, text: 'short' })
  if (process.platform === 'darwin') {
    const proposal = await call('propose_trial', { candidateId })
    assert.ok(proposal.requires.includes('trusted-terminal'))
  }
  const resultId = session.record(await exampleTrial(candidateId))
  const facts = await call('get_result', { candidateId, resultId })
  assert.equal(facts.localTrial.result.attempts.length, 4)
  assert.equal(facts.comparison.startupDelta, -9)
  await call('submit_verification', { candidateId, resultId, text: 'Check all tasks.' })
  for (const [name, args] of [
    ...(process.platform !== 'darwin' ? [['propose_trial', { candidateId }]] : []),
    ['audit_summary', { project: '/elsewhere' }], ['audit_summary', { agent: 'codex' }],
    ['get_evidence', { snapshotId, path: '../private' }], ['approve', {}],
    ['submit_report', { snapshotId, text: 'private draft', verdict: 'saved' }],
  ]) {
    const error = await client.callTool({ name, arguments: args })
    assert.equal(error.isError, true)
    assert.doesNotMatch(JSON.stringify(error.content), /elsewhere|private|saved/)
  }
})

test('damaged and oversize MCP input fails privately and EOF shuts down cleanly', t => {
  const area = mkdtempSync(join(tmpdir(), 'trimto-wire-'))
  t.after(() => rmSync(area, { recursive: true, force: true }))
  const root = join(area, 'project')
  const store = join(area, 'store')
  mkdirSync(root)
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  for (const [input, status] of [
    ['', 0], [Buffer.from([0xff, 10]), 1], [Buffer.alloc(8 * 1024 * 1024 + 1, 65), 1],
  ]) {
    const child = spawnSync(process.execPath, [script, 'mcp', root, '--store', store], {
      input, timeout: 15000, encoding: 'utf8',
    })
    assert.equal(child.status, status, child.stderr)
    assert.equal(child.signal, null)
    assert.equal(child.stdout, '')
    assert.ok(!child.stderr.includes(area))
  }
})

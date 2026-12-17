// This is an offline example. The supplied CLI can also be an installed binary.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const base = fileURLToPath(new URL('../', import.meta.url))
const sandbox = mkdtempSync(join(tmpdir(), 'trimto-demo-'))
const kit = join(base, 'rule-kit')
const executable = process.argv[2] ?? process.execPath
const run = (...args) => execFileSync(executable, [
  ...(process.argv[2] ? [] : [join(base, 'dist/src/cli.js')]), ...args, '--threshold', '8192',
], { cwd: sandbox, encoding: 'utf8' })

try {
  const before = execFileSync(process.execPath, ['evidence-demo.mjs', '--sample'], { cwd: kit })
  const after = readFileSync(join(kit, 'test/fixtures/agent-audit/candidate.txt'))
  for (const [name, text] of [['baseline', before], ['candidate', after]]) {
    mkdirSync(join(sandbox, name))
    writeFileSync(join(sandbox, name, 'CLAUDE.md'), text)
  }
  console.log('Synthetic files · example threshold 8192 B\n')
  console.log(run('audit', 'baseline'))
  console.log(run('recheck', 'baseline', 'candidate'))
  const result = JSON.parse(run('recheck', 'baseline', 'candidate', '--json'))
  assert.equal(result.before.graphStartupBytes, 9506)
  assert.equal(result.after.graphStartupBytes, 361)
  assert.equal(result.startupDelta, -9145)
  assert.equal(result.changes[0].before, 'suspected')
  assert.equal(result.changes[0].after, 'clear')
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

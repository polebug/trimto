import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { audit, recheck } from '../dist/src/app/audit.js'

function project(t, files = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'trimto-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const [name, value] of Object.entries(files)) {
    const path = join(directory, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, value)
  }
  return directory
}

function run(cwd, ...args) {
  const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
}

test('no instructions means unknown, while an empty file is zero bytes', t => {
  const empty = audit(project(t))
  assert.equal(empty.graphStartupBytes, null)
  assert.deepEqual(empty.gaps, ['no-root-instructions'])
  const file = audit(project(t, { 'CLAUDE.md': '' }))
  assert.equal(file.graphStartupBytes, 0)
  assert.equal(file.files[0].state, 'unrated')
})

test('CLI measures UTF-8 bytes and emits evidence without the text or absolute paths', t => {
  const root = project(t, { 'CLAUDE.md': '私密', 'CLAUDE.local.md': 'a', 'AGENTS.md': 'ignored' })
  const before = readdirSync(root)
  const first = run(root, 'audit', '--json', '--threshold', '6')
  const again = run(root, 'audit', '.', '--json', '--threshold', '6')
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.stdout, again.stdout)
  assert.ok(!first.stdout.includes(root))
  assert.doesNotMatch(first.stdout, /私密|ignored|AGENTS.md/)
  const audit = JSON.parse(first.stdout)
  assert.equal(audit.graphStartupBytes, 7)
  assert.deepEqual(audit.files.map(f => f.state), ['suspected', 'clear'])
  assert.equal(audit.files[0].assessment.ruleId, 'instruction-bloat')
  assert.ok(audit.files[0].assessment.followUp.preserve)
  assert.equal(audit.files[1].assessment.followUp, undefined)
  assert.deepEqual(readdirSync(root), before)
  assert.equal('verdict' in audit, false)
})

test('only the selected root is inspected, and the project cannot supply executable rules', t => {
  const root = project(t, {
    'CLAUDE.md': 'outside', 'sub/.claude/AGENTS.md': 'inner',
    'sub/nested/CLAUDE.md': 'lazy', 'sub/rules/check.js': 'throw Error()',
    'sub/.claude/settings.json': 'ignored',
  })
  const result = audit(join(root, 'sub'), 6)
  assert.equal(result.graphStartupBytes, 5)
  assert.deepEqual(result.files.map(f => f.path), ['.claude/AGENTS.md'])
  assert.equal(result.files[0].source, 'fallback')
})

test('deleting an entry can activate a larger fallback', t => {
  const a = project(t, { 'CLAUDE.md': 'abc', 'AGENTS.md': '123456' })
  const b = project(t, { 'AGENTS.md': '123456' })
  const output = run(a, 'recheck', a, b, '--threshold', '3', '--json')
  assert.equal(output.status, 0, output.stderr)
  const diff = JSON.parse(output.stdout)
  assert.equal(diff.startupDelta, 3)
  assert.deepEqual(diff.changes.map(c => [c.path, c.change, c.after]), [
    ['CLAUDE.md', 'removed', null], ['AGENTS.md', 'added', 'suspected'],
  ])
  assert.equal('savings' in diff, false)
})

test('a change in evidence matters even if both sides still match', t => {
  const a = project(t, { 'CLAUDE.md': 'a'.repeat(9506) })
  const b = project(t, { 'CLAUDE.md': 'b'.repeat(9000) })
  assert.deepEqual(recheck(a, b, 8192).changes, [{
    path: 'CLAUDE.md', before: 'suspected', after: 'suspected', deltaBytes: -506, change: 'modified',
  }])
  assert.deepEqual(recheck(a, a).changes, [])
})

test('splitting a file can clear a single-file check without reducing the total', t => {
  const a = project(t, { 'CLAUDE.md': '123456' })
  const b = project(t, { 'CLAUDE.md': '123', 'CLAUDE.local.md': '456' })
  const diff = recheck(a, b, 5)
  assert.equal(diff.startupDelta, 0)
  assert.deepEqual(diff.after.files.map(f => f.state), ['clear', 'clear'])
})

test('BOM and line endings can produce a format-only change', t => {
  const a = project(t, { 'CLAUDE.md': '\uFEFFabc\r\n' })
  const b = project(t, { 'CLAUDE.md': 'abc\n' })
  const diff = recheck(a, b)
  assert.equal(diff.before.files[0].fileBytes, 8)
  assert.equal(diff.before.graphStartupBytes, 5)
  assert.equal(diff.changes[0].change, 'format-only')
})

test('code examples and simple contact addresses count as literal instruction text', t => {
  for (const text of [
    'Contact dev+ops@example.org or <team@example.com> (ops@x.org).',
    '说明 🚀 `@README.md` and ``@a ` @b``',
    '~~~sh\r\n@script.sh\r\n~~~',
    '````md\n@demo\n````',
    'ops@example.org\r`@literal`\r~~~\r@code\r~~~',
  ]) {
    const root = project(t, { 'CLAUDE.md': text })
    const result = audit(root, Buffer.byteLength(text))
    assert.equal(result.graphStartupBytes, Buffer.byteLength(text), text)
    assert.equal(result.files[0].state, 'suspected')
  }
})

test('a single possible import keeps the result unknown, without exposing its target', t => {
  for (const text of [
    'ops@example.org\n@private.md',
    '`@example` then @private.md then `@example`',
    '@private.md\n```\n@code\n```',
    '~~~\r\n@code\r\n~~~\r\n@private.md',
    '```\n@private.md', '`@private.md', '\\`@private.md`',
    '-@a.md', '1.@CLAUDE.md', 'foo.@a.json', 'a@..md', 'a..b@example.org', 'a@-bad.org',
    '```\n`x`\n```~\n@private.md\n```', '~~~ @private.md\nexample\n~~~',
    '`example\n@private.md`', '| `@private.md` |', '> `@private.md`',
    'abc@private.md/details', 'x'.repeat(65536) + ' `@private.md`',
    '> '.repeat(30000) + '`@private.md`',
  ]) {
    const root = project(t, { 'AGENTS.md': text, 'private.md': 'sensitive' })
    const result = audit(root, 10)
    assert.equal(result.graphStartupBytes, null, text.slice(0, 40))
    assert.equal(result.files[0].issue, 'possible-import')
    assert.doesNotMatch(JSON.stringify(result), /private\.md|sensitive/)
  }
})

test('recheck cannot claim a byte delta when a literal becomes an import', t => {
  const before = project(t, { 'CLAUDE.md': '`@guide.md`' })
  const after = project(t, { 'CLAUDE.md': '@guide.md' })
  const diff = recheck(before, after, 2)
  assert.equal(diff.startupDelta, null)
  assert.equal(diff.changes[0].before, 'suspected')
  assert.equal(diff.changes[0].after, 'unknown')
})

test('missing, unreadable or unresolved evidence cannot clear a finding', t => {
  const a = project(t, { 'CLAUDE.md': 'abc' })
  for (const [content, issue] of [
    ['@../../private-name.md', 'possible-import'],
    [Buffer.from([0xff]), 'invalid-text'],
    ['a\0b', 'invalid-text'],
    ['b'.repeat(1024 * 1024 + 1), 'too-large'],
  ]) {
    const b = project(t, { 'CLAUDE.md': content })
    const diff = recheck(a, b, 2)
    assert.equal(diff.startupDelta, null)
    assert.equal(diff.after.files[0].issue, issue)
    assert.equal(diff.after.files[0].assessment.state, 'unknown')
    assert.doesNotMatch(JSON.stringify(diff), /private-name/)
  }
  const removed = recheck(a, project(t), 2)
  assert.equal(removed.startupDelta, null)
  assert.equal(removed.changes[0].after, null)
})

test('unsupported project rules and ambiguous primary files leave the graph unknown', t => {
  const root = project(t, { 'CLAUDE.md': 'a', '.claude/rules/test.md': 'hidden' })
  const result = audit(root, 1)
  assert.equal(result.graphStartupBytes, null)
  assert.deepEqual(result.gaps, ['unresolved-rules-directory'])
  assert.equal(result.files[0].state, 'suspected')
  const ambiguous = audit(project(t, { 'CLAUDE.md': 'a', '.claude/CLAUDE.md': 'b' }), 2)
  assert.equal(ambiguous.graphStartupBytes, null)
  assert.ok(ambiguous.files.every(f => f.state === 'unknown'))
})

test('refuse symlinks in the path, hard links and directories masquerading as files', t => {
  const outside = project(t, { 'CLAUDE.md': 'protected' })
  for (const setup of [
    r => symlinkSync(outside, join(r, '.claude'), 'dir'),
    r => symlinkSync(join(outside, 'CLAUDE.md'), join(r, 'CLAUDE.md')),
    r => linkSync(join(outside, 'CLAUDE.md'), join(r, 'CLAUDE.md')),
    r => mkdirSync(join(r, 'CLAUDE.md')),
  ]) {
    const root = project(t)
    setup(root)
    const report = audit(root, 1)
    assert.equal(report.graphStartupBytes, null)
    assert.equal(report.files[0].issue, 'unsafe-source')
    assert.equal(report.files[0].hash, null)
  }
})

test('CLI refuses invalid thresholds and missing projects', t => {
  const root = project(t)
  for (const input of ['0', '-1', '3KB', '1.1', '9007199254740992']) {
    assert.notEqual(run(root, 'audit', '--threshold', input).status, 0)
  }
  const error = run(root, 'audit', 'no-such-project')
  assert.notEqual(error.status, 0)
  assert.ok(!error.stderr.includes(root))
})

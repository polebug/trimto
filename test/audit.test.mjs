import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { audit, recheck, recheckText } from '../dist/src/app/audit.js'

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

const script = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url))

function run(cwd, ...args) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
}

test('no instructions means unknown, while an empty file is zero bytes', t => {
  const root = project(t)
  const card = run(root, 'audit')
  assert.equal(card.status, 0)
  assert.match(card.stdout, /Codex and agy are in development/)
  assert.match(card.stdout, /No root instructions.*trimto demo/)
  assert.doesNotMatch(card.stdout, /no issues|no problems|clear/i)
  const empty = audit(root)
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

function pipeCandidate(root, input, ...args) {
  return spawnSync(process.execPath, [script, 'recheck', root, '-', ...args], {
    encoding: 'utf8', input: typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input),
  })
}

test('stdin replacement produces the same evidence as an edited copy, without writing to disk', t => {
  const files = { 'CLAUDE.md': 'many repeated words', 'CLAUDE.local.md': 'stay' }
  const root = project(t, files)
  const baseline = audit(root, 10)
  const path = 'CLAUDE.md'
  const text = '\uFEFF短🚀\r\n'
  const copy = project(t, { ...files, [path]: text })
  const args = ['--threshold', '10', '--json']
  const result = pipeCandidate(root, { fingerprint: baseline.fingerprint, path, text }, ...args)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, run(root, 'recheck', root, copy, ...args).stdout)
  assert.deepEqual(audit(root, 10), baseline)
  assert.deepEqual(readdirSync(root).sort(), Object.keys(files).sort())
})

test('a changed sibling or a different threshold invalidates the proposed edit', t => {
  const root = project(t, { 'CLAUDE.md': 'one', 'CLAUDE.local.md': 'two' })
  const input = { path: 'CLAUDE.md', text: 'secret candidate', fingerprint: audit(root, 4).fingerprint }
  assert.notEqual(pipeCandidate(root, input, '--threshold', '5').status, 0)
  writeFileSync(join(root, 'CLAUDE.local.md'), 'three')
  const result = pipeCandidate(root, input, '--threshold', '4')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /stale/i)
  assert.doesNotMatch(result.stderr, /secret candidate/)
})

test('in-memory replacements preserve fallback selection, uncertainty and coverage gaps', t => {
  for (const [files, path, text] of [
    [{ 'AGENTS.md': 'old' }, 'AGENTS.md', '@private.md'],
    [{ 'CLAUDE.md': '@private.md' }, 'CLAUDE.md', ''],
    [{ 'CLAUDE.md': 'one', '.claude/CLAUDE.md': 'two' }, '.claude/CLAUDE.md', 'three'],
    [{ 'CLAUDE.md': 'old', '.claude/rules/test.md': 'hidden' }, 'CLAUDE.md', 'new'],
  ]) {
    const root = project(t, files)
    const copy = project(t, { ...files, [path]: text })
    const result = recheckText(root, { fingerprint: audit(root).fingerprint, path, text })
    assert.deepEqual(result, recheck(root, copy))
    assert.equal(result.startupDelta, null)
    assert.doesNotMatch(JSON.stringify(result), /private\.md|hidden/)
  }
})

test('malformed JSON, invalid UTF-8 and linked entries fail without echoing input', t => {
  const root = project(t, { 'target': 'private' })
  symlinkSync(join(root, 'target'), join(root, 'CLAUDE.md'))
  const linked = pipeCandidate(root, { fingerprint: audit(root).fingerprint, path: 'CLAUDE.md', text: 'new' })
  assert.notEqual(linked.status, 0)
  assert.match(linked.stderr, /readable file/)
  for (const input of ['{"private":', Buffer.from([0xff])]) {
    const result = pipeCandidate(root, input)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /UTF-8 JSON/)
    assert.doesNotMatch(result.stderr, /private/)
  }
})

test('stdin limits are inclusive and count UTF-8 bytes', t => {
  const root = project(t, { 'CLAUDE.md': 'old' })
  const mib = 1024 * 1024
  const text = '🚀'.repeat(mib / 4)
  const entry = { fingerprint: audit(root).fingerprint, path: 'CLAUDE.md', text }
  const json = JSON.stringify(entry)
  const input = json + ' '.repeat(8 * mib - Buffer.byteLength(json))
  const exact = pipeCandidate(root, input, '--json')
  assert.equal(exact.status, 0, exact.stderr)
  assert.equal(JSON.parse(exact.stdout).after.graphStartupBytes, mib)
  assert.match(pipeCandidate(root, input + ' ').stderr, /8 MiB/)
  assert.match(pipeCandidate(root, { ...entry, text: text + 'x' }).stderr, /1 MiB/)
})

test('stdin never opens a proposed path or accepts an unmeasured file', t => {
  const root = project(t, { 'CLAUDE.md': 'hi', 'AGENTS.md': 'ignored', 'secret.md': 'private' })
  const fingerprint = audit(root).fingerprint
  for (const props of [
    { path: 'AGENTS.md' }, { path: '../secret.md' }, { path: 'secret.md' },
    { text: 'raw\0bytes' }, { text: '\ud800' },
    { text: null }, { unexpected: true }, { fingerprint: undefined },
  ]) {
    const result = pipeCandidate(root, { fingerprint, path: 'CLAUDE.md', text: 'private', ...props }, '--json')
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /private|secret\.md/)
  }
})

test('compact audit keeps rule identity and a fingerprint usable for stdin recheck', t => {
  const root = project(t, { 'CLAUDE.md': 'private text', 'CLAUDE.local.md': 'stay' })
  const args = ['--threshold', '8']
  const full = run(root, 'audit', ...args, '--json')
  const summary = run(root, 'audit', ...args, '--compact')
  const report = JSON.parse(full.stdout)
  const brief = JSON.parse(summary.stdout)
  assert.equal(brief.kind, 'trimto.audit.compact.v1')
  assert.equal(brief.fingerprint, report.fingerprint)
  assert.equal(brief.thresholdBytes, 8)
  const { ruleId, revision } = report.files[0].assessment
  assert.deepEqual(brief.rule, { id: ruleId, revision })
  assert.deepEqual(brief.unavailable, report.unavailable)
  assert.deepEqual(brief.files.map(f => f.state), ['suspected', 'clear'])
  assert.doesNotMatch(summary.stdout, /private text|hash|normalizedHash|assessment|followUp/)
  assert.ok(Buffer.byteLength(summary.stdout) < Buffer.byteLength(full.stdout))

  const input = { fingerprint: brief.fingerprint, path: brief.files[0].path, text: 'short' }
  const recheck = pipeCandidate(root, input, ...args, '--json')
  const output = pipeCandidate(root, input, ...args, '--json', '--compact')
  const diff = JSON.parse(output.stdout)
  assert.equal(diff.kind, 'trimto.recheck.compact.v1')
  assert.deepEqual(diff.changes, JSON.parse(recheck.stdout).changes)
  assert.deepEqual(diff.rule, brief.rule)
  assert.equal(diff.before.fingerprint, brief.fingerprint)
  assert.equal(diff.after.fingerprint, JSON.parse(recheck.stdout).after.fingerprint)
  assert.equal(diff.startupDelta, -7)
  assert.ok(Buffer.byteLength(output.stdout) < Buffer.byteLength(recheck.stdout))
})

test('a compact preview cannot report savings when an import makes coverage uncertain', t => {
  const root = project(t, { 'CLAUDE.md': '测试\r\n' })
  const args = ['--threshold', '8', '--compact']
  const { fingerprint } = JSON.parse(run(root, 'audit', ...args).stdout)
  const input = { fingerprint, path: 'CLAUDE.md', text: '@private.md' }
  const preview = pipeCandidate(root, input, ...args)
  const diff = JSON.parse(preview.stdout)
  assert.equal(diff.before.graphStartupBytes, 8)
  assert.equal(diff.after.graphStartupBytes, null)
  assert.equal(diff.after.files[0].issue, 'possible-import')
  assert.equal(diff.startupDelta, null)
  assert.deepEqual(diff.changes, [{
    path: 'CLAUDE.md', change: 'modified', before: 'suspected', after: 'unknown', deltaBytes: null,
  }])
  const stale = pipeCandidate(root, { ...input, fingerprint: diff.after.fingerprint }, ...args)
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /stale/i)
})

test('compact recheck retains missing evidence, links and fallback without a threshold', t => {
  const a = project(t, { 'CLAUDE.md': '@private.md', '.claude/rules/test.md': 'hidden' })
  const b = project(t, { 'AGENTS.md': 'new' })
  symlinkSync(join(a, 'CLAUDE.md'), join(a, 'CLAUDE.local.md'))
  const output = run(a, 'recheck', a, b, '--compact')
  const diff = JSON.parse(output.stdout)
  assert.equal(diff.rule, null)
  assert.equal(diff.thresholdBytes, null)
  assert.equal(diff.startupDelta, null)
  assert.deepEqual(diff.before.gaps, ['unresolved-rules-directory'])
  assert.deepEqual(diff.before.files.map(f => [f.state, f.issue, f.readable]), [
    ['unknown', 'possible-import', true], ['unknown', 'unsafe-source', false],
  ])
  assert.equal(diff.after.files[0].source, 'fallback')
  assert.equal(diff.after.files[0].state, 'unrated')
  assert.deepEqual(diff.changes.map(c => c.change), ['removed', 'removed', 'added'])
  assert.doesNotMatch(output.stdout, /private\.md|hidden/)
})

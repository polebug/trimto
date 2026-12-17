import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('a clean offline contributor checkout can create, inspect and test both templates', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'trimto-kit-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  for (const name of ['package.json', 'cli.mjs', 'score.mjs', 'src', 'rules']) {
    await cp(new URL('../' + name, import.meta.url), join(cwd, name), { recursive: true })
  }
  function cli(...args) {
    const result = spawnSync(process.execPath, ['cli.mjs', ...args], { cwd, encoding: 'utf8' })
    assert.ifError(result.error)
    return result
  }
  assert.equal(cli('new', 'rule', '../escaped').status, 1)
  assert.equal(cli('new', 'rule', 'example-size').status, 0)
  assert.equal(cli('new', 'rule', 'example-retry', 'retry-loop').status, 0)
  assert.match(cli('list', 'example-size').stdout, /startupBytes >= 8192/)
  const demo = JSON.parse(cli('demo', 'example-retry').stdout)
  assert.equal(demo.synthetic, true)
  assert.equal(demo.results[0].result.ruleId, 'example-retry')
  assert.deepEqual(demo.results[0].result.authors, ['YOUR-NAME'])
  assert.match(cli('test', 'example-size').stdout, /5 cases \+ 2 missing-field checks/)
  assert.match(cli('test', 'example-retry').stdout, /4 cases \+ 3 missing-field checks/)

  const file = join(cwd, 'rules/example-size/cases.json')
  const cases = JSON.parse(await readFile(file, 'utf8'))
  const incomplete = cases.filter(c => c.expect.state !== 'unknown')
  await writeFile(file, JSON.stringify(incomplete))
  assert.match(cli('new', 'rule', 'example-size').stderr, /already exists/)
  const missing = cli('test', 'example-size')
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /needs a case for unknown/)

  cases[0].expect.evidence.startupBytes = 7
  await writeFile(file, JSON.stringify(cases))
  const wrong = cli('test', 'example-size')
  assert.equal(wrong.status, 1)
  assert.ok(wrong.stderr.includes(cases[0].name))

  // Keep the published first-contribution walkthrough executable.
  const guide = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  const source = guide.match(/```ts\n([\s\S]*?)```/)[1]
  const fixtures = guide.match(/```json\n([\s\S]*?)```/)[1]
  assert.equal(cli('new', 'rule', 'large-output').status, 0)
  const folder = join(cwd, 'rules/large-output')
  await writeFile(join(folder, 'rule.ts'), source)
  await writeFile(join(folder, 'cases.json'), fixtures)
  assert.match(cli('test', 'large-output').stdout, /PASS large-output  3 cases/)
  const sample = { ruleId: 'large-output', revision: 1, scope: 'tool',
    rows: [{ id: 'row-1', agent: 'claude-code', convention: 'sample', actionable: true, facts: { outputBytes: 18000 } }] }
  const score = () => spawnSync(process.execPath, ['cli.mjs', 'score', 'large-output'],
    { cwd, input: JSON.stringify(sample), encoding: 'utf8' })
  assert.equal(JSON.parse(score().stdout).groups[0].hits, 1)
  await writeFile(join(folder, 'rule.ts'), source.replace('export default threshold', 'const rule = threshold') +
    "\nexport default { ...rule, matches() { throw new Error('sensitive details') } }")
  const failure = score()
  assert.equal(failure.status, 1)
  assert.match(failure.stderr, /evaluation failed in row 1/)
  assert.doesNotMatch(failure.stderr, /sensitive details/)
  await writeFile(join(folder, 'rule.ts'), source.replace('16384', '16385'))
  assert.match(cli('test', 'large-output').stderr, /at the review threshold/)
})

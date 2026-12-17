// Development commands for a trusted checkout of the kit. No user-project discovery.
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { defineRule, evaluate, validId } from './src/rule.ts'

const rules = new URL('./rules/', import.meta.url)

function directory(id) {
  if (!validId(id)) throw new Error('Use a lowercase ID such as large-output with up to 64 characters')
  return new URL(id + '/', rules)
}

async function create(id, from = 'instruction-bloat') {
  const target = directory(id)
  if (!['instruction-bloat', 'retry-loop'].includes(from)) throw new Error('Choose instruction-bloat or retry-loop')
  const base = directory(from)
  const source = await readFile(new URL('rule.ts', base), 'utf8')
  const cases = await readFile(new URL('cases.json', base), 'utf8')
  const template = source.replace("id: '" + from + "'", "id: '" + id + "'")
    .replace("['TrimTo examples']", "['YOUR-NAME']")
  if (template === source || !template.includes("id: '" + id + "'")) throw new Error('Outdated rule template')
  try {
    await mkdir(target)
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Rule already exists. Choose another ID.')
    throw error
  }
  await writeFile(new URL('rule.ts', target), template, { flag: 'wx' })
  await writeFile(new URL('cases.json', target), cases, { flag: 'wx' })
  console.log('Created rules/' + id + '/ from ' + from + '. Change the author, logic and examples.')
  console.log('Run npm run test:rule -- ' + id)
}

async function load(id) {
  const dir = directory(id)
  const rule = defineRule((await import(new URL('rule.ts', dir))).default)
  assert.equal(rule.id, id, 'Folder and rule ID must match')
  const cases = JSON.parse(await readFile(new URL('cases.json', dir), 'utf8'))
  assert.ok(Array.isArray(cases) && cases.length, 'Supply a non-empty array of cases')
  return { rule, cases }
}

async function check(id) {
  const { rule, cases } = await load(id)
  const states = new Set()
  const names = new Set()
  let missingChecks = 0
  for (const { name, input, expect } of cases) {
    assert.ok(typeof name === 'string' && name.trim() && !names.has(name), 'Give each case a unique name')
    names.add(name)
    try {
      const result = evaluate(rule, input)
      assert.ok(result, 'Fixture has the wrong scope')
      assert.equal(result.state, expect.state)
      assert.deepEqual(result, evaluate(rule, structuredClone(input)), 'Rule must be repeatable')
      for (const [key, expected] of Object.entries(expect)) {
        assert.ok(Object.hasOwn(result, key), 'Unknown result key ' + key)
        // JSON round trip matches the user-visible wire format, including evidence.
        assert.deepEqual(JSON.parse(JSON.stringify(result[key])), expected)
      }
      if (result.state === rule.onMatch) {
        assert.ok(expect.evidence, 'Assert the evidence on positive cases')
        for (const field of rule.requires) {
          const copy = structuredClone(input)
          delete copy.facts[field]
          const incomplete = evaluate(rule, copy)
          assert.equal(incomplete.state, 'unknown', 'Missing ' + field)
          assert.deepEqual(incomplete.gaps, [{ field, code: 'missing' }])
          missingChecks++
        }
      }
      if (result.state === 'unknown') assert.ok(expect.gaps, 'Assert the missing fields on unknown cases')
      states.add(result.state)
    } catch (error) {
      throw new Error(id + ' / ' + name + '\n' + error.message)
    }
  }
  for (const state of [rule.onMatch, 'clear', 'unknown']) assert.ok(states.has(state), id + ' needs a case for ' + state)
  const checks = missingChecks === 1 ? 'missing-field check' : 'missing-field checks'
  console.log('PASS ' + id + '  ' + cases.length + ' cases + ' + missingChecks + ' ' + checks)
}

async function main([command, id, arg, source, ...more]) {
  if (command === 'new' && id === 'rule' && !more.length) return create(arg, source)
  if (command === 'score' && id && arg === undefined) {
    const { scoreStdin } = await import('./score.mjs')
    return scoreStdin((await load(id)).rule)
  }
  if (command === 'demo' && !arg) {
    const { rule, cases } = await load(id ?? 'instruction-bloat')
    const results = cases.map(({ name, input }) => ({ name, result: evaluate(rule, input) }))
    console.log(JSON.stringify({ synthetic: true, calibrated: false, results }, null, 2))
    return
  }
  if ((command === 'test' || command === 'list') && !arg) {
    const ids = id ? [id] : (await readdir(rules, { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    assert.ok(ids.length, 'No rule directories')
    if (command === 'list') console.log('Synthetic examples only. No rule has been calibrated.')
    for (const name of ids) {
      if (command === 'test') await check(name)
      else {
        const { rule } = await load(name)
        console.log('\n' + rule.id + ' v' + rule.revision + ' · ' + rule.title + ' · ' + rule.authors.join(', '))
        console.log('  Requires ' + rule.requires.map(field => rule.scope + '.' + field).join(', '))
        console.log('  Match → ' + rule.onMatch + ' · ' + rule.reason)
        console.log('  ' + rule.advice)
      }
    }
    return
  }
  throw new Error('Usage: node cli.mjs new rule <id> [instruction-bloat|retry-loop] | list [id] | test [id] | demo [id] | score <id>')
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

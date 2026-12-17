import { evaluate, fields, validGap, validId } from './src/rule.ts'

function record(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key))
}

function score(rule, dataset) {
  if (!record(dataset, ['ruleId', 'revision', 'scope', 'rows']) || dataset.ruleId !== rule.id ||
      dataset.revision !== rule.revision || dataset.scope !== rule.scope ||
      !Array.isArray(dataset.rows) || !dataset.rows.length) throw new Error('Check rule ID, revision, scope and rows.')

  const ids = new Set()
  const groups = new Map()
  const keys = Object.keys(fields[rule.scope])
  for (const [i, row] of dataset.rows.entries()) {
    if (!record(row, ['id', 'agent', 'convention', 'actionable', 'facts', 'gaps']) ||
        ![row.id, row.agent, row.convention].every(validId) || ids.has(row.id) ||
        typeof row.actionable !== 'boolean' || !record(row.facts, keys) ||
        (row.gaps !== undefined && (!record(row.gaps, keys) ||
          !Object.values(row.gaps).every(validGap)))) {
      throw new Error('Check fields, label and unique sample ID in row ' + (i + 1))
    }
    ids.add(row.id)
    const { agent, convention, facts, gaps } = row
    const key = agent + '/' + convention
    if (!groups.has(key)) groups.set(key, {
      agent, convention, total: 0, actionable: 0, hits: 0, truePositives: 0, unknown: 0, reasons: {},
    })
    const group = groups.get(key)
    let result
    try {
      result = evaluate(rule, { scope: rule.scope, agent, subject: row.id, facts, gaps })
    } catch {
      throw new Error('Rule evaluation failed in row ' + (i + 1))
    }
    group.total++
    if (row.actionable) group.actionable++
    if (result.state === rule.onMatch) {
      group.hits++
      if (row.actionable) group.truePositives++
    }
    if (result.state === 'unknown') {
      group.unknown++
      for (const code of new Set(result.gaps.map(gap => gap.code))) {
        group.reasons[code] = (group.reasons[code] ?? 0) + 1
      }
    }
  }
  return {
    ruleId: rule.id, revision: rule.revision, scope: rule.scope, calibrated: false,
    groups: [...groups.values()].map(group => ({
      ...group,
      precision: group.hits ? group.truePositives / group.hits : null,
      coverage: (group.total - group.unknown) / group.total,
      recall: group.actionable ? group.truePositives / group.actionable : null,
      unknownRate: group.unknown / group.total,
    })),
  }
}

async function readDataset() {
  const chunks = []
  let bytes = 0
  if (process.stdin.isTTY) throw new Error('Pipe a labeled JSON dataset on stdin.')
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 8 * 1024 * 1024) throw new Error('The input limit is 8 MiB.')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw new Error('Supply a UTF-8 JSON dataset.')
  }
}

export async function scoreStdin(rule) {
  const dataset = await readDataset()
  console.log(JSON.stringify(score(rule, dataset), null, 2))
}

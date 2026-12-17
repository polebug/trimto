import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { requestsFromOtlp } from './otlp.ts'
import { digest } from '../../local/project.ts'
import { priceVersion, standard, tokenPrice, type Prices } from '../../core/prices.ts'

// One export, one account. Accept flattened Claude Code api_request attributes,
// never transcripts, parent spans, or tool payloads. Strip unselected metadata.
const count = z.int().nonnegative()
const request = z.object({
  'event.name': z.literal('api_request'),
  request_id: z.string().trim().min(1).max(256),
  model: z.string().trim().min(1).max(256),
  input_tokens: count,
  cache_read_tokens: count,
  cache_creation_tokens: count,
  cache_creation_5m_tokens: count.optional(),
  cache_creation_1h_tokens: count.optional(),
  speed: z.string().max(64).optional(),
  output_tokens: count,
  cost_usd_micros: count.optional(),
  request_status: z.enum(['cancelled', 'failed']).optional(),
})

function sum(...values: number[]) {
  const n = values.reduce((a, b) => a + b, 0)
  if (!Number.isSafeInteger(n)) throw new RangeError('Counter exceeds safe integer range')
  return n
}

const selected = new Set(Object.keys(request.shape))

function* records(jsonl: string, otlp: boolean) {
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      yield null
      continue
    }
    if (otlp) yield* requestsFromOtlp(row, selected)
    else yield row
  }
}

export function summarizeRequests(jsonl: string, prices: Prices = standard, otlp = false) {
  const byModel = new Map(Object.entries(prices).map(([name, price]) => [digest(name), price]))
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY, counters TEXT) STRICT')
    const insert = db.prepare('INSERT OR IGNORE INTO requests VALUES (?, ?)')
    // A disagreement disqualifies this ID, including any future repeats.
    const conflict = db.prepare('UPDATE requests SET counters = NULL WHERE id = ? AND counters <> ?')
    let repeatedRows = 0
    let invalidRows = 0
    for (const item of records(jsonl, otlp)) {
      const parsed = request.safeParse(item)
      if (!parsed.success) {
        invalidRows++
        continue
      }
      const { request_id, model, ...fields } = parsed.data
      const id = digest(request_id)
      const counters = JSON.stringify({ ...fields, modelHash: digest(model) })
      if (!insert.run(id, counters).changes) {
        repeatedRows++
        conflict.run(id, counters)
      }
    }

    let requests = 0
    let conflicts = 0
    let interrupted = 0
    let ordinary = 0
    let read = 0
    let written = 0
    let output = 0
    let estimate: number | null = 0
    let total = 0n
    const gaps = new Set<string>()
    for (const { counters } of db.prepare('SELECT counters FROM requests').iterate()) {
      if (typeof counters !== 'string') {
        conflicts++
        continue
      }
      const row: Omit<z.infer<typeof request>, 'model' | 'request_id'> & { modelHash: string } = JSON.parse(counters)
      requests++
      if (row.request_status) interrupted++
      ordinary = sum(ordinary, row.input_tokens)
      read = sum(read, row.cache_read_tokens)
      written = sum(written, row.cache_creation_tokens)
      output = sum(output, row.output_tokens)
      estimate = row.cost_usd_micros === undefined || estimate === null ? null : sum(estimate, row.cost_usd_micros)
      const cost = tokenPrice(byModel.get(row.modelHash), {
        input: row.input_tokens, read: row.cache_read_tokens, output: row.output_tokens,
        write: row.cache_creation_tokens, write5m: row.cache_creation_5m_tokens, write1h: row.cache_creation_1h_tokens,
      })
      if (row.speed !== 'normal') gaps.add(row.speed ? 'unsupported-speed' : 'unknown-speed')
      if (cost.gap) gaps.add(cost.gap)
      else total += cost.nanoUsd
    }
    if (!requests) gaps.add('no-requests')
    if (invalidRows || conflicts || interrupted) gaps.add('incomplete-records')
    return {
      kind: 'trimto.usage.v1', source: 'claude-code.api_request', format: otlp ? 'otlp-jsonl' : 'flat-jsonl',
      requests, repeatedRows, invalidRows, conflicts, interrupted,
      observed: requests ? {
        inputTokens: sum(ordinary, read, written), ordinaryInputTokens: ordinary,
        cacheReadTokens: read, cacheWriteTokens: written, outputTokens: output,
      } : null,
      clientEstimateUsdMicros: requests && !conflicts && !invalidRows && !interrupted ? estimate : null,
      tokenEstimate: {
        table: prices === standard ? priceVersion : 'local-' + digest(JSON.stringify([...byModel].sort(([a], [b]) => a.localeCompare(b)))),
        nanoUsd: gaps.size ? null : total.toString(), gaps: [...gaps].sort(),
      },
      unavailable: ['billing', 'taskOutcomes', 'savings'],
    }
  } finally {
    db.close()
  }
}

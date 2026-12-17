import { z } from 'zod'

const attributes = z.array(z.object({ key: z.string(), value: z.unknown() }))
const envelope = z.object({ resourceLogs: z.array(z.unknown()) })
const attributed = z.object({ attributes: attributes.default([]) })
const resource = z.object({ resource: attributed.optional(), scopeLogs: z.array(z.unknown()).default([]) })
const logScope = z.object({ logRecords: z.array(z.unknown()).default([]) })
const scalar = z.union([
  z.strictObject({ stringValue: z.string() }),
  z.strictObject({ intValue: z.union([z.int(), z.string().regex(/^(0|[1-9][0-9]*)$/)]) }),
])

// Ignore unrelated attributes, especially prompt and user metadata. A repeated
// selected attribute is ambiguous even if one occurrence looks well formed.
function select(rows: z.infer<typeof attributes>, keys: Set<string>) {
  const fields: Record<string, unknown> = Object.create(null)
  for (const { key, value } of rows) {
    if (!keys.has(key)) continue
    if (Object.hasOwn(fields, key)) return null
    const item = scalar.safeParse(value)
    if (!item.success) return null
    fields[key] = 'intValue' in item.data ? Number(item.data.intValue) : item.data.stringValue
  }
  return fields
}

const service = new Set(['service.name'])
const event = new Set(['event.name'])

// Null rows count as invalid. Only non-request events from a recognized
// Claude Code resource can be skipped without suppressing the estimate.
export function* requestsFromOtlp(input: unknown, keys: Set<string>) {
  const batch = envelope.safeParse(input)
  if (!batch.success) {
    yield null
    return
  }
  for (const item of batch.data.resourceLogs) {
    const group = resource.safeParse(item)
    if (!group.success || select(group.data.resource?.attributes ?? [], service)?.['service.name'] !== 'claude-code') {
      yield null
      continue
    }
    for (const entry of group.data.scopeLogs) {
      const scope = logScope.safeParse(entry)
      if (!scope.success) {
        yield null
        continue
      }
      for (const record of scope.data.logRecords) {
        const log = attributed.safeParse(record)
        if (!log.success) {
          yield null
          continue
        }
        const name = select(log.data.attributes, event)?.['event.name']
        if (name === 'api_request') yield select(log.data.attributes, keys)
        else if (typeof name !== 'string' || !name || name.startsWith('api_')) yield null
      }
    }
  }
}

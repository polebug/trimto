// One scope per observation. Adapters own field semantics and units.
export const fields = {
  instruction: { startupBytes: 'count', fileBytes: 'count' },
  tool: { outputBytes: 'count' },
  retry: { consecutiveFailures: 'count', madeProgress: 'flag', expectedPolling: 'flag' },
} as const

export type Scope = keyof typeof fields
type Key<S extends Scope> = keyof (typeof fields)[S] & string
type Values<S extends Scope> = {
  readonly [K in Key<S>]: (typeof fields)[S][K] extends 'count' ? number : boolean
}
type Count<S extends Scope> = {
  [K in Key<S>]: Values<S>[K] extends number ? K : never
}[Key<S>]

type Metadata<S extends Scope> = {
  readonly id: string
  readonly revision: number
  readonly authors: readonly string[]
  readonly title: string
  readonly scope: S
  readonly reason: string
  readonly advice: string
  // Advisory text for the user's agent. The host never executes rule content.
  readonly followUp?: Readonly<{ preserve: string, verify: string }>
}

export type Rule<S extends Scope, K extends Key<S>> = Metadata<S> & {
  readonly requires: readonly K[]
  readonly onMatch: 'suspected' | 'found'
  readonly matches: (facts: Readonly<Pick<Values<S>, K>>) => boolean
}

export function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) && id.length <= 64
}

function label(text: unknown): text is string {
  return typeof text === 'string' && text.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text)
}

export function defineRule<S extends Scope, K extends Key<S>>(rule: Rule<S, K>): Rule<S, K> {
  if (!validId(rule.id) || !Number.isSafeInteger(rule.revision) || rule.revision < 1 ||
      !Array.isArray(rule.authors) || !rule.authors.length ||
      ![...rule.authors, rule.title, rule.reason, rule.advice].every(label)) {
    throw new Error('Expected a lowercase rule ID, positive revision, authors, title, reason and advice')
  }
  if (!Object.hasOwn(fields, rule.scope) || !Array.isArray(rule.requires) || !rule.requires.length ||
      new Set(rule.requires).size !== rule.requires.length ||
      !rule.requires.every(key => Object.hasOwn(fields[rule.scope], key))) {
    throw new Error('Declare distinct required fields from a single supported scope')
  }
  if (!['suspected', 'found'].includes(rule.onMatch) || typeof rule.matches !== 'function') {
    throw new Error('Expected a predicate and a supported match state')
  }
  const next = rule.followUp
  if (next !== undefined && (!next || !label(next.preserve) || !label(next.verify))) {
    throw new Error('Supply both preservation and verification guidance')
  }
  return Object.freeze({
    ...rule, authors: Object.freeze([...rule.authors]), requires: Object.freeze([...rule.requires]),
    followUp: next && Object.freeze({ preserve: next.preserve, verify: next.verify }),
  })
}

// An inclusive cutoff screens for a possible problem. It never establishes waste.
export function threshold<S extends Scope, K extends Count<S>>(
  options: Metadata<S> & { metric: K, atLeast: number },
): Rule<S, K> {
  const { metric, atLeast, ...meta } = options
  if (!label(meta.reason)) throw new Error('Supply a reason for the threshold')
  if (!Number.isSafeInteger(atLeast) || atLeast < 1 ||
      !Object.hasOwn(fields, meta.scope) || fields[meta.scope][metric] !== 'count') {
    throw new Error('Expected a count metric and a positive integer cutoff')
  }
  return defineRule<S, K>({
    ...meta, requires: [metric], onMatch: 'suspected',
    reason: meta.reason + ' (' + metric + ' >= ' + atLeast + ')',
    matches: facts => Number(facts[metric]) >= atLeast,
  })
}

const remedies = {
  missing: 'Supply the required field from a compatible adapter.',
  unsupported: 'Check whether the adapter version exposes this field.',
  restricted: 'Check which evidence is authorized for this assessment.',
  incomplete: 'Resolve incomplete evidence before drawing a conclusion.',
  invalid: 'Check the field type, unit and conflicting evidence.',
} as const
type Gap = keyof typeof remedies

export function validGap(code: unknown): code is Gap {
  return typeof code === 'string' && Object.hasOwn(remedies, code)
}

export type Observation = {
  scope: Scope
  agent: string
  subject: string
  facts: Record<string, unknown>
  gaps?: Record<string, Gap>
}

export function evaluate<S extends Scope, K extends Key<S>>(rule: Rule<S, K>, row: Observation) {
  if (rule.scope !== row.scope) return null
  if (!label(row.agent) || !label(row.subject) || !row.facts ||
      typeof row.facts !== 'object' || Array.isArray(row.facts)) {
    throw new Error('Expected an agent, evidence reference and facts object')
  }

  // Copy only declared primitives. The predicate sees no agent ID, paths or raw logs.
  const data: Record<string, number | boolean> = Object.create(null)
  const gaps: { field: K, code: Gap }[] = []
  for (const field of rule.requires) {
    const value = Object.hasOwn(row.facts, field) ? row.facts[field] : undefined
    const gap = row.gaps && Object.hasOwn(row.gaps, field) ? row.gaps[field] : undefined
    if (value === undefined || value === null) {
      gaps.push({ field, code: gap === undefined ? 'missing' : validGap(gap) ? gap : 'invalid' })
    } else if (gap !== undefined) {
      gaps.push({ field, code: 'invalid' })
    } else if (fields[rule.scope][field] === 'count' && typeof value === 'number' &&
               Number.isSafeInteger(value) && value >= 0) {
      data[field] = value
    } else if (fields[rule.scope][field] === 'flag' && typeof value === 'boolean') {
      data[field] = value
    } else {
      gaps.push({ field, code: 'invalid' })
    }
  }
  const facts = Object.freeze(data)
  const base = {
    ruleId: rule.id, revision: rule.revision, authors: rule.authors, title: rule.title,
    scope: row.scope, agent: row.agent, subject: row.subject, evidence: facts,
  }
  if (gaps.length) {
    return { ...base, state: 'unknown', gaps, reason: 'Required evidence is unavailable or invalid.',
      advice: [...new Set(gaps.map(g => remedies[g.code]))].join(' ') } as const
  }
  const hit = rule.matches(facts as Readonly<Pick<Values<S>, K>>)
  if (typeof hit !== 'boolean') throw new Error('matches must return a boolean synchronously')
  return hit
    ? { ...base, state: rule.onMatch, reason: rule.reason, advice: rule.advice,
        ...(rule.followUp ? { followUp: rule.followUp } : {}) }
    : { ...base, state: 'clear', reason: 'This observation did not match the rule.' } as const
}

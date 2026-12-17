// Offline fixture for an agent writing its own audit. Never loads a user repository.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { evaluate } from './src/rule.ts'
import rule from './rules/instruction-bloat/rule.ts'
import { sample } from './src/example.ts'

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--sample') {
  process.stdout.write(sample)
} else if (args.length === 0 || (args.length === 1 && args[0] === '--stdin')) {
  const contents = args.length ? readFileSync(0, 'utf8') : sample
  const fileBytes = Buffer.byteLength(contents)
  // Only the simple direct-file fixture is modeled. Never expand references.
  const unresolved = contents.includes('@')
  const result = evaluate(rule, {
    scope: 'instruction', agent: 'claude-code', subject: 'CLAUDE.md',
    facts: unresolved ? { fileBytes } : { fileBytes, startupBytes: fileBytes },
    gaps: unresolved ? { startupBytes: 'incomplete' } : {},
  })
  const snapshot = createHash('sha256').update(contents).digest('hex')
  console.log(JSON.stringify({
    kind: 'trimto.evidence.v1',
    synthetic: true, calibrated: false,
    assumption: 'One directly loaded UTF-8 file, no truncation. Any @ makes expansion uncertain.',
    snapshot,
    observations: [{ id: 'instruction-bloat@1/CLAUDE.md/' + snapshot, ...result }],
    unavailable: ['actualLoad', 'requestTokens', 'cost', 'taskOutcomes'],
  }, null, 2))
} else {
  console.error('Usage: node evidence-demo.mjs [--sample | --stdin]')
  process.exitCode = 1
}

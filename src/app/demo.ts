import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sample, candidate } from '../../rule-kit/src/example.ts'
import { audit, recheckText } from './audit.ts'

export function demo() {
  const root = mkdtempSync(join(tmpdir(), 'trimto-example-'))
  const path = 'CLAUDE.md'
  try {
    writeFileSync(join(root, path), sample)
    const baseline = audit(root, 8192)
    const comparison = recheckText(root, { fingerprint: baseline.fingerprint, path, text: candidate }, 8192)
    return {
      kind: 'trimto.demo.v1', synthetic: true,
      exampleNotes: {
        prewritten: true,
        audit: 'The same paragraph appears 60 times. Keep one copy and preserve the release, testing and migration requirements.',
        verification: 'The remaining instructions retain each distinct line in order. Test both routine edits and migrations before adoption.',
      },
      comparison,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

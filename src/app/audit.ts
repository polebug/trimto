import { discover } from '../adapters/claude/instructions.ts'
import { checkInstruction, instructionRule } from '../core/instructions.ts'
import { digest } from '../local/project.ts'

export function audit(directory: string, thresholdBytes?: number) {
  const rule = thresholdBytes === undefined ? null : instructionRule(thresholdBytes)
  const { instructions, gaps } = discover(directory)
  const files = instructions.map(file => {
    const assessment = rule && checkInstruction(rule, file.path, file.startupBytes)
    const state = assessment?.state ?? (file.startupBytes === null ? 'unknown' : 'unrated')
    return { ...file, state, assessment }
  })
  const complete = gaps.length === 0 && files.every(file => file.startupBytes !== null)
  const graphStartupBytes = complete ? files.reduce((sum, file) => sum + file.startupBytes!, 0) : null
  const evidence = {
    kind: 'trimto.audit.v1', agent: 'claude-code', scope: 'project-root-defaults',
    thresholdBytes: thresholdBytes ?? null, graphStartupBytes, files, gaps,
    unavailable: ['runtimeLoading', 'tokenUsage', 'cost', 'taskOutcomes'],
  }
  // A reproducible content fingerprint only. It conveys no authority over a project.
  return { ...evidence, fingerprint: digest(JSON.stringify(evidence)) }
}

export type Audit = ReturnType<typeof audit>

// Both directories are selected by the caller. Use one scanner and one
// threshold, then compare files by logical path rather than by content hash.
export function recheck(baseline: string, candidate: string, thresholdBytes?: number) {
  const before = audit(baseline, thresholdBytes)
  const after = audit(candidate, thresholdBytes)
  const paths = new Set([...before.files, ...after.files].map(file => file.path))
  const changes = []
  for (const path of paths) {
    const old = before.files.find(file => file.path === path)
    const next = after.files.find(file => file.path === path)
    if (old && next && old.hash && old.hash === next.hash && old.issue === next.issue) continue
    const change = !old ? 'added' : !next ? 'removed' :
      old.hash === null || next.hash === null ? 'unresolved' :
      old.hash === next.hash ? 'coverage' :
      old.normalizedHash === next.normalizedHash ? 'format-only' : 'modified'
    changes.push({
      path, change, before: old?.state ?? null, after: next?.state ?? null,
      deltaBytes: old?.startupBytes != null && next?.startupBytes != null
        ? next.startupBytes - old.startupBytes : null,
    })
  }
  const startupDelta = before.graphStartupBytes === null || after.graphStartupBytes === null
    ? null : after.graphStartupBytes - before.graphStartupBytes
  return { kind: 'trimto.recheck.v1', before, after, startupDelta, changes }
}

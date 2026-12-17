import { instructionRuleRef } from '../core/instructions.ts'
import type { Audit, recheck } from './audit.ts'

// Keep the original fingerprint so a preview can follow either audit format.
function snapshot({ fingerprint, graphStartupBytes, gaps, files }: Audit) {
  return {
    fingerprint, graphStartupBytes, gaps,
    files: files.map(({ path, source, fileBytes, startupBytes, state, issue, hash }) => ({
      path, source, fileBytes, startupBytes, state, issue, readable: hash !== null,
    })),
  }
}

// Both sides of a recheck use the same rule, threshold and scanner.
export function compact(report: Audit | ReturnType<typeof recheck>) {
  const { agent, scope, thresholdBytes, unavailable } = 'before' in report ? report.before : report
  const shared = {
    agent, scope, thresholdBytes, unavailable,
    rule: thresholdBytes === null ? null : instructionRuleRef,
  }
  if (!('before' in report)) return { kind: 'trimto.audit.compact.v1', ...shared, ...snapshot(report) }
  return {
    kind: 'trimto.recheck.compact.v1', ...shared,
    before: snapshot(report.before), after: snapshot(report.after),
    startupDelta: report.startupDelta, changes: report.changes,
  }
}

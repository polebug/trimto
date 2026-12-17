import { z } from 'zod'
import { audit, recheckText, CandidateError } from './audit.ts'
import { compact } from './compact.ts'
import { openArchive } from '../local/archive.ts'
import type { LocalResult } from '../runner/trial.ts'
import { projectRoot, readInstruction } from '../local/project.ts'

const id = z.string().regex(/^[a-f0-9]{64}$/)
const note = z.string().max(8192).transform(text => text.replaceAll('\r\n', '\n').trim())
  .pipe(z.string().min(1).regex(/^[^\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Co}\p{Cn}\u2028\u2029\uFE00-\uFE0D\u{E0100}-\u{E01EF}\uD800-\uDFFF]*$/u))
const edit = z.strictObject({ snapshotId: id, reportId: id, path: z.string().max(128), text: z.string().max(1048576) })
export const operations = {
  audit_summary: z.strictObject({}),
  get_evidence: z.strictObject({ snapshotId: id, path: z.string().max(128) }),
  submit_report: z.strictObject({ snapshotId: id, text: note }),
  propose_change: edit,
  propose_trial: z.strictObject({ candidateId: id }),
  get_result: z.strictObject({ candidateId: id, resultId: id.optional() }),
  submit_verification: z.strictObject({ candidateId: id, resultId: id.optional(), text: note }),
}

export function openSession(directory: string, store: string, threshold?: number) {
  const root = projectRoot(directory)
  const db = openArchive(root, store)

  function snapshot() {
    const report = audit(root, threshold)
    const snapshotId = db.save({ kind: 'snapshot', report })
    return { report, snapshotId }
  }

  function current(snapshotId: string) {
    const report = audit(root, threshold)
    const saved = z.object({ kind: z.literal('snapshot'), report: z.unknown() }).parse(db.read(snapshotId))
    if (JSON.stringify(saved.report) !== JSON.stringify(report)) throw new CandidateError('Stale snapshot. Check the threshold or repeat the audit.')
    return report
  }

  function check(input: z.infer<typeof edit>) {
    const { snapshotId, reportId, path, text } = input
    const report = operations.submit_report.parse(db.read(reportId))
    if (report.snapshotId !== snapshotId) throw new CandidateError('Report belongs to another snapshot.')
    const { fingerprint } = current(snapshotId)
    return recheckText(root, { fingerprint, path, text }, threshold)
  }

  function preview(candidateId: string) {
    const proposal = edit.parse(db.read(candidateId))
    return { proposal, facts: check(proposal) }
  }

  function trialInputs(candidateId: string) {
    const { proposal, facts } = preview(candidateId)
    const original = readInstruction(root, 'CLAUDE.md')
    if (proposal.path !== 'CLAUDE.md' || facts.before.files.length !== 1 || facts.before.graphStartupBytes === null ||
        facts.after.graphStartupBytes === null || !original || 'issue' in original ||
        original.hash !== facts.before.files[0]?.hash) {
      throw new CandidateError('Local comparisons require one resolved CLAUDE.md.')
    }
    const instructions = { baseline: original.text, candidate: proposal.text.replace(/^\uFEFF/, '') }
    if (Object.values(instructions).some(value => !value.trim() || Buffer.byteLength(value) > 16384) ||
        instructions.baseline === instructions.candidate) {
      throw new CandidateError('Expected distinct nonempty instructions up to 16 KiB each.')
    }
    return instructions
  }

  // Only the terminal runner has this method. No tool accepts a result payload.
  function record(localTrial: LocalResult): string {
    return db.save({ kind: 'local-trial', candidateId: localTrial.candidateId, localTrial })
  }

  function linked({ candidateId, resultId }: { candidateId: string, resultId?: string }) {
    if (!resultId) return {}
    const saved = z.object({
      kind: z.literal('local-trial'), candidateId: z.literal(candidateId),
      localTrial: z.looseObject({
        candidateId: z.literal(candidateId), mode: z.literal('explicit-local'), billing: z.literal('unavailable'),
        result: z.looseObject({ kind: z.literal('trimto.trial.v1') }),
      }),
    }).parse(db.read(resultId))
    // Only record() writes the local-trial envelope to this private, content-addressed archive.
    return { resultId, localTrial: saved.localTrial as LocalResult }
  }

  function call(name: string, input: unknown) {
    switch (name) {
      case 'audit_summary': {
        operations.audit_summary.parse(input)
        const { report, snapshotId } = snapshot()
        return { snapshotId, audit: compact(report) }
      }
      case 'get_evidence': {
        const { snapshotId, path } = operations.get_evidence.parse(input)
        const file = current(snapshotId).files.find(f => f.path === path)
        if (!file) throw new Error('Unknown subject')
        const { path: subject, source, state, fileBytes, startupBytes, issue, assessment } = file
        return { snapshotId, file: { path: subject, source, state, fileBytes, startupBytes, issue, assessment } }
      }
      case 'submit_report': {
        const report = operations.submit_report.parse(input)
        current(report.snapshotId)
        return { reportId: db.save(report), author: 'agent' }
      }
      case 'propose_change': {
        const proposal = edit.parse(input)
        const facts = check(proposal)
        return { candidateId: db.save(proposal), comparison: compact(facts) }
      }
      case 'propose_trial': {
        const { candidateId } = operations.propose_trial.parse(input)
        if (process.platform !== 'darwin') throw new CandidateError('Local trials require macOS.')
        trialInputs(candidateId)
        return { candidateId, mode: 'explicit-local', requires: ['trusted-terminal', 'task-pack', 'offline-model'] }
      }
      case 'get_result': {
        const { candidateId, resultId } = operations.get_result.parse(input)
        const { proposal, facts } = preview(candidateId)
        return { candidateId, snapshotId: proposal.snapshotId, reportId: proposal.reportId, comparison: compact(facts),
          ...linked({ candidateId, resultId }) }
      }
      case 'submit_verification': {
        const draft = operations.submit_verification.parse(input)
        preview(draft.candidateId)
        linked(draft)
        return { verificationId: db.save(draft), author: 'agent' }
      }
      default: throw new Error('Unknown operation')
    }
  }
  function exportReport(verificationId: string) {
    const draft = operations.submit_verification.parse(db.read(id.parse(verificationId)))
    const { proposal, facts } = preview(draft.candidateId)
    const report = operations.submit_report.parse(db.read(proposal.reportId))
    return {
      kind: 'trimto.report.v1', verificationId, candidateId: draft.candidateId,
      snapshotId: proposal.snapshotId, reportId: proposal.reportId,
      agentDrafts: { audit: report.text, verification: draft.text },
      facts: compact(facts), ...linked(draft),
    }
  }
  return { call, trialInputs, record, exportReport, close: db.close }
}

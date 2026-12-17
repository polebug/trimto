import type { openSession } from './session.ts'
import type { LocalResult } from '../runner/trial.ts'

type Report = ReturnType<ReturnType<typeof openSession>['exportReport']>

function totals(arm: 'baseline' | 'candidate', result: LocalResult['result']) {
  const { attempted, passed, nanoUsd, perPass } = result[arm]
  if (!attempted) return arm + '  no recorded attempts'
  const unit = result.verdict !== 'incomplete' && perPass ? perPass.nanoUsd + '/' + perPass.divisor : 'unknown'
  let inputs = 0n
  let outputs = 0n
  for (const run of result.attempts) {
    if (run.arm !== arm) continue
    if (!run.tokens) return arm + '  ' + passed + '/' + attempted + ' passed  incomplete usage  cost unknown'
    inputs += BigInt(run.tokens.input) + BigInt(run.tokens.read)
    outputs += BigInt(run.tokens.output)
  }
  return arm + '  ' + passed + '/' + attempted + ' passed  input incl. reads ' + inputs +
    '  output ' + outputs + '  total ' + (nanoUsd ?? 'unknown') + '  per pass ' + unit
}

// Only archived program values belong in the operator summary.
export function showSummary(report: Report) {
  const { verificationId, facts, localTrial, resultId } = report
  if (!('before' in facts)) throw new Error('Expected comparison')
  const lines = [
    'Claude Code · selected comparison only',
    'Verification  ' + verificationId,
    'Startup bytes  ' + (facts.before.graphStartupBytes ?? 'unknown') + ' → ' + (facts.after.graphStartupBytes ?? 'unknown'),
  ]
  if (!localTrial) {
    lines.push('Static only. Task quality and savings are unknown. Test before adoption.')
    return lines.join('\n')
  }

  const { result } = localTrial
  lines.push('Local result  ' + resultId, 'Preliminary verdict  ' + result.verdict)
  if (localTrial.requiredLineCount) lines.push('Required lines present in both versions  ' + localTrial.requiredLineCount)
  if (result.blocked.length) lines.push('Blocked losses  ' + result.blocked.join(', '))
  if (result.lost.length) lines.push('Lost passes  ' + result.lost.join(', '))
  if (result.gained.length) lines.push('New passes  ' + result.gained.join(', '))
  if (result.gaps.length) lines.push('Incomplete evidence  ' + result.gaps.join(', '))
  if (result.tradeoff) lines.push('More passes at higher cost per pass.')
  if (result.opposingCosts) lines.push('Total and per-pass costs moved in opposite directions.')
  if (result.referenceExceeded) lines.push('Reference budget exceeded.')
  lines.push('Illustrative nano-USD · observed attempts only · actual billing unknown',
    totals('baseline', result), totals('candidate', result))
  for (const run of result.attempts) {
    const outcome = run.failure ?? (!run.loaded || run.passed === null ? 'unknown' : run.passed ? 'pass' : 'fail')
    lines.push('  ' + run.id + '  ' + run.arm + '  ' + outcome)
  }
  lines.push('Explicit local instructions only. Cache state and model variation can affect results.',
    result.verdict === 'regressed' ? 'Keep the baseline. Investigate the regression.' :
      'Keep the baseline pending further testing. Check other runs and missing evidence.')
  if (lines.some(line => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line))) throw new Error('Invalid summary')
  return lines.join('\n')
}

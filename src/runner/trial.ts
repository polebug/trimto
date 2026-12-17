import { basename, dirname } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { z } from 'zod'
import { forecast } from '../core/budget.ts'
import { evaluateTrial, schedule, taskPack, type Attempt } from '../core/trial.ts'
import { openSession } from '../app/session.ts'
import { CandidateError } from '../app/audit.ts'
import { digest, projectRoot, readInstruction } from '../local/project.ts'
import { client, identity, withLocalClient, model, type Invoke } from './local.ts'

const rate = z.int().nonnegative()
const config = z.strictObject({
  suite: taskPack,
  referenceNanoUsd: z.strictObject({ input: rate, read: rate, output: rate }),
  stopAtNanoUsd: z.int().positive(),
})
type Config = z.infer<typeof config>
type Instructions = { baseline: string, candidate: string }

// Every launch uses local inference only. The forecast is a scheduling
// heuristic for the illustrative tariff, never a payment control.
export async function runPairs({ suite, referenceNanoUsd: price, stopAtNanoUsd }: Config,
  instructions: Instructions, invoke: Invoke) {
  const attempts: Attempt[] = []
  const previous: bigint[] = []
  let settled = 0n
  let stopped: string | undefined
  for (const { task, arm } of schedule(suite)) {
    const projection = forecast({ limit: BigInt(stopAtNanoUsd), settled, pending: 0n,
      previous, remainingArms: attempts.length % 2 ? 1 : 2 })
    if (projection.status === 'pause') {
      stopped = 'forecast-limit'
      break
    }
    try {
      const { answer, tokens } = await invoke(instructions[arm], task.prompt)
      const cost = BigInt(tokens.input) * BigInt(price.input) + BigInt(tokens.read) * BigInt(price.read) +
        BigInt(tokens.output) * BigInt(price.output)
      attempts.push({ id: task.id, arm, passed: answer === task.expected.trim(), loaded: true,
        tokens, nanoUsd: cost.toString() })
      previous.push(cost)
      settled += cost
    } catch (error) {
      const interrupted = error instanceof DOMException && error.name === 'AbortError'
      attempts.push({ id: task.id, arm, passed: null, loaded: false, tokens: null,
        nanoUsd: null, failure: interrupted ? 'interrupted' : 'unverified-local-run' })
      break
    }
  }
  return { ...evaluateTrial(suite, attempts, stopped), referenceExceeded: settled > BigInt(stopAtNanoUsd) }
}

function readConfig(path: string) {
  const file = readInstruction(projectRoot(dirname(path)), basename(path))
  if (!file || 'issue' in file) throw new CandidateError('Cannot read the task pack.')
  return config.parse(JSON.parse(file.text))
}

export function prepare(root: string, session: ReturnType<typeof openSession>, candidateId: string, tasks: string) {
  const { proposal, facts } = session.preview(candidateId)
  const original = readInstruction(projectRoot(root), 'CLAUDE.md')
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
  return { candidateId, client, model, mode: 'explicit-local' as const, instructions, tasks: readConfig(tasks) }
}

export async function trial(project: string, options: {
  store: string, threshold?: number, candidate: string, tasks: string,
}) {
  if (!process.stdin.isTTY || !process.stderr.isTTY || process.platform !== 'darwin') {
    throw new CandidateError('Local trials require a macOS terminal.')
  }
  const root = projectRoot(project)
  const session = openSession(root, options.store, options.threshold)
  try {
    const plan = { ...prepare(root, session, options.candidate, options.tasks), ...await identity() }
    const planId = digest(JSON.stringify(plan))
    const preview = JSON.stringify(plan, null, 2).replace(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu,
      char => char === '\n' ? char : '<U+' + char.codePointAt(0)!.toString(16) + '>')
    console.error('Local Claude Code → trusted Ollama on 127.0.0.1:42482. Tools off. Reference costs only.')
    console.error(preview)
    const terminal = createInterface({ input: process.stdin, output: process.stderr })
    try {
      const phrase = 'run ' + planId.slice(0, 12)
      const answer = await terminal.question('Type "' + phrase + '" to run this comparison locally: ')
      if (answer !== phrase) throw new CandidateError('Cancelled before launch.')
    } finally {
      terminal.close()
    }
    const result = await withLocalClient(invoke => runPairs(plan.tasks, plan.instructions, async (text, prompt) => {
      const check = await identity()
      if (plan.modelDigest !== check.modelDigest || plan.clientDigest !== check.clientDigest) throw new Error('Changed setup')
      return invoke(text, prompt)
    }))
    return { planId, candidateId: plan.candidateId, model, mode: plan.mode,
      clientDigest: plan.clientDigest, modelDigest: plan.modelDigest, billing: 'unavailable',
      referenceNanoUsd: plan.tasks.referenceNanoUsd, stopAtNanoUsd: plan.tasks.stopAtNanoUsd, result }
  } finally {
    session.close()
  }
}

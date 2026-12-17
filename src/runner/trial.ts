import { randomUUID } from 'node:crypto'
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
const line = z.string().min(1).max(4096).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uD800-\uDFFF]+$/u).refine(s => !!s.trim())
const config = z.strictObject({
  requiredLines: z.array(line).min(1).max(32).refine(rows => new Set(rows).size === rows.length).optional(),
  suite: taskPack,
  referenceNanoUsd: z.strictObject({ input: rate, read: rate, output: rate }),
  stopAtNanoUsd: z.int().positive(),
})
type Config = z.infer<typeof config>
type Instructions = { baseline: string, candidate: string }

// Every launch uses local inference only. The forecast is a scheduling
// heuristic for the illustrative tariff, never a payment control.
export async function runPairs({ suite, referenceNanoUsd: price, stopAtNanoUsd }: Config,
  instructions: Instructions, invoke: Invoke,
  checkpoint?: (partial: ReturnType<typeof evaluateTrial> & { referenceExceeded: boolean }) => void) {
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
    checkpoint?.({ ...evaluateTrial(suite, attempts, 'in-progress'), referenceExceeded: settled > BigInt(stopAtNanoUsd) })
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
  try {
    return config.parse(JSON.parse(file.text))
  } catch {
    throw new CandidateError('Check the task pack format, required lines, tasks and rates.')
  }
}

export function prepare(session: ReturnType<typeof openSession>, candidateId: string, tasks: string) {
  const instructions = session.trialInputs(candidateId)
  const pack = readConfig(tasks)
  if (pack.requiredLines) {
    for (const arm of ['baseline', 'candidate'] as const) {
      const lines = new Set(instructions[arm].split(/\r\n?|\n/))
      const missing = pack.requiredLines.findIndex(line => !lines.has(line))
      if (missing >= 0) throw new CandidateError('Missing required line ' + (missing + 1) + ' in ' + arm + '.')
    }
  }
  return { candidateId, client, model, mode: 'explicit-local' as const, instructions, tasks: pack }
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
    const plan = { nonce: randomUUID(), ...prepare(session, options.candidate, options.tasks), ...await identity() }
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
    const context = {
      planId, candidateId: plan.candidateId, model, mode: plan.mode, billing: 'unavailable' as const,
      clientDigest: plan.clientDigest, modelDigest: plan.modelDigest,
      referenceNanoUsd: plan.tasks.referenceNanoUsd, stopAtNanoUsd: plan.tasks.stopAtNanoUsd,
      requiredLineCount: plan.tasks.requiredLines?.length ?? 0,
      maxPassLoss: plan.tasks.suite.maxPassLoss,
      policy: plan.tasks.suite.tasks.map(({ id, allowLoss }) => ({ id, allowLoss })),
    }
    const result = await withLocalClient(invoke => runPairs(plan.tasks, plan.instructions, async (text, prompt) => {
      const check = await identity()
      if (plan.modelDigest !== check.modelDigest || plan.clientDigest !== check.clientDigest) throw new Error('Changed setup')
      return invoke(text, prompt)
    }, partial => {
      const checkpoint = session.record({ ...context, result: partial })
      console.error('Incomplete checkpoint ' + checkpoint)
    }))
    const facts = { ...context, result }
    return { resultId: session.record(facts), ...facts }
  } finally {
    session.close()
  }
}

export type LocalResult = {
  candidateId: string
  planId: string
  model: string
  mode: 'explicit-local'
  billing: 'unavailable'
  clientDigest: string
  modelDigest: string
  referenceNanoUsd: Config['referenceNanoUsd']
  stopAtNanoUsd: number
  requiredLineCount?: number
  maxPassLoss: number
  policy: { id: string, allowLoss: boolean }[]
  result: Awaited<ReturnType<typeof runPairs>>
}

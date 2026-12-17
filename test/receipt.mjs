import { taskPack } from '../dist/src/core/trial.js'
import { runPairs } from '../dist/src/runner/trial.js'

export function exampleReceipt(candidateId, result) {
  return {
    candidateId, result, planId: 'a'.repeat(64), clientDigest: 'b'.repeat(64), modelDigest: 'c'.repeat(64),
    model: 'local-example', mode: 'explicit-local', billing: 'unavailable',
    referenceNanoUsd: { input: 10, read: 1, output: 20 }, stopAtNanoUsd: 1000, maxPassLoss: 0,
    policy: [{ id: 'label', allowLoss: false }, { id: 'second', allowLoss: false }],
  }
}

export async function exampleTrial(candidateId) {
  const header = exampleReceipt(candidateId)
  const suite = taskPack.parse({ tasks: header.policy.map(task => ({ ...task, prompt: 'label?', expected: 'ok' })) })
  const result = await runPairs({ ...header, suite }, { baseline: 'old', candidate: 'short' },
    async () => ({ answer: 'ok', tokens: { input: 1, read: 0, output: 1 } }))
  return { ...header, result }
}

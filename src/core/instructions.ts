import { definition } from '../../rule-kit/rules/instruction-bloat/rule.ts'
import { evaluate, threshold } from '../../rule-kit/src/rule.ts'

export const instructionRuleRef = { id: definition.id, revision: definition.revision } as const

export function instructionRule(atLeast: number) {
  return threshold({
    ...definition, atLeast,
    authors: ['TrimTo'],
    reason: 'This file reaches the selected review threshold.',
  })
}

export function checkInstruction(rule: ReturnType<typeof instructionRule>, path: string, bytes: number | null) {
  return evaluate(rule, {
    scope: 'instruction', agent: 'claude-code', subject: path,
    facts: { startupBytes: bytes }, gaps: bytes === null ? { startupBytes: 'incomplete' } : {},
  })!
}

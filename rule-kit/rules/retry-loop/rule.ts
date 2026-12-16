import { defineRule } from '../../src/rule.ts'

// One synthetic observation represents one retry sequence.
export default defineRule({
  id: 'retry-loop',
  revision: 1,
  authors: ['TrimTo examples'],
  title: 'Repeated failure without progress',
  scope: 'retry',
  requires: ['consecutiveFailures', 'madeProgress', 'expectedPolling'],
  onMatch: 'suspected',
  matches: ({ consecutiveFailures, madeProgress, expectedPolling }) =>
    consecutiveFailures >= 3 && !madeProgress && !expectedPolling,
  reason: 'The same operation failed at least three times without progress or expected polling.',
  advice: 'Check the first error and command arguments before repeating the operation.',
  followUp: {
    preserve: 'Keep legitimate polling, failure reporting, and the original acceptance checks.',
    verify: 'Repeat the failing task and an expected polling case. Compare outcomes and retry counts.',
  },
})

import { threshold } from '../../src/rule.ts'

// Synthetic boundary for the tutorial. Calibrate separately on held-out repositories.
export default threshold({
  id: 'instruction-bloat',
  revision: 1,
  authors: ['TrimTo examples'],
  title: 'Large startup instruction file',
  scope: 'instruction',
  metric: 'startupBytes',
  atLeast: 8192,
  reason: 'One file reaches the example startup byte threshold.',
  advice: 'Review repeated guidance. Keep mandatory checks and test any proposed edit on the same tasks.',
  followUp: {
    preserve: 'Keep permissions, required tests, and entry points for rare workflows.',
    verify: 'Recheck startup bytes with the same rule revision. Test an ordinary edit and a workflow that relies on the affected instructions.',
  },
})

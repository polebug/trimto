const header = [
  '# Sample repository',
  '',
  'Never publish or deploy without explicit approval.',
  'Run the existing unit tests before submitting a change.',
  'For schema migrations, consult docs/migrations.md before editing a migration.',
  '',
].join('\n')
const repeated = 'Keep changes focused. Read the affected module before editing it. Run the smallest relevant test first and include any failing test names in your summary.\n'
export const sample = header + repeated.repeat(60)
export const candidate = header + repeated

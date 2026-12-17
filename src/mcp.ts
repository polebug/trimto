import { version } from './version.ts'
import { Readable } from 'node:stream'
import { isAbsolute } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { openSession, operations } from './app/session.ts'
import { CandidateError } from './app/audit.ts'

const descriptions: Record<keyof typeof operations, string> = {
  audit_summary: 'Start here. Save static Claude Code instruction evidence for the configured project.',
  get_evidence: 'Inspect one listed path by snapshotId. No source text is returned.',
  submit_report: 'After delivering the initial audit to the user, record your unverified report text.',
  propose_change: 'Preview a complete replacement for one listed path after submitting your report. Does not edit the project.',
  propose_trial: 'Check a candidate for local testing. The user must separately choose tasks and confirm in a terminal.',
  get_result: 'Retrieve static facts and optionally a terminal-recorded local result by resultId.',
  submit_verification: 'Record a separate unverified verification note for a candidate.',
}

// The SDK decodes with replacement characters. Reject damaged UTF-8 before
// it can silently change a proposal or agent report.
async function* validInput() {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const chunk of process.stdin) {
    decoder.decode(chunk, { stream: true })
    yield chunk
  }
  decoder.decode()
}

export async function serve(project: string, store: string, threshold?: number) {
  if (!isAbsolute(project) || !isAbsolute(store)) throw new CandidateError('Use absolute project and store paths.')
  const session = openSession(project, store, threshold)
  const server = new Server({ name: 'trimto', version }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.entries(operations)
      .filter(([name]) => name !== 'propose_trial' || process.platform === 'darwin')
      .map(([name, schema]) => ({
        name, description: descriptions[name as keyof typeof operations],
        inputSchema: { ...z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }), type: 'object' as const },
      })),
  }))
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    try {
      const facts = session.call(params.name, params.arguments ?? {})
      return { content: [{ type: 'text', text: JSON.stringify(facts) }] }
    } catch (error) {
      const text = (error as { errcode?: number })?.errcode === 13 ? 'Archive full. Choose a new private store.' :
        error instanceof CandidateError ? error.message :
        'Rejected. Check references, fields and lengths. Use plain text without control or invisible formatting characters.'
      return { isError: true, content: [{ type: 'text', text }] }
    }
  })
  const input = Readable.from(validInput(), { objectMode: false })
  server.onclose = () => {
    input.removeListener('close', close)
    process.stdin.destroy()
    input.destroy()
    session.close()
  }
  function close() { void server.close() }
  function fail() {
    process.exitCode = 1
    close()
  }
  server.onerror = fail
  process.stdout.once('error', fail)
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  input.once('close', close)
  await server.connect(new StdioServerTransport(input, process.stdout, { maxBufferSize: 8 * 1024 * 1024 }))
}

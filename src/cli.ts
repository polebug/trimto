#!/usr/bin/env node
import { Command, InvalidArgumentError } from 'commander'
import { basename, dirname } from 'node:path'
import { priceTable } from './core/prices.ts'
import { projectRoot, readInstruction } from './local/project.ts'
import { audit, CandidateError, recheck, recheckText, type Audit } from './app/audit.ts'
import { version } from './version.ts'
import { compact } from './app/compact.ts'
import type { summarizeRequests } from './adapters/claude/usage.ts'

function bytes(n: number | null) {
  return n === null ? 'unknown' : n + ' B'
}

function showAudit(report: Audit) {
  const lines = [
    'Claude Code · project root · static estimate',
    'Startup instructions  ' + bytes(report.graphStartupBytes),
  ]
  for (const file of report.files) {
    lines.push('  ' + file.state.padEnd(10) + ' ' + file.path + '  ' + bytes(file.startupBytes) +
      (file.source === 'fallback' ? '  (fallback)' : '') +
      (file.issue ? '  ' + file.issue + '  file size ' + bytes(file.fileBytes) : ''))
  }
  for (const gap of report.gaps) lines.push('  unknown     ' + gap)
  lines.push('Codex and agy are in development. This scan only checks Claude Code project instructions.')
  if (!report.files.length) {
    lines.push('No root instructions to measure. Check the launch directory or try the sample report with trimto demo.')
  } else if (!report.thresholdBytes) lines.push('Set --threshold <bytes> to flag files for review.')
  if (report.files.some(file => file.state === 'suspected')) {
    lines.push('Review repeated instructions. Preserve required checks and test affected workflows.')
  }
  lines.push('Actual loading, tokens, cost and task outcomes are unknown.')
  return lines.join('\n')
}

function showRecheck(result: ReturnType<typeof recheck>) {
  const { before, after, changes, startupDelta } = result
  const lines = [
    'Claude Code · project root · static comparison',
    'Startup instructions  ' + bytes(before.graphStartupBytes) + ' → ' + bytes(after.graphStartupBytes),
    'Change  ' + (startupDelta && startupDelta > 0 ? '+' : '') + bytes(startupDelta),
  ]
  for (const side of ['before', 'after'] as const) {
    for (const gap of result[side].gaps) lines.push('  ' + side + '  ' + gap)
    for (const file of result[side].files) {
      if (file.issue) lines.push('  ' + side + '  ' + file.path + '  ' + file.issue)
    }
  }
  for (const change of changes) {
    lines.push('  ' + change.change + '  ' + change.path + '  ' +
      (change.before ?? 'absent') + ' → ' + (change.after ?? 'absent') +
      (change.deltaBytes === null ? '' : '  ' + bytes(change.deltaBytes)))
  }
  if (!changes.length && startupDelta !== null) lines.push('No changes in the selected files.')
  lines.push('Task quality and cost savings are unverified.')
  return lines.join('\n')
}

function showUsage(report: ReturnType<typeof summarizeRequests>) {
  const counts = report.observed
  const value = report.tokenEstimate.nanoUsd?.padStart(10, '0')
  return [
    'Claude Code · supplied request events only',
    'Observed requests  ' + report.requests + '  repeated rows  ' + report.repeatedRows,
    'Invalid rows  ' + report.invalidRows + '  conflicting IDs  ' + report.conflicts +
      '  interrupted requests  ' + report.interrupted,
    'Input tokens  ' + (counts?.inputTokens ?? 'unknown') +
      '  cache reads  ' + (counts?.cacheReadTokens ?? 'unknown') +
      '  cache writes  ' + (counts?.cacheWriteTokens ?? 'unknown'),
    'Output tokens  ' + (counts?.outputTokens ?? 'unknown'),
    'Client estimate (USD millionths)  ' + (report.clientEstimateUsdMicros ?? 'unknown'),
    'Token estimate (USD)  ' + (value ? value.slice(0, -9) + '.' + value.slice(-9) : 'unknown  ' + report.tokenEstimate.gaps.join(', ')),
    'Rates  ' + report.tokenEstimate.table,
    'Partial and interrupted records may be incomplete. Actual billing is unknown.',
  ].join('\n')
}

function threshold(text: string) {
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new InvalidArgumentError('Use a positive integer byte count.')
  }
  return Number(text)
}

async function stdin() {
  if (process.stdin.isTTY) throw new Error('Expected piped input')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 8 * 1024 * 1024) throw new RangeError('The input limit is 8 MiB')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

async function readCandidate() {
  try {
    return JSON.parse(await stdin())
  } catch (error) {
    if (error instanceof RangeError) throw error
    throw new CandidateError('Supply a UTF-8 JSON replacement on stdin.')
  }
}

const program = new Command().name('trimto').version(version).description('Inspect local coding-agent evidence')
function command(name: string, description: string) {
  return program.command(name).description(description).option('--json', 'emit structured evidence')
}
function inspection(name: string, description: string) {
  return command(name, description)
    .option('--threshold <bytes>', 'flag files at or above this many startup bytes', threshold)
    .option('--compact', 'emit compact JSON with file states and coverage (overrides --json)')
}

function print(report: Audit | ReturnType<typeof recheck>, options: { compact?: boolean, json?: boolean }) {
  if (options.compact) console.log(JSON.stringify(compact(report)))
  else if (options.json) console.log(JSON.stringify(report))
  else console.log('before' in report ? showRecheck(report) : showAudit(report))
}

command('demo', 'Try an offline audit and preview on synthetic instructions')
  .action(async options => {
    const { demo } = await import('./app/demo.ts')
    const report = demo()
    if (options.json) console.log(JSON.stringify(report))
    else console.log([
      'Synthetic project · example threshold 8192 B',
      showAudit(report.comparison.before), 'Prewritten example report\n' + report.exampleNotes.audit,
      showRecheck(report.comparison), 'Prewritten example verification note\n' + report.exampleNotes.verification,
    ].join('\n\n'))
  })

inspection('audit [project]', 'Inspect Claude Code instructions at one launch root')
  .action((project = '.', opts) => {
    print(audit(project, opts.threshold), opts)
  })

inspection('recheck <baseline> <candidate>', 'Compare directories or use - for a JSON replacement on stdin')
  .action(async (baseline, candidate, opts) => {
    const result = candidate === '-'
      ? recheckText(baseline, await readCandidate(), opts.threshold)
      : recheck(baseline, candidate, opts.threshold)
    print(result, opts)
  })

program.command('trial <project>')
  .description('Compare explicit instructions on a trusted local model from a macOS terminal')
  .requiredOption('--store <directory>', 'private session store')
  .requiredOption('--candidate <id>', 'previewed candidate ID')
  .requiredOption('--tasks <file>', 'local JSON task pack with illustrative rates')
  .option('--threshold <bytes>', 'same threshold as the session', threshold)
  .action(async (project, options) => {
    const { trial } = await import('./runner/trial.ts')
    try {
      const outcome = await trial(project, options)
      console.log(JSON.stringify(outcome))
      if (outcome.result.attempts.some(a => a.failure === 'interrupted')) process.exitCode = 130
    } catch (error) {
      if (error instanceof CandidateError) throw error
      if ((error as { errcode?: number })?.errcode === 13) throw new CandidateError('Cannot save trial. Archive or disk full.')
      throw new CandidateError('Cannot prepare the local comparison. Check the project, candidate, tasks and offline model.')
    }
  })

program.command('mcp <project>')
  .description('Serve local audit and proposal tools over MCP stdio')
  .requiredOption('--store <directory>', 'private directory outside the project')
  .option('--threshold <bytes>', 'same threshold for all requests', threshold)
  .action(async (project, options) => {
    const { serve } = await import('./mcp.ts')
    await serve(project, options.store, options.threshold)
  })

program.command('session <project>')
  .description('Run one JSON audit session request on stdin or export an agent report')
  .requiredOption('--store <directory>', 'private directory outside the project')
  .option('--threshold <bytes>', 'same threshold for all requests', threshold)
  .option('--export <verificationId>', 'export the report for a current baseline')
  .option('--summary', 'with --export, print program evidence without agent prose')
  .action(async (project, options) => {
    if (options.summary && options.export === undefined) throw new CandidateError('Use --summary with --export <verificationId>.')
    const { openSession } = await import('./app/session.ts')
    try {
      const session = openSession(project, options.store, options.threshold)
      try {
        if (options.export !== undefined) {
          const report = session.exportReport(options.export)
          if (options.summary) {
            const { showSummary } = await import('./app/summary.ts')
            console.log(showSummary(report))
          } else console.log(JSON.stringify(report))
          return
        }
        const request = JSON.parse(await stdin())
        console.log(JSON.stringify(session.call(request.name, request.arguments)))
      } finally {
        session.close()
      }
    } catch (error) {
      if (error instanceof CandidateError) throw error
      if ((error as { errcode?: number })?.errcode === 13) throw new CandidateError('Archive full. Choose a new private store.')
      throw new CandidateError('Check the session request, project, store permissions and references.')
    }
  })

function readPrices(path: string) {
  try {
    const file = readInstruction(projectRoot(dirname(path)), basename(path))
    if (file && 'text' in file) return priceTable.parse(JSON.parse(file.text))
  } catch { /* Never print the table or path. */ }
  throw new RangeError('Supply a valid local token price table.')
}

command('usage', 'Read Claude Code request JSONL on stdin (8 MiB max)')
  .option('--otlp', 'read OTLP JSON logs, one export envelope per line')
  .option('--rates <file>', 'replace the bundled token prices with a local JSON table')
  .action(async opts => {
    const { summarizeRequests } = await import('./adapters/claude/usage.ts')
    const prices = opts.rates === undefined ? undefined : readPrices(opts.rates)
    const result = summarizeRequests(await stdin(), prices, opts.otlp)
    console.log(opts.json ? JSON.stringify(result) : showUsage(result))
  })

try {
  await program.parseAsync()
} catch (error) {
  const commandName = process.argv[2]
  console.error('trimto: ' + (error instanceof CandidateError || error instanceof RangeError ? error.message
    : commandName === 'demo' ? 'Cannot run the demo. Check temporary directory permissions and free space.'
    : commandName === 'usage' ? 'Could not read request records. Supply UTF-8 JSONL on stdin.'
    : 'Cannot inspect the selected directory. Check the path and access permissions.'))
  process.exitCode = 1
}

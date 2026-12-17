import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { possibleImport } from './imports.ts'
import { decodeInstruction, digest, projectRoot, readInstruction, type Source } from '../../local/project.ts'

export type Instruction = {
  path: string
  source: 'project' | 'fallback'
  fileBytes: number | null
  startupBytes: number | null
  hash: string | null
  normalizedHash: string | null
  issue?: 'possible-import' | 'ambiguous-entry' | Extract<Source, { issue: string }>['issue']
}

function describe(file: Source, source: Instruction['source'], ambiguous: boolean): Instruction {
  const path = file.path
  if ('issue' in file) {
    return { path, source, fileBytes: null, startupBytes: null, hash: null, normalizedHash: null, issue: file.issue }
  }
  const issue = ambiguous ? 'ambiguous-entry' : possibleImport(file.text) ? 'possible-import' : undefined
  return {
    path, source, fileBytes: file.bytes, startupBytes: issue ? null : Buffer.byteLength(file.text),
    hash: file.hash, normalizedHash: digest(file.text.replace(/\r\n?/g, '\n')),
    ...(issue && { issue }),
  }
}

// Reuse discovery's choice of entry, but recompute all content-dependent fields.
export function replaceText(entry: Instruction, text: string) {
  const file = decodeInstruction(entry.path, Buffer.from(text))
  if ('issue' in file) return
  return describe(file, entry.source, entry.issue === 'ambiguous-entry')
}

// A bounded projection of the default project instructions at one launch root.
// No user settings, parent directories, plugins or repository code are loaded.
export function discover(directory: string) {
  const root = projectRoot(directory)
  const read = (names: string[]) => names.map(name => readInstruction(root, name))
    .filter((file): file is Source => file !== undefined)
  const files = read(['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'])
  const fallback = files.length === 0
  const selected = fallback ? read(['AGENTS.md', '.claude/AGENTS.md']) : files
  const both = !fallback && files.some(f => f.path === 'CLAUDE.md') &&
    files.some(f => f.path === '.claude/CLAUDE.md')
  const instructions = selected.map(file => describe(file, fallback ? 'fallback' : 'project',
    both && file.path !== 'CLAUDE.local.md'))
  const gaps: string[] = []
  try {
    const config = lstatSync(join(root, '.claude'), { throwIfNoEntry: false })
    if (config?.isDirectory() && lstatSync(join(root, '.claude', 'rules'), { throwIfNoEntry: false })) {
      gaps.push('unresolved-rules-directory')
    }
  } catch {
    gaps.push('unreadable-rules-directory')
  }
  if (!instructions.length) gaps.push('no-root-instructions')
  return { instructions, gaps }
}

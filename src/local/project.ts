import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

const maxBytes = 1024 * 1024

export type Source =
  | { path: string, text: string, bytes: number, hash: string }
  | { path: string, issue: 'unsafe-source' | 'unreadable' | 'invalid-text' | 'too-large' | 'changed' }

export function digest(content: Uint8Array | string) {
  return createHash('sha256').update(content).digest('hex')
}

export function projectRoot(path: string) {
  const root = realpathSync.native(path)
  if (!lstatSync(root).isDirectory()) throw new Error('Expected a directory')
  return root
}

// A replacement must pass the same byte limit and UTF-8 checks as a disk file.
export function decodeInstruction(path: string, data: Buffer): Source {
  if (data.length > maxBytes) return { path, issue: 'too-large' }
  if (data.includes(0)) return { path, issue: 'invalid-text' }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    return { path, text, bytes: data.length, hash: digest(data) }
  } catch {
    return { path, issue: 'invalid-text' }
  }
}

// Only the adapter supplies relative names. Refuse special files before opening
// them and compare the opened file to the inspected one before reading bytes.
export function readInstruction(root: string, path: string): Source | undefined {
  const parts = path.split('/')
  if (parts.some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..')) {
    return { path, issue: 'unsafe-source' }
  }
  try {
    let parent = root
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part)
      const directory = lstatSync(parent, { throwIfNoEntry: false })
      if (!directory) return
      if (!directory.isDirectory()) return { path, issue: 'unsafe-source' }
    }
    const location = join(root, path)
    const file = lstatSync(location, { throwIfNoEntry: false })
    if (!file) return
    if (!file.isFile() || file.nlink !== 1 || realpathSync(location) !== location) {
      return { path, issue: 'unsafe-source' }
    }
    if (file.size > maxBytes) return { path, issue: 'too-large' }

    const fd = openSync(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile() || opened.ino !== file.ino || opened.dev !== file.dev ||
          opened.nlink !== 1 || opened.ctimeMs !== file.ctimeMs || opened.size !== file.size) {
        return { path, issue: 'changed' }
      }
      const data = Buffer.alloc(file.size)
      let offset = 0
      while (offset < data.length) {
        const count = readSync(fd, data, offset, data.length - offset, null)
        if (!count) return { path, issue: 'changed' }
        offset += count
      }
      const after = fstatSync(fd)
      if (after.ctimeMs !== opened.ctimeMs || after.size !== data.length) return { path, issue: 'changed' }
      return decodeInstruction(path, data)
    } finally {
      closeSync(fd)
    }
  } catch {
    return { path, issue: 'unreadable' }
  }
}

import { DatabaseSync } from 'node:sqlite'
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { digest } from './project.ts'

function inside(root: string, path: string) {
  const base = lstatSync(root, { bigint: true })
  for (;;) {
    const entry = lstatSync(path, { bigint: true })
    if (entry.dev === base.dev && entry.ino === base.ino) return true
    const parent = dirname(path)
    if (parent === path) return false
    path = parent
  }
}

// The host supplies a private, trusted directory. Content addressing detects
// accidental damage. It does not authenticate data from another OS identity.
export function openArchive(root: string, directory: string) {
  if (!directory.trim()) throw new Error('Missing store')
  const path = resolve(directory)
  const parent = realpathSync.native(dirname(path))
  const target = join(parent, basename(path))
  if (inside(root, parent)) throw new Error('Overlapping paths')
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const state = lstatSync(path)
  if (!state.isDirectory() || state.uid !== process.getuid?.() || (state.mode & 0o077)) {
    throw new Error('Expected a private state directory')
  }
  if (inside(target, root)) throw new Error('Overlapping paths')
  const scope = digest(JSON.stringify(['trimto.local.v1', 'claude-code', root]))
  const file = join(target, scope + '.sqlite')
  for (const suffix of ['', '-journal', '-shm', '-wal']) {
    const f = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (f && (!f.isFile() || f.nlink !== 1 || f.uid !== state.uid)) throw new Error('Unsafe archive')
  }
  const db = new DatabaseSync(file)
  try {
    chmodSync(file, 0o600)
    db.exec(`PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000; PRAGMA max_page_count=16384;
      CREATE TABLE IF NOT EXISTS objects(id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT`)
    const insert = db.prepare('INSERT OR IGNORE INTO objects VALUES (?, ?)')
    const query = db.prepare('SELECT body FROM objects WHERE id = ?')
    const key = (body: string) => digest(scope + body)
    return {
      save(value: unknown) {
        const body = JSON.stringify(value)
        const id = key(body)
        insert.run(id, body)
        if (query.get(id)?.body !== body) throw new Error('Corrupt archive')
        return id
      },
      read(id: string) {
        const body = query.get(id)?.body
        if (typeof body !== 'string' || key(body) !== id) throw new Error('Unknown reference')
        return JSON.parse(body) as unknown
      },
      close: () => db.close(),
    }
  } catch (error) {
    db.close()
    throw error
  }
}

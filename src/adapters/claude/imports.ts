import { parser } from '@lezer/markdown'

// Recognize a narrow subset of standalone contact addresses. Keep offsets
// identical to the Markdown input, even with non-ASCII text before an address.
const email = /(?:^|[\s<(])([a-z0-9._+-]{1,64})@([a-z0-9.-]{1,253}\.[a-z]{2,63})(?=$|[\s>,;!?)]|\.(?:\s|$))/gi
const localPart = /^[a-z0-9]+(?:[._+-][a-z0-9]+)*$/i
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

function maskContact(match: string, user: string, host: string) {
  if (!localPart.test(user) || host.length > 253 || !host.split('.').every(label => domainLabel.test(label))) return match
  return match.replace('@', ' ')
}

export function possibleImport(text: string): boolean {
  if (!text.includes('@')) return false
  if (Buffer.byteLength(text) > 64 * 1024) return true
  const markdown = text.replace(/\r\n?/g, '\n')
  const masked = markdown.replace(email, maskContact)
  let at = masked.indexOf('@')
  if (at < 0 || !/[`~]/.test(markdown)) return at >= 0

  // Skip only unambiguous, top-level code ranges in source order. The first
  // uncovered @ keeps the estimate unknown. Never resolve a project-supplied path.
  try {
    const doc = parser.parse(markdown).topNode
    for (let block = doc.firstChild; block && at >= 0; block = block.nextSibling) {
      if (at < block.from) return true
      if (at >= block.to) continue
      if (block.name === 'FencedCode' && block.lastChild?.name === 'CodeMark') {
        const body = block.getChild('CodeText')
        if (!body || at < body.from || /^[ \t]*(?:`{3}|~{3})/m.test(markdown.slice(body.from, body.to))) return true
        at = masked.indexOf('@', body.to)
      } else if (block.name === 'Paragraph' && !markdown.slice(block.from, block.to).includes('|')) {
        for (const code of block.getChildren('InlineCode')) {
          if (at < code.from) break
          if (at >= code.to) continue
          if (markdown.slice(code.from, code.to).includes('\n')) return true
          at = masked.indexOf('@', code.to)
        }
      }
    }
    return at >= 0
  } catch {
    return true
  }
}

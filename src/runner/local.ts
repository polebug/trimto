import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

export const model = 'qwen3:4b-instruct-2507-q4_K_M'
export const client = '/opt/homebrew/bin/claude'
const count = z.int().nonnegative()
const completion = z.object({
  result: z.string(), is_error: z.literal(false), num_turns: z.literal(1), stop_reason: z.literal('end_turn'),
  usage: z.object({
    input_tokens: count, output_tokens: count, cache_read_input_tokens: count,
    cache_creation_input_tokens: z.literal(0),
  }),
})

// Use direct IPv4 loopback sockets. Never follow proxies or redirects.
function loopback(path: string, signal: AbortSignal, body?: string) {
  return new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: 42482, agent: false, signal, path, method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    }, resolve)
    req.on('error', reject)
    req.end(body)
  })
}

export async function identity() {
  const response = await loopback('/api/tags', AbortSignal.timeout(5000))
  if (response.statusCode !== 200) throw new Error('Model inventory unavailable')
  response.setEncoding('utf8')
  let body = ''
  for await (const part of response) {
    body += part
    if (body.length > 1024 * 1024) throw new Error('Unexpected model list')
  }
  const entry = z.object({ name: z.string(), digest: z.string() })
  const { models } = z.object({ models: z.array(entry) }).parse(JSON.parse(body))
  const found = models.find(item => item.name === model)
  if (!found || !/^[a-f0-9]{64}$/.test(found.digest)) throw new Error('Missing local model')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(client)) hash.update(chunk)
  return { modelDigest: found.digest, clientDigest: hash.digest('hex') }
}

// Accept one tool-free request, with the approved instructions at the end
// of the actual system message. Only the local model receives these bytes.
export type Invoke = (text: string, prompt: string) => Promise<{
  answer: string, tokens: { input: number, read: number, output: number }
}>

export async function withLocalClient<T>(run: (invoke: Invoke) => Promise<T>) {
  if (process.platform !== 'darwin') throw new Error('Unsupported platform')
  const area = realpathSync.native(mkdtempSync(join(tmpdir(), 'trimto-local-')))
  const interrupted = new AbortController()
  const stop = () => interrupted.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    return await run(async (text, prompt) => {
      try {
        return await localAttempt(join(area, 'task'), text, prompt, interrupted.signal)
      } catch (error) {
        if (interrupted.signal.aborted) throw new DOMException('Stopped', 'AbortError')
        throw error
      }
    })
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    rmSync(area, { recursive: true, force: true })
  }
}

export function matchesRequest(body: string, text: string, prompt: string) {
  const data = JSON.parse(body)
  const system = data.system?.map((part: { text: string }) => part.text).join('\n')
  return data.model === model && !data.tools?.length && data.messages?.length === 1 &&
    data.messages[0].role === 'user' && data.messages[0].content?.length === 1 &&
    data.messages[0].content[0]?.text === prompt && !!system?.endsWith('\n\n' + text) &&
    system.indexOf('\n\n' + text) === system.length - text.length - 2
}

export function finalCounters(events: string) {
  const messages = events.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  const deltas = messages.filter(event => event.type === 'message_delta')
  if (deltas.length !== 1 || messages.at(-1)?.type !== 'message_stop') throw new Error('Incomplete stream')
  return z.object({ input_tokens: count, cache_read_input_tokens: count, output_tokens: count }).parse(deltas[0].usage)
}

async function localAttempt(root: string, text: string, prompt: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const secret = randomBytes(32).toString('hex')
  const abort = new AbortController()
  let sent = false
  let counters: ReturnType<typeof finalCounters> | undefined
  let rejected = false
  const server = createServer(async (req, res) => {
    try {
      if (sent || req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages' ||
          req.headers['x-api-key'] !== secret) throw new Error()
      sent = true
      let body = ''
      let size = 0
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        size += Buffer.byteLength(chunk)
        if (size > 256 * 1024) throw new Error()
      }
      if (!matchesRequest(body, text, prompt)) throw new Error()
      const response = await loopback('/v1/messages', AbortSignal.any([signal, abort.signal]), body)
      if (response.statusCode !== 200) throw new Error()
      let events = ''
      response.setEncoding('utf8')
      for await (const data of response) {
        events += data
        if (events.length > 1024 * 1024) throw new Error()
      }
      // Publish only a complete, metered response. Claude may exit on message_stop.
      counters = finalCounters(events)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events)
    } catch {
      rejected = true
      res.destroy()
    }
  })
  try {
    if (!/^\/[a-zA-Z0-9_./-]+$/.test(root)) throw new Error('Unsupported temp path')
    mkdirSync(root, { mode: 0o700 })
    const cwd = join(root, 'workspace')
    mkdirSync(cwd, { mode: 0o700 })
    const file = join(root, 'instructions.txt')
    writeFileSync(file, text, { mode: 0o400 })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    const profile = '(version 1)(allow default)(deny network*)' +
      '(allow network-outbound (remote ip "localhost:' + address.port + '"))' +
      '(deny file-read* (subpath "/Users"))(deny file-write*)(allow file-write* (literal "/dev/null"))' +
      '(allow file-read* file-write* (subpath "' + root + '"))'
    const execution = promisify(execFile)('/usr/bin/sandbox-exec', [
      '-p', profile, client, '-p', '--model', model, '--bare', '--tools', '',
      '--append-system-prompt-file', file, '--no-session-persistence',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--permission-prompts', 'none', '--output-format', 'json',
    ], {
      cwd, signal, timeout: 90000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      env: {
        HOME: join(root, 'home'), TMPDIR: root, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: join(root, 'config'),
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + address.port, ANTHROPIC_API_KEY: secret,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', MAX_RETRIES: '0',
      },
    })
    execution.child.stdin?.on('error', () => { rejected = true }).end(prompt)
    const { stdout } = await execution
    if (!counters || rejected) throw new Error('Unverified request')
    const response = completion.parse(JSON.parse(stdout))
    const { input_tokens: input, cache_read_input_tokens: read, output_tokens: output } = response.usage
    if (input !== counters.input_tokens || read !== counters.cache_read_input_tokens || output !== counters.output_tokens) {
      throw new Error('Usage mismatch')
    }
    return { answer: response.result.trim(), tokens: { input, read, output } }
  } finally {
    abort.abort()
    server.close()
    server.closeAllConnections()
    rmSync(root, { recursive: true, force: true })
  }
}

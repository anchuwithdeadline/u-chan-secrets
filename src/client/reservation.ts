import { createConnection, createServer, type Server } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

export const agents = ['codex', 'claude', 'antigravity'] as const
export type Agent = typeof agents[number]
export type Owner = { agent: Agent; pid: number }

function pipe(port: number): string {
  if (process.platform !== 'win32' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid reservation target')
  return '\\\\.\\pipe\\u-chan-browser-' + port
}

// Windows owns the lifetime of the pipe. No lock file, heartbeat or stale-PID deletion.
export async function reserve(port: number, agent: Agent, signal: AbortSignal, waitMs = 5000): Promise<Server | undefined> {
  const deadline = performance.now() + waitMs
  do {
    signal.throwIfAborted()
    const server = createServer(socket => {
      socket.on('error', () => {}).setTimeout(500, () => socket.destroy())
      socket.end(agent + ' ' + process.pid)
    })
    const acquired = await new Promise<boolean>((resolve, reject) => {
      server.once('error', (e: NodeJS.ErrnoException) => e.code === 'EADDRINUSE' ? resolve(false) : reject(e))
      server.listen(pipe(port), () => resolve(true))
    })
    if (acquired) {
      if (signal.aborted) server.close()
      signal.throwIfAborted()
      return server
    }
    if (performance.now() >= deadline) return undefined
    await delay(150, undefined, { signal })
  } while (true)
}

export function reservationOwner(port: number): Promise<Owner | 'unknown' | undefined> {
  return new Promise(resolve => {
    const s = createConnection(pipe(port))
    let text = ''
    s.setTimeout(700, () => s.destroy())
    s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'ENOENT' ? undefined : 'unknown'))
    s.on('data', chunk => {
      text += chunk.toString()
      if (text.length > 40) s.destroy()
    })
    s.on('end', () => {
      const m = /^(codex|claude|antigravity) ([1-9]\d{0,9})$/.exec(text)
      resolve(m ? { agent: m[1] as Agent, pid: Number(m[2]) } : 'unknown')
    })
    s.on('close', () => resolve('unknown'))
  })
}

export async function reservationStatus(endpoint: string): Promise<string> {
  if (process.platform !== 'win32') return 'Browser reservations require Windows.'
  const ports = new Set([9222, 9223, Number(new URL(endpoint).port || 80)])
  return (await Promise.all([...ports].map(async port => {
    const owner = await reservationOwner(port)
    return port + ': ' + (!owner ? 'unreserved' : owner === 'unknown' ? 'unknown' : owner.agent + ' (PID ' + owner.pid + ')')
  }))).join(', ')
}

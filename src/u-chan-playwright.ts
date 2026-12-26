#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { createServer, request, type IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Duplex } from 'node:stream'
import { agents, reserve, type Agent } from './client/reservation.js'
import { checkPlaywrightNow, safeCdpOrigin } from './core/doctor.js'

const [flag, agent, option, endpoint, ...rest] = process.argv.slice(2)
const origin = safeCdpOrigin(endpoint)
if (process.platform !== 'win32' || flag !== '--agent' || !agents.includes(agent as Agent) ||
    option !== '--cdp-endpoint' || !origin || rest.length) {
  console.error('Windows usage: u-chan-playwright --agent codex|claude|antigravity --cdp-endpoint http://127.0.0.1:9222')
  process.exit(1)
}
const port = Number(new URL(origin).port || 80)
const route = '/' + randomUUID()

// Acquire on the actual WebSocket upgrade, never on MCP initialization or tools/list.
// Only the local Playwright process gets this private URL. Relay opaque bytes, never log frames.
const bridge = createServer((_req, res) => res.writeHead(404).end())
bridge.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy())
  if (req.url !== route || req.headers.origin || req.headers.upgrade?.toLowerCase() !== 'websocket' || head.length) {
    socket.destroy()
    return
  }
  const controller = new AbortController()
  socket.once('close', () => controller.abort())
  void attach(req, socket, controller.signal).catch(() => {
    if (!socket.destroyed) socket.end('HTTP/1.1 503 Browser unavailable\r\nConnection: close\r\n\r\n')
  })
})

async function attach(req: IncomingMessage, socket: Duplex, signal: AbortSignal) {
  const lease = await reserve(port, agent as Agent, signal)
  const busy = () => socket.end('HTTP/1.1 409 Browser busy - wait for release\r\nConnection: close\r\n\r\n')
  if (!lease) return busy()
  socket.once('close', () => lease.close())
  if (socket.destroyed) { lease.close(); return }
  // Legacy clients do not participate in the pipe. Keep the existing live-connection check.
  const state = await checkPlaywrightNow(process.pid, origin, 'reserved')
  if (socket.destroyed) return
  if (state === 'busy') return busy()
  if (state === 'unknown') throw new Error('Browser ownership unavailable')
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(5000)])
  // A pooled metadata connection would still look like a live holder after browser_close.
  const version = await fetch(origin + '/json/version', { headers: { Connection: 'close' }, signal: timeout, redirect: 'error' })
  if (!version.ok) throw new Error('Browser unavailable')
  const ws = new URL((await version.json() as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl)
  if (ws.protocol !== 'ws:' || !/^\/devtools\/browser\/[a-z0-9-]+$/i.test(ws.pathname)) throw new Error('Invalid browser endpoint')
  // Ignore the advertised authority. Only the configured loopback endpoint may receive a connection.
  const upstream = request(origin + ws.pathname, { agent: false, headers: {
    Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': req.headers['sec-websocket-key']!,
  } })
  const timer = setTimeout(() => upstream.destroy(), 5000)
  upstream.on('error', () => socket.destroy())
  upstream.on('response', res => { res.destroy(); socket.destroy() })
  socket.once('close', () => { clearTimeout(timer); upstream.destroy() })
  upstream.on('upgrade', (res, browser, head) => {
    clearTimeout(timer)
    const accept = res.headers['sec-websocket-accept']
    if (!accept || socket.destroyed) { browser.destroy(); socket.destroy(); return }
    browser.on('error', () => browser.destroy())
    browser.once('close', () => socket.destroy())
    socket.once('close', () => browser.destroy())
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    if (head.length) socket.write(head)
    browser.pipe(socket).pipe(browser)
  })
  upstream.end()
}

await new Promise<void>((resolve, reject) => bridge.once('error', reject).listen(0, '127.0.0.1', resolve))
bridge.unref()
// Parent termination closes stdin even when the MCP client cannot send a clean shutdown.
process.stdin.once('end', () => process.exit(0))
const address = bridge.address()
if (!address || typeof address === 'string') throw new Error('Local bridge unavailable')
const require = createRequire(import.meta.url)
const cli = join(dirname(require.resolve('playwright/package.json')), 'cli.js')
process.argv = [process.execPath, cli, 'mcp', '--cdp-endpoint', 'ws://127.0.0.1:' + address.port + route]
require(cli)

import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { expect, it } from 'vitest'
import { reservationOwner, reservationStatus, reserve, type Agent } from '../src/client/reservation.js'

async function freePort() {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

const windows = it.skipIf(process.platform !== 'win32')
windows('keeps ports independent, waits for disconnect and never takes over an active lease', async () => {
  const port = await freePort(), other = await freePort()
  const signal = AbortSignal.timeout(5000)
  const a = await reserve(port, 'codex', signal)
  const b = await reserve(other, 'antigravity', signal)
  try {
    expect(await reservationOwner(port)).toEqual({ agent: 'codex', pid: process.pid })
    expect(await reservationOwner(other)).toEqual({ agent: 'antigravity', pid: process.pid })
    expect(await reserve(port, 'claude', signal, 0)).toBeUndefined()
    const next = reserve(port, 'claude', signal)
    await delay(200)
    a!.close()
    const c = await next
    try { expect(await reservationOwner(port)).toMatchObject({ agent: 'claude' }) }
    finally { c?.close() }
  } finally { if (a?.listening) a.close(); b?.close() }
})

windows('real MCP clients reserve on first use, hand off after browser_close and recover after a crash', async () => {
  const port = await freePort(), endpoint = 'http://127.0.0.1:' + port
  const browser = await chromium.launch({ args: ['--remote-debugging-port=' + port] })
  const clients: Client[] = []
  async function start(agent: Agent) {
    const transport = new StdioClientTransport({ command: process.execPath, args: [
      join(process.cwd(), 'dist/u-chan-playwright.js'), '--agent', agent, '--cdp-endpoint', endpoint,
    ], stderr: 'ignore' })
    const client = new Client({ name: agent, version: '1' })
    clients.push(client)
    await client.connect(transport)
    await client.listTools()
    return { client, pid: transport.pid!, agent }
  }
  const open = async (c: Client) => {
    const result = await c.callTool({ name: 'browser_tabs', arguments: { action: 'list' } })
    const diagnostic = JSON.stringify(result.content).replace(/ws:\/\/[^\s"\\]+/g, '[local WebSocket]')
    if (result.isError && !/409|busy/i.test(diagnostic)) throw new Error(diagnostic.slice(0, 500))
    return result
  }
  try {
    const pair = await Promise.all([start('codex'), start('claude')])
    expect(await reservationOwner(port)).toBeUndefined()
    const calls = await Promise.all(pair.map(c => open(c.client)))
    const i = calls.findIndex(r => !r.isError)
    expect(calls.filter(r => !r.isError)).toHaveLength(1)
    const winner = pair[i], waiting = pair[1 - i]
    expect(JSON.stringify(calls[1 - i].content)).toMatch(/409|busy/i)
    expect(await reservationOwner(port)).toEqual({ agent: winner.agent, pid: winner.pid })
    expect(await reservationStatus(endpoint)).toContain(port + ': ' + winner.agent)
    expect((await winner.client.callTool({ name: 'browser_close', arguments: {} })).isError).toBeFalsy()
    await expect.poll(() => reservationOwner(port), { timeout: 5000 }).toBeUndefined()
    expect((await open(waiting.client)).isError).toBeFalsy()
    expect(await reservationOwner(port)).toMatchObject({ agent: waiting.agent })
    process.kill(waiting.pid, 'SIGKILL')
    await expect.poll(() => reservationOwner(port), { timeout: 5000 }).toBeUndefined()
    expect((await open(winner.client)).isError).toBeFalsy()
    expect(browser.isConnected()).toBe(true)
  } finally {
    await Promise.allSettled(clients.map(c => c.close()))
    await browser.close()
  }
  await expect.poll(() => reservationOwner(port)).toBeUndefined()
}, 90000)

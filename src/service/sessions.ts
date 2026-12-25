import type { BrowserContext, Page } from 'playwright'
import type { BrowserKind } from '../client/browser-choice.js'
import { normalizeDomain, type AllowlistStore } from '../core/allowlist.js'
import { matchesOpenTab, type CdpBrowserProvider } from '../core/browser.js'
import type { AllowEntry, Approver, AuditLog, ToolResult } from '../core/types.js'

function validHost(host: string): boolean {
  return host.length > 0 && host.length <= 253 && /^[a-z0-9.-]+$/.test(host) &&
    !host.startsWith('.') && !host.endsWith('.') && normalizeDomain(host) === host
}

export async function describeSessions(context: BrowserContext, entries: AllowEntry[], signal: AbortSignal): Promise<string> {
  const lines: string[] = []
  for (const entry of entries) {
    signal.throwIfAborted()
    for (const host of entry.hosts.filter(validHost)) {
      const matched = await matchesOpenTab(context, { ...entry, hosts: [host] }, signal)
      const origin = 'https://' + host
      const open = context.pages().some(p => { try { return new URL(p.url()).origin === origin } catch { return false } })
      const cookies = (await context.cookies(origin)).length > 0
      const evidence = matched ? 'grant evidence matched' : 'sign-in unconfirmed'
      lines.push(entry.domain + ' / ' + host + ': ' + evidence + (open ? ', open tab' : '') + (cookies ? ', cookies present' : ''))
      if (lines.length >= 90) return lines.join('\n') + '\nList limited to 90 hosts.'
    }
  }
  return lines.join('\n') || 'No website grants.'
}

export async function clearHostState(page: Page, host: string): Promise<void> {
  if (!validHost(host)) throw new Error('invalid host')
  const context = page.context()
  const session = await context.newCDPSession(page)
  try {
    // Never clear parent-domain cookies or sibling origins. No navigation or scripts on user tabs.
    await session.send('Storage.clearDataForOrigin', { origin: 'https://' + host, storageTypes: 'local_storage' })
    await context.clearCookies({ domain: host })
  } finally { await session.detach().catch(() => {}) }
}

export async function manageSessions(provider: CdpBrowserProvider, store: AllowlistStore, approver: Approver, audit: AuditLog,
  browser: BrowserKind, clearHost?: string): Promise<ToolResult> {
  if (clearHost !== undefined && !validHost(clearHost)) return { ok: false, message: 'Specify one exact lowercase hostname.' }
  let outcome = 'failed'
  try {
    if (clearHost !== undefined && !await approver.ask('U-Chan Secrets', [
      'Clear local website data in the dedicated ' + browser + ' profile?',
      'Exact host: ' + clearHost,
      'Removes host-only cookies and https://' + clearHost + ' local storage for all accounts, including manual sign-ins.',
      'Shared cookies, open tabs and remote sessions may remain. This cannot be undone.',
    ])) {
      outcome = 'denied'
      return { ok: false, message: 'Cleanup denied.' }
    }
    const signal = AbortSignal.timeout(30000)
    if (clearHost === undefined) {
      const entries = await store.list()
      const message = await provider.withContext(context => describeSessions(context, entries, signal), signal, browser)
      return { ok: true, message }
    }
    await provider.withPage(page => clearHostState(page, clearHost), signal, browser)
    outcome = 'ok'
    return { ok: true, message: 'Cleared host-only cookies and HTTPS local storage for ' + clearHost + '. Shared cookies and server sessions may remain.' }
  } catch {
    return { ok: false, message: clearHost === undefined ? 'Browser inspection failed. Run u-chan doctor.' : 'Cleanup incomplete. Check the browser before retrying.' }
  } finally {
    await provider.disconnect().catch(() => {})
    if (clearHost !== undefined) await audit.record({ action: 'session_clear', domain: clearHost, result: outcome }).catch(() => console.error('audit write failed'))
  }
}

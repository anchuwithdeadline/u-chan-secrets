import { reservationOwner } from '../client/reservation.js'
import { execFile } from 'node:child_process'
import type { BrowserKind } from '../client/browser-choice.js'

export interface Proc {
  pid: number
  ppid: number
  name: string
  cmd: string
}

export type PlaywrightCheck = 'busy' | 'ok' | 'missing' | 'not_found' | 'unknown'

const SHELLS = new Set(['node.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'conhost.exe', 'node', 'sh', 'bash'])
const IS_PLAYWRIGHT = /(?:^|[\\/])u-chan-playwright\.js(?:[\s"']|$)|@playwright[\\/]mcp/i

/**
 * Finds the AI client that launched us (first non-shell ancestor), then checks whether that
 * client's Playwright MCP was started with --cdp-endpoint (i.e. shares our Chrome).
 */
export function checkPlaywrightCdp(procs: Proc[], selfPid: number, expectedEndpoint?: string, holders: number[] = []): Exclude<PlaywrightCheck, 'unknown'> {
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  const ancestors = (pid: number): Proc[] => {
    const out: Proc[] = []
    const seen = new Set<number>()
    for (let p = byPid.get(byPid.get(pid)?.ppid ?? -1); p && !seen.has(p.pid); p = byPid.get(p.ppid)) {
      seen.add(p.pid)
      out.push(p)
    }
    return out
  }
  const client = ancestors(selfPid).find((p) => !SHELLS.has(p.name.toLowerCase()))
  // Only live connections count. An idle MCP registration is not a browser lock.
  for (const pid of holders) {
    const holder = byPid.get(pid)
    if (!holder || pid === selfPid) continue
    const chain = [holder, ...ancestors(pid)]
    const agent = chain.find(p => /^(?:claude|codex|agy|antigravity)(?:\.exe)?$/i.test(p.name))
    if (client && chain.some(p => p.pid === client.pid) && (!agent || agent.pid === client.pid)) continue
    if (agent || chain.some(p => IS_PLAYWRIGHT.test(p.cmd))) return 'busy'
  }
  if (!client) return 'not_found'
  const ours = procs.filter((p) => IS_PLAYWRIGHT.test(p.cmd) && ancestors(p.pid).some((a) => a.pid === client.pid))
  if (ours.length === 0) return 'not_found'
  if (expectedEndpoint !== undefined) {
    const expected = safeCdpOrigin(expectedEndpoint)
    return expected && ours.every(p => {
      // Windows npx chains quote each arg ("--cdp-endpoint" or cmd.exe's ^"--cdp-endpoint^"); strip quotes first.
      const matches = [...p.cmd.replace(/\^?["']/g, '').matchAll(/(?:^|\s)--cdp-endpoint(?:=|\s+)(\S+)/g)]
      return matches.length === 1 && safeCdpOrigin(matches[0][1]) === expected
    }) ? 'ok' : 'missing'
  }
  return ours.some((p) => p.cmd.includes('--cdp-endpoint')) ? 'ok' : 'missing'
}

const PS_LIST =
  '$p = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine); ' +
  '$h = @(Get-NetTCPConnection -State Established -RemotePort $port -ErrorAction SilentlyContinue | Where-Object { $_.RemoteAddress -in "127.0.0.1","::1","::ffff:127.0.0.1" } | Select-Object -ExpandProperty OwningProcess -Unique); ' +
  '@{ processes=$p; holders=$h } | ConvertTo-Json -Compress -Depth 3'

// Only the launcher already holding the pipe can skip process discovery on an idle port.
// Cold CIM/NetTCPConnection startup can exceed the WebSocket handshake timeout.
const IDLE_PORT_CHECK =
  "$ErrorActionPreference='Stop'; " +
  '$connections=[System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpConnections(); ' +
  "if (-not ($connections | Where-Object { $_.State -eq 'Established' -and $_.RemoteEndPoint.Port -eq $port })) { 'idle'; exit }; " +
  "$ErrorActionPreference='Continue'; "

/** Lists processes via PowerShell/CIM; returns 'unknown' on any failure. */
export async function checkPlaywrightNow(selfPid = process.pid, expectedEndpoint?: string, mode: 'diagnose' | 'reserved' = 'diagnose'): Promise<PlaywrightCheck> {
  if (process.platform !== 'win32') return 'unknown'
  try {
    const origin = safeCdpOrigin(expectedEndpoint)
    const port = origin ? Number(new URL(origin).port || 80) : 9222
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '$port=' + port + '; ' + (mode === 'reserved' ? IDLE_PORT_CHECK : '') + PS_LIST],
        { timeout: 15000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
        (err, out) => (err ? reject(err) : resolve(String(out))),
      ),
    )
    if (mode === 'reserved' && stdout.trim() === 'idle') return 'not_found'
    const { processes: raw, holders } = JSON.parse(stdout) as { processes: { ProcessId: number; ParentProcessId: number; Name: string; CommandLine: string | null }[]; holders: number[] }
    const procs = raw.map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, name: r.Name ?? '', cmd: r.CommandLine ?? '' }))
    // The launcher may still be probing the browser before its first CDP socket exists.
    const owner = await reservationOwner(port)
    if (owner === 'unknown') return 'busy'
    if (owner && owner.pid !== selfPid) {
      if (!procs.some(p => p.pid === owner.pid)) return 'busy'
      holders.push(owner.pid)
    }
    return checkPlaywrightCdp(procs, selfPid, expectedEndpoint, holders)
  } catch {
    return 'unknown'
  }
}

export type DiagnosticState = 'pass' | 'fail' | 'unknown'
// Leave room for the service's full native ACL scan and IPC overhead.
export const SERVICE_DIAGNOSTIC_TIMEOUT_MS = 70000
export interface DiagnosticCheck { id: string; state: DiagnosticState; required: boolean; message: string; nextAction: string }
export interface DiagnosticReport { version: 1; checks: DiagnosticCheck[]; browser?: BrowserKind; observedBrowser?: BrowserKind | 'unknown' }
export interface ServiceDiagnostic {
  discordPolicy?: DiagnosticState
  discordBroker?: 'available' | 'unsupported'
  serviceVersion?: string
  browser?: DiagnosticState
  browserEndpoint?: string
  browserKind?: BrowserKind | 'unknown'
  assets: DiagnosticState
  permissions: DiagnosticState
  vault: DiagnosticState | 'locked' | 'unauthenticated'
}
export interface DoctorDeps {
  browser?: BrowserKind
  browserIdentity?: () => Promise<DiagnosticState>
  clientVersion?: string
  clientEndpoint?: string
  elevation?: () => Promise<DiagnosticState>
  platform: NodeJS.Platform
  registration: () => Promise<DiagnosticState>
  service: () => Promise<ServiceDiagnostic>
  chrome: () => Promise<DiagnosticState>
  playwright: () => Promise<DiagnosticState | 'busy'>
}
export function safeVersion(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 64 && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value) ? value : undefined
}
export function safeCdpOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[1-9]\d{0,4})?\/?$/i.test(value)) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : undefined
  } catch { return undefined }
}
export async function bounded<T>(probe: () => Promise<T>, fallback: T, timeoutMs = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([Promise.resolve().then(probe), new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), timeoutMs) })]) }
  catch { return fallback }
  finally { clearTimeout(timer) }
}
export async function runDoctor(d: DoctorDeps): Promise<DiagnosticReport> {
  const [registration, service, chrome, playwright, elevation, identity] = await Promise.all([
    bounded(d.registration, 'unknown' as DiagnosticState),
    bounded(d.service, null, SERVICE_DIAGNOSTIC_TIMEOUT_MS),
    bounded(d.chrome, 'unknown' as DiagnosticState),
    bounded(d.playwright, 'unknown' as DiagnosticState, 16000),
    bounded(d.elevation ?? (async () => 'unknown' as DiagnosticState), 'unknown' as DiagnosticState),
    bounded(d.browserIdentity ?? (async () => 'unknown' as DiagnosticState), 'unknown' as DiagnosticState, 20000),
  ])
  const checks: DiagnosticCheck[] = []
  const add = (id: string, state: DiagnosticState, message: string, nextAction: string, required = true) => {
    checks.push({ id, state, message, nextAction: state === 'pass' ? '' : nextAction, required })
  }
  const supported = d.platform === 'win32' || d.platform === 'darwin'
  add('platform', supported ? 'pass' : 'fail', supported ? 'Platform is supported.' : 'Platform is unsupported.', 'Use Windows or macOS.')
  add('registration', registration, 'Service registration checked.', 'Run u-chan install from a trusted administrator terminal.')
  add('service', service ? 'pass' : 'fail', service ? 'Service is reachable.' : 'Service is unreachable.', 'Check service status; run u-chan install if absent.')
  add('ipc', service ? 'pass' : 'unknown', 'Authenticated service connection checked.', 'Check the installed owner account and service.')
  const state = (value: unknown): DiagnosticState => value === 'pass' || value === 'fail' ? value : 'unknown'
  if (d.clientVersion !== undefined) {
    const client = safeVersion(d.clientVersion), installed = safeVersion(service?.serviceVersion)
    add('version', !client || !installed ? 'unknown' : client === installed ? 'pass' : 'fail',
      'CLI and installed service versions checked.', 'Install the matching trusted service package.')
  }
  if (d.clientEndpoint !== undefined) {
    const client = safeCdpOrigin(d.clientEndpoint), installed = safeCdpOrigin(service?.browserEndpoint)
    add('service_browser', state(service?.browser), 'Service browser endpoint checked.', 'Start the selected dedicated browser and check the service browser target.')
    add('browser_target', !client || !installed ? 'unknown' : client === installed ? 'pass' : 'fail',
      'Desktop and service browser targets checked.', 'Align the desktop and service loopback browser targets.')
  }
  if (d.platform === 'win32' && d.elevation) add('uac', elevation, 'Windows administrator prompt policy checked.', 'Set UAC to Always notify in Windows settings.')
  add('assets', state(service?.assets), 'Private service assets checked.', 'Repair the installation from a trusted administrator terminal.')
  add('permissions', state(service?.permissions), 'Protected service permissions checked.', 'Repair protected permissions from a trusted administrator terminal.')
  if (service?.discordPolicy !== undefined) add('discord_policy', state(service.discordPolicy), 'Protected Discord connection policy checked.', 'Repair Discord connection state from a trusted administrator terminal; never include tokens in policy JSON.')
  if (service?.discordBroker !== undefined) add('discord_broker', service.discordBroker === 'available' ? 'pass' : 'unknown', service.discordBroker === 'available' ? 'Discord broker source support available; native rendering and active-session ownership require separate verification.' : 'Discord broker requires Windows and complete protected review.', 'Use an upgraded Windows service with the complete protected review helper.', false)
  const v = service?.vault
  add('vault', v === 'locked' ? 'pass' : v === 'unauthenticated' ? 'fail' : state(v),
    v === 'locked' ? 'Vault is locked.' : v === 'unauthenticated' ? 'Vault is not authenticated.' : 'Vault availability checked.',
    'Complete Bitwarden service login during trusted setup.')
  if (v === 'locked') checks[checks.length - 1].nextAction = 'Run u-chan unlock.'
  const label = d.browser === 'edge' ? 'Edge' : d.browser === 'chrome' ? 'Chrome' : 'browser'
  add('chrome', chrome, `Dedicated ${label} CDP endpoint checked.`, 'Start the selected dedicated browser with the provided platform launcher.')
  const kindMismatch = d.browser && (service?.browserKind === 'chrome' || service?.browserKind === 'edge') && service.browserKind !== d.browser
  if (d.browserIdentity) add('browser_identity', kindMismatch ? 'fail' : identity, `Dedicated ${label} process, owner and profile checked.`, 'Check the selected browser, dedicated profile and occupied endpoint; close only the previous dedicated U-Chan instance before switching.')
  if (playwright === 'busy') add('browser_busy', 'fail', 'Another agent is connected to the dedicated browser.', 'Wait for that agent to disconnect or use a separate browser profile and port.')
  else add('playwright', playwright, 'Playwright shared-browser configuration checked.', 'Configure Playwright MCP with --cdp-endpoint (u-chan setup --apply --replace-existing) and restart the AI session.', playwright !== 'unknown')
  return { version: 1, checks, ...(d.browser ? { browser: d.browser, observedBrowser: service?.browserKind === 'edge' || service?.browserKind === 'chrome' ? service.browserKind : 'unknown' as const } : {}) }
}
export async function observeCdpBrowser(endpoint: string): Promise<BrowserKind | 'unknown'> {
  try {
    const origin = safeCdpOrigin(endpoint)
    if (!origin) return 'unknown'
    const response = await fetch(new URL('/json/version', origin), { headers: { Connection: 'close' }, signal: AbortSignal.timeout(5000), redirect: 'error' })
    if (!response.ok) return 'unknown'
    const metadata = await response.json() as Record<string, unknown>
    const agent = typeof metadata['User-Agent'] === 'string' ? metadata['User-Agent'] : ''
    return /(?:Edg|Edge)\//.test(agent) ? 'edge' : /Chrome\//.test(agent) ? 'chrome' : 'unknown'
  } catch { return 'unknown' }
}
export function doctorExitCode(report: DiagnosticReport): 0 | 1 | 2 {
  const required = report.checks.filter(c => c.required)
  return required.some(c => c.state === 'fail') ? 1 : required.some(c => c.state === 'unknown') ? 2 : 0
}
export async function commandState(file: string, args: string[], passes: (stdout: string) => boolean, timeoutMs = 5000): Promise<DiagnosticState> {
  return new Promise(resolve => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 65536 }, (err, stdout) => {
      resolve(err ? 'unknown' : passes(stdout) ? 'pass' : 'fail')
    })
  })
}
export async function chromeState(endpoint: string, timeoutMs = 5000): Promise<DiagnosticState> {
  try {
    const origin = safeCdpOrigin(endpoint)
    if (!origin) return 'fail'
    const url = new URL('/json/version', origin)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.protocol !== 'http:') return 'fail'
    const r = await fetch(url, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
    const json = await r.json() as { webSocketDebuggerUrl?: unknown }
    return r.ok && typeof json.webSocketDebuggerUrl === 'string' ? 'pass' : 'fail'
  } catch { return 'fail' }
}

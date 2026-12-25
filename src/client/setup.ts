import { bounded, safeCdpOrigin, type DiagnosticCheck, type DiagnosticReport } from '../core/doctor.js'
import type { CodexSetupResult, CodexSetupState } from './codex-setup.js'
import type { BrowserKind } from './browser-choice.js'
import type { WindowsCommandResult } from './windows-command.js'
export interface SetupOptions { apply: boolean; replaceExisting: boolean; startBrowser: boolean; browser?: BrowserKind }
export interface SetupReport {
  version: 1; state: 'needs_attention' | 'configured'; sharing: 'unobserved' | 'mismatch' | 'process_configured'
  restartRequired: boolean; checks: DiagnosticCheck[]; actions: { id: string; message: string; required: boolean }[]
  client: CodexSetupState; changed: boolean; backupPath?: string
  browser?: BrowserKind; browserChanged?: boolean; browserBackupPath?: string
  shell?: WindowsCommandResult
  /** Per-client outcome when setup configured more than one AI client. */
  clients?: { client: SetupClient; state: CodexSetupState; changed: boolean; backupPath?: string; message: string }[]
}
export interface SetupDeps {
  platform: NodeJS.Platform; endpoint: string; elevated: () => Promise<boolean>
  doctor: () => Promise<DiagnosticReport>
  configure: (options: Pick<SetupOptions, 'apply' | 'replaceExisting' | 'browser'>) => Promise<CodexSetupResult>
  startBrowser: () => Promise<boolean>
  browser?: BrowserKind
  selectBrowser?: (browser: BrowserKind) => Promise<{ changed: boolean; backupPath?: string }>
  configureShell?: (apply: boolean) => Promise<WindowsCommandResult>
  /** Display name of the AI client being configured; defaults to Codex. */
  clientName?: string
}
export async function runSetup(o: SetupOptions, d: SetupDeps): Promise<SetupReport> {
  const r: SetupReport = { version: 1, state: 'needs_attention', sharing: 'unobserved', restartRequired: false, checks: [], actions: [], client: 'unavailable', changed: false }
  const action = (id: string, message: string, required = true) => r.actions.push({ id, message, required })
  const clientName = d.clientName ?? 'Codex'
  if (d.browser || o.browser) r.browser = o.browser ?? d.browser
  try {
    if (await bounded(d.elevated, true)) { action('configure_mcp', 'Run setup from a non-administrator desktop terminal.'); return r }
    if (!safeCdpOrigin(d.endpoint)) { action('configure_mcp', 'Configure a safe HTTP loopback browser target.'); return r }
    r.checks = (await d.doctor()).checks
    if (d.platform !== 'win32') { action('configure_mcp', `Automatic ${clientName} setup supports Windows only; configure other platforms manually.`); r.client = 'manual'; return r }
    if (d.configureShell) {
      r.shell = await d.configureShell(o.apply)
      r.changed = r.shell.changed
      action('configure_shell', r.shell.message, !r.shell.ready)
    }
    if (r.checks.some(c => c.id === 'browser_target' && c.state === 'fail')) {
      r.sharing = 'mismatch'; action('configure_mcp', 'Align the desktop and service loopback browser targets before applying setup.'); return r
    }
    const configured = await d.configure({ apply: o.apply, replaceExisting: o.replaceExisting, ...(o.browser ? { browser: o.browser } : {}) })
    r.client = configured.state; r.changed ||= configured.changed; r.backupPath = configured.backupPath
    r.restartRequired = configured.changed
    if (o.browser && o.apply && r.client === 'ready') {
      if (!d.selectBrowser) throw new Error('browser selection unavailable')
      const selected = await d.selectBrowser(o.browser)
      r.browserChanged = selected.changed; r.browserBackupPath = selected.backupPath
      r.changed ||= selected.changed; r.restartRequired ||= selected.changed
    }
    let attemptedStart = false, started = true
    if (o.startBrowser && (!r.checks.some(c => c.id === 'chrome' && c.state === 'pass') || r.checks.some(c => c.id === 'browser_identity' && c.state !== 'pass'))) {
      attemptedStart = true; started = await bounded(d.startBrowser, false, 25000)
    }
    if (r.changed || attemptedStart) r.checks = (await d.doctor()).checks
    const pw = r.checks.find(c => c.id === 'playwright')
    const mismatch = r.checks.some(c => c.id === 'browser_target' && c.state === 'fail')
    r.sharing = mismatch || pw?.state === 'fail' ? 'mismatch' : pw?.state === 'pass' ? 'process_configured' : 'unobserved'
    r.restartRequired ||= pw?.state === 'fail'
    const ids: Record<string, string> = { registration: 'install_service', service: 'install_service', ipc: 'install_service',
      version: 'update_service', assets: 'repair_permissions', permissions: 'repair_permissions', service_browser: 'start_browser', chrome: 'start_browser',
      browser_busy: 'wait_for_browser', browser_target: 'configure_mcp', browser_identity: 'start_browser', playwright: 'configure_mcp', uac: 'review_uac' }
    for (const c of r.checks) if (c.nextAction) {
      const id = c.id === 'vault' ? c.state === 'pass' ? 'unlock_vault' : 'authenticate_vault' : ids[c.id] ?? 'configure_mcp'
      action(id, c.nextAction, c.required && c.state !== 'pass')
    }
    if (r.client !== 'ready') action('configure_mcp', `Inspect ${clientName} configuration; apply missing registrations explicitly and preserve custom settings.`)
    if (!started) action('start_browser', 'Selected dedicated browser is unavailable or mismatched. Close only the previous dedicated U-Chan instance before switching, then run setup again.')
    if (r.restartRequired) action('restart_client', 'Restart the AI session to load saved MCP registrations.', false)
    action('configure_mcp', 'Active AI-session browser ownership is unverified; check the current client browser connection.', false)
    const requiredOk = r.checks.length > 0 && r.checks.filter(c => c.required).every(c => c.state === 'pass')
    if (requiredOk && r.client === 'ready' && started && !mismatch && r.shell?.ready !== false) r.state = 'configured'
    return r
  } catch { action('configure_mcp', 'Setup inspection failed; run u-chan doctor and inspect retained configuration changes.'); return r }
}
export function setupExitCode(r: SetupReport): 0 | 1 | 2 {
  return r.state === 'needs_attention' ? 1 : r.restartRequired ? 2 : 0
}
export type SetupClient = 'codex' | 'claude'
export type SetupClientChoice = SetupClient | 'all' | 'auto'
export const RESTART_LINE = 'Restart your Claude Code and Codex sessions now so they load the updated U-Chan MCP server.'
export const SETUP_CLIENT_NAMES: Record<SetupClient, string> = { codex: 'Codex', claude: 'Claude Code' }
export interface ClientSetupEntry { client: SetupClient; configure: SetupDeps['configure'] }
const STATE_RANK: CodexSetupState[] = ['ready', 'missing', 'needs_update', 'manual', 'unavailable']
/** Configure several AI clients in order; the combined state is the least ready one, and every client is attempted. */
export function combineClients(entries: ClientSetupEntry[]): { clientName: string; configure: SetupDeps['configure']; results: () => ({ client: SetupClient } & CodexSetupResult)[] } {
  let last: ({ client: SetupClient } & CodexSetupResult)[] = []
  return {
    clientName: entries.length ? entries.map(e => SETUP_CLIENT_NAMES[e.client]).join(' and ') : 'Codex or Claude Code',
    results: () => last,
    configure: async options => {
      last = []
      if (entries.length === 0) return { state: 'unavailable', changed: false, message: 'No Codex or Claude Code CLI found on PATH; install one or pass --client.' }
      for (const e of entries) {
        let r: CodexSetupResult
        try { r = await e.configure(options) } catch { r = { state: 'unavailable', changed: false, message: `${SETUP_CLIENT_NAMES[e.client]} setup unavailable.` } }
        last.push({ client: e.client, ...r })
      }
      const state = last.reduce<CodexSetupState>((w, r) => STATE_RANK.indexOf(r.state) > STATE_RANK.indexOf(w) ? r.state : w, 'ready')
      const backups = last.flatMap(r => r.backupPath ? [r.backupPath] : [])
      return { state, changed: last.some(r => r.changed), ...(backups.length ? { backupPath: backups.join('; ') } : {}), message: last.map(r => `${SETUP_CLIENT_NAMES[r.client]}: ${r.message}`).join(' ') }
    },
  }
}

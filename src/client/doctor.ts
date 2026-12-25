import { checkPlaywrightNow, chromeState, runDoctor, SERVICE_DIAGNOSTIC_TIMEOUT_MS } from '../core/doctor.js'
import { loadConfig } from '../core/config.js'
import type { CliDeps } from '../cli.js'

export function desktopDoctor(d: Pick<CliDeps, 'platform' | 'clientVersion' | 'connect'>, diagnosticEnv: NodeJS.ProcessEnv) {
  const cfg = loadConfig(diagnosticEnv, d.platform)
  return runDoctor({
    platform: d.platform,
    clientVersion: d.clientVersion ?? 'unknown',
    clientEndpoint: cfg.cdpEndpoint,
    browser: cfg.browser,
    browserIdentity: d.platform === 'win32' ? async () => {
      return (await import('../platform/windows/desktop-browser.js')).inspectDesktopBrowser({ endpoint: cfg.cdpEndpoint, browser: cfg.browser, profile: cfg.browserProfile }, diagnosticEnv)
    } : undefined,
    elevation: d.platform === 'win32' ? async () => (await import('../platform/windows/doctor.js')).checkWindowsUac() : undefined,
    registration: async () => d.platform === 'win32' ? (await import('../platform/windows/doctor.js')).checkWindowsRegistration() : d.platform === 'darwin' ? (await import('../platform/darwin/doctor.js')).checkDarwinRegistration() : 'fail',
    service: async () => {
      const r = await d.connect({ timeoutMs: SERVICE_DIAGNOSTIC_TIMEOUT_MS }).diagnose()
      if (!r.ok) throw new Error('unavailable')
      const s = JSON.parse(r.message)
      if (!s || typeof s !== 'object') throw new Error('invalid diagnostics')
      return s
    },
    chrome: () => chromeState(cfg.cdpEndpoint),
    playwright: async () => {
      if (d.platform !== 'win32') return 'unknown'
      const state = await checkPlaywrightNow(process.pid, cfg.cdpEndpoint)
      return state === 'ok' ? 'pass' : state === 'busy' ? 'busy' : state === 'missing' ? 'fail' : 'unknown'
    },
  })
}

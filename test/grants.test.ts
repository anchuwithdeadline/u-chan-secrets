import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AllowlistStore } from '../src/core/allowlist.js'
import { CoreService } from '../src/core/service.js'
import { GrantCoordinator } from '../src/service/grants.js'
import { IsolatedLogin } from '../src/service/isolated-login.js'
let dir: string, store: AllowlistStore, clock: number, mono: number, grants: GrantCoordinator
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ucs-grants-')); store = new AllowlistStore(join(dir, 'allow.json')); clock = 1_800_000_000_000; mono = 0; grants = new GrantCoordinator(store, { now: () => clock, monotonic: () => mono }) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })
const entry = { domain: 'a.com', hosts: ['a.com'], loginUrl: 'https://a.com/login', item: 'A' }
function service(overrides: any = {}) {
  return new CoreService({ allowlist: store, grants, vault: { status: async () => 'unlocked', getLogin: async () => ({ username: 'u', password: 'pw' }) } as any,
    approver: { ask: async () => true }, audit: { record: async () => {}, readTail: async () => [] },
    login: { run: async () => ({ status: 'logged_in' }) }, mode: async () => 'hardcore', ...overrides })
}
it('only one concurrent login can use a once grant, including after restart', async () => {
  const svc = service()
  expect((await svc.requestAllow('a.com', entry.loginUrl, 'A', undefined, { grant: { kind: 'once' } })).ok).toBe(true)
  const results = await Promise.all([svc.login('a.com'), svc.login('a.com')])
  expect(results.filter(r => r.ok)).toHaveLength(1)
  expect(results.find(r => !r.ok)?.code).toBe('grant_exhausted')
  expect((await store.get('a.com'))?.remainingUses).toBe(0)
  expect((await service({ grants: new GrantCoordinator(store) }).login('a.com')).code).toBe('grant_exhausted')
})
it('does not consume a once grant on locked-vault or Chrome preflight failure', async () => {
  await store.upsert({ ...entry, remainingUses: 1 })
  expect((await service({ vault: { status: async () => 'locked' } }).login('a.com')).code).toBe('vault_locked')
  expect((await store.get('a.com'))?.remainingUses).toBe(1)
})
it('rejects an Edge/Chrome binding mismatch before reserving an attempt or fetching credentials', async () => {
  await store.upsert({...entry,remainingUses:1})
  let reads=0, selected: unknown
  const login=new IsolatedLogin({launch:async()=>{throw new Error('unexpected launch')},target:{userAgent:async()=> 'test',inject:async()=>{},bindBrowser:async (kind: unknown)=>{selected=kind;return false}} as any})
  const svc=service({login,vault:{status:async()=> 'unlocked',getLogin:async()=>{reads++;return{username:'dummy',password:'dummy'}}}})
  expect(await (svc.login as any)('a.com','edge')).toMatchObject({ok:false,code:'browser_unavailable'})
  expect(selected).toBe('edge')
  expect(reads).toBe(0)
  expect((await store.get('a.com'))?.remainingUses).toBe(1)
})
it('consumes a reserved attempt even when login fails', async () => {
  await store.upsert({ ...entry, remainingUses: 1 })
  const run = async (_e: unknown, getCreds: () => Promise<unknown>) => { await getCreds(); return { status: 'failed', reason: 'failed' } }
  expect((await service({ login: { run } }).login('a.com')).ok).toBe(false)
  expect((await store.get('a.com'))?.remainingUses).toBe(0)
})
it('refunds an unused once reservation', async () => {
  await store.upsert({ ...entry, grantId: 'g1', remainingUses: 1 })
  const reserved = await grants.reserve('a.com')
  expect((await store.get('a.com'))?.remainingUses).toBe(0)
  await grants.refund(reserved)
  expect((await store.get('a.com'))?.remainingUses).toBe(1)
})
it('does not refund a replaced or revoked grant', async () => {
  await store.upsert({ ...entry, grantId: 'g1', remainingUses: 1 })
  const reserved = await grants.reserve('a.com')
  await store.upsert({ ...entry, grantId: 'g2', remainingUses: 0 })
  await grants.refund(reserved)
  expect(await store.get('a.com')).toMatchObject({ grantId: 'g2', remainingUses: 0 })
  await store.remove('a.com')
  await grants.refund(reserved)
  expect(await store.get('a.com')).toBeUndefined()
})
it('does not refund twice or over a changed count', async () => {
  await store.upsert({ ...entry, grantId: 'g1', remainingUses: 1 })
  const reserved = await grants.reserve('a.com')
  await grants.refund(reserved)
  await grants.refund(reserved)
  expect((await store.get('a.com'))?.remainingUses).toBe(1)
})
it('once grant survives a failure before credentials', async () => {
  await store.upsert({ ...entry, grantId: 'g1', remainingUses: 1 })
  const svc = service({ login: { run: async () => ({ status: 'failed', code: 'needs_human' }) } })
  expect((await svc.login('a.com')).code).toBe('needs_human')
  expect((await svc.login('a.com')).code).toBe('needs_human')
  expect((await store.get('a.com'))?.remainingUses).toBe(1)
})
it('once grant is consumed after credentials are requested', async () => {
  await store.upsert({ ...entry, grantId: 'g1', remainingUses: 1 })
  const run = async (_e: unknown, getCreds: () => Promise<unknown>) => { await getCreds(); return { status: 'failed', code: 'needs_human' } }
  const svc = service({ login: { run } })
  await svc.login('a.com')
  expect((await svc.login('a.com')).code).toBe('grant_exhausted')
})
it('runner throw before credentials refunds and keeps the error result', async () => {
  await store.upsert({ ...entry, grantId: 'g1', remainingUses: 1 })
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  const svc = service({ login: { run: async () => { throw new Error('boom') } } })
  expect(await svc.login('a.com')).toEqual({ ok: false, message: 'internal error' })
  expect((await store.get('a.com'))?.remainingUses).toBe(1)
  err.mockRestore()
})
it('runner throw after credentials stays consumed', async () => {
  await store.upsert({ ...entry, grantId: 'g1', remainingUses: 1 })
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  const svc = service({ login: { run: async (_e: unknown, g: () => Promise<unknown>) => { await g(); throw new Error('boom') } } })
  expect((await svc.login('a.com')).ok).toBe(false)
  expect((await store.get('a.com'))?.remainingUses).toBe(0)
  err.mockRestore()
})
it('a refund store failure never replaces the original login error', async () => {
  await store.upsert({ ...entry, grantId: 'g1', remainingUses: 1 })
  const { UserFacingError } = await import('../src/core/types.js')
  const run = async () => { vi.spyOn(store, 'upsert').mockRejectedValue(new Error('disk full')); throw new UserFacingError('browser went away', 'chrome_unavailable') }
  expect(await service({ login: { run } }).login('a.com')).toMatchObject({ ok: false, code: 'chrome_unavailable', message: 'browser went away' })
  vi.restoreAllMocks()
})
it('does not resurrect a grant revoked and replaced during a credential-free failure', async () => {
  await store.upsert({ ...entry, grantId: 'g1', remainingUses: 1 })
  const run = async () => { await store.upsert({ ...entry, grantId: 'g2', remainingUses: 0 }); return { status: 'failed', code: 'needs_human' } }
  await service({ login: { run } }).login('a.com')
  expect(await store.get('a.com')).toMatchObject({ grantId: 'g2', remainingUses: 0 })
})
it('approval prompt describes the once rule', async () => {
  const lines: string[][] = []
  const svc = service({ approver: { ask: async (_t: string, l: string[]) => { lines.push(l); return true } } })
  await svc.requestAllow('a.com', entry.loginUrl, 'A', undefined, { grant: { kind: 'once' } })
  expect(lines[0]).toContain('Duration: one login attempt; it is used once the password is requested, even if sign-in then fails.')
})
it('enforces exact expiry and rechecks before transferring', async () => {
  await store.upsert({ ...entry, expiresAt: new Date(clock + 60_000).toISOString() })
  const svc = service({ login: { run: async (_e: unknown, _c: unknown, opts: any) => { clock += 60_000; mono += 60_000; await opts.beforeTransfer(); return { status: 'logged_in' } } } })
  expect((await svc.login('a.com')).code).toBe('grant_expired')
  expect((await service({ grants: new GrantCoordinator(store, { now: () => clock, monotonic: () => mono }) }).login('a.com')).code).toBe('grant_expired')
})
it('fails closed on malformed persisted policy instead of treating it as permanent', async () => {
  await writeFile(join(dir, 'allow.json'), JSON.stringify([{ ...entry, expiresAt: 'invalid' }]))
  expect((await service().login('a.com')).ok).toBe(false)
})
it('invalidates timed grants after backward clock movement and permits explicit renewal', async () => {
  const svc = service()
  await svc.requestAllow('a.com', entry.loginUrl, 'A', undefined, { grant: { kind: 'timed', minutes: 1 } })
  mono += 2000; clock -= 5000
  expect((await svc.login('a.com')).code).toBe('grant_expired')
  expect((await svc.requestAllow('a.com', entry.loginUrl, 'A', undefined, { grant: { kind: 'timed', minutes: 1 } })).ok).toBe(true)
  expect((await svc.login('a.com')).ok).toBe(true)
})
it('does not approve a timed request that expired while its window was open', async () => {
  const svc = service({ approver: { ask: async () => { clock += 60_000; mono += 60_000; return true } } })
  expect((await svc.requestAllow('a.com', entry.loginUrl, 'A', undefined, { grant: { kind: 'timed', minutes: 1 } })).code).toBe('grant_expired')
  expect(await store.get('a.com')).toBeUndefined()
})
it('accepts duration boundaries and rejects out-of-range or fractional policies without approval', async () => {
  const svc = service()
  for (const minutes of [1, 1440]) {
    expect((await svc.requestAllow('a.com', entry.loginUrl, 'A', undefined, { grant: { kind: 'timed', minutes } })).ok).toBe(true)
    expect((await store.get('a.com'))?.expiresAt).toBe(new Date(clock + minutes * 60000).toISOString())
  }
  for (const minutes of [0, 1441, 1.5]) expect((await svc.requestAllow('a.com', entry.loginUrl, 'A', undefined, { grant: { kind: 'timed', minutes } })).code).toBe('invalid_policy')
})
it('does not consume a once grant when Chrome preflight fails', async () => {
  await store.upsert({ ...entry, remainingUses: 1 })
  expect((await service({ login: { preflight: async () => { throw new Error('offline') } } }).login('a.com')).ok).toBe(false)
  expect((await store.get('a.com'))?.remainingUses).toBe(1)
})
it('revocation waits for an earlier login and queue recovers from failed operations', async () => {
  await store.upsert(entry)
  let release!: () => void, started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const svc = service({ login: { run: async () => { started(); await gate; return { status: 'logged_in' } } } })
  const first = svc.login('a.com')
  await running
  let revoked = false
  const revoke = svc.revoke('a.com').then(r => { revoked = true; return r })
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(revoked).toBe(false)
  release()
  expect((await first).ok).toBe(true)
  expect((await revoke).ok).toBe(true)
  expect((await svc.login('a.com')).code).toBe('grant_missing')
  expect((await svc.listAllowed()).ok).toBe(true)
})
it('bounds preflight with the same deadline and releases the grant queue', async () => {
  await store.upsert({ ...entry, remainingUses: 1 })
  const svc = service({
    loginTimeoutMs: 20,
    login: { preflight: async (signal?: AbortSignal) => new Promise((_r, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })) },
  })
  const result = await Promise.race([svc.login('a.com'), new Promise(resolve => setTimeout(() => resolve('pending'), 200))])
  expect(result).toMatchObject({ code: 'login_timeout' })
  expect((await svc.revoke('a.com')).ok).toBe(true)
})

it('checks approved evidence before unlocking, preserves a once grant and supports fresh login', async () => {
  const existing = vi.fn(async () => true), status = vi.fn(async () => 'locked')
  const svc = service({ login: { existing }, vault: { status } })
  await store.upsert({ ...entry, success: { selector: '.account' }, remainingUses: 1 })
  expect(await svc.login('a.com', 'edge')).toMatchObject({ ok: true })
  expect(status).not.toHaveBeenCalled()
  expect((await store.get('a.com'))?.remainingUses).toBe(1)
  expect(await svc.login('a.com', 'edge', true)).toMatchObject({ code: 'vault_locked' })
  await store.upsert({ ...entry, success: { selector: '.account' }, remainingUses: 0 })
  expect(await svc.login('a.com')).toMatchObject({ code: 'grant_exhausted' })
  expect(existing).toHaveBeenCalledTimes(1)
})
it('tracks previously unused permanent grants on first credential request', async () => {
  const svc = service({ login: { run: async (_: unknown, creds: () => Promise<unknown>) => { await creds(); return { status: 'logged_in' } } } })
  await svc.requestAllow('a.com', entry.loginUrl, 'A')
  expect((await svc.listAllowed()).message).toContain('permanent (unused)')
  expect((await svc.login('a.com')).ok).toBe(true)
  expect((await svc.listAllowed()).message).not.toContain('unused')
})

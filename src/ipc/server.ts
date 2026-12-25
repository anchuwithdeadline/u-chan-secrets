import net from 'node:net'
import type { ApprovalMode, ControlApi, CoreApi, Selectors, ToolResult } from '../core/types.js'
import { FrameReader, FrameTooLarge, encode, type Method, type Response } from './protocol.js'
import { isResultCode } from '../core/types.js'
import { validOptions } from '../core/policy.js'
import { aliasSchema, batchSchema, connectionRequestSchema, snowflake, type DiscordApi } from '../discord/policy.js'
import { identitySchema, idSchema, type CoordinatedUpdateApi } from '../service/update/protocol.js'
import { githubProposalSchema, githubReadSchema, githubCreateSchema, type GithubApi } from '../github/policy.js'
import type { AgentUnlockApi } from '../core/types.js'

type Api = CoreApi & ControlApi & Partial<DiscordApi & CoordinatedUpdateApi & GithubApi & AgentUnlockApi>
type Params = Record<string, unknown>
const BAD = Symbol('bad')

const str = (v: unknown): v is string => typeof v === 'string'
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const SELECTOR_KEYS = ['username', 'password', 'submit', 'otp']
const selectorsOf = (v: unknown): Selectors | undefined | typeof BAD => {
  if (v === undefined) return undefined
  if (!isObj(v)) return BAD
  for (const [k, x] of Object.entries(v)) if (!SELECTOR_KEYS.includes(k) || !str(x)) return BAD
  return v as Selectors
}

const handlers: Record<Method, (api: Api, p: Params) => Promise<ToolResult> | typeof BAD> = {
  request_unlock:(api,p)=>Object.keys(p).length===0?api.requestUnlock?.()??Promise.resolve({ok:false,message:'agent unlock unavailable; update the service'}):BAD,
  github_request_allow:(api,p)=>Object.keys(p).length===1&&githubProposalSchema.safeParse(p.proposal).success?api.githubRequestAllow?.(p.proposal)??Promise.resolve({ok:false,message:'GitHub broker unavailable'}):BAD,
  github_list_allowed:(api,p)=>Object.keys(p).length===0?api.githubListAllowed?.()??Promise.resolve({ok:false,message:'GitHub broker unavailable'}):BAD,
  github_read:(api,p)=>Object.keys(p).length===2&&aliasSchema.safeParse(p.alias).success&&githubReadSchema.safeParse(p.request).success?api.githubRead?.(p.alias as string,p.request)??Promise.resolve({ok:false,message:'GitHub broker unavailable'}):BAD,
  github_create:(api,p)=>Object.keys(p).length===2&&aliasSchema.safeParse(p.alias).success&&githubCreateSchema.safeParse(p.operation).success?api.githubCreate?.(p.alias as string,p.operation)??Promise.resolve({ok:false,message:'GitHub broker unavailable'}):BAD,
  github_revoke:(api,p)=>Object.keys(p).length===1&&aliasSchema.safeParse(p.alias).success?api.githubRevoke?.(p.alias as string)??Promise.resolve({ok:false,message:'GitHub broker unavailable'}):BAD,
  plan_update:api=>api.planUpdate?.()??Promise.resolve({ok:false,message:'coordinated updater unavailable'}),
  begin_update:(api,p)=>identitySchema.safeParse(p.target).success?api.beginUpdate?.(p.target as import('../service/update/protocol.js').ReleaseIdentity)??Promise.resolve({ok:false,message:'coordinated updater unavailable'}):BAD,
  update_status:(api,p)=>idSchema.safeParse(p.id).success?api.updateStatus?.(p.id as string)??Promise.resolve({ok:false,message:'coordinated updater unavailable'}):BAD,
  activate_update:(api,p)=>idSchema.safeParse(p.id).success?api.activateUpdate?.(p.id as string)??Promise.resolve({ok:false,message:'coordinated updater unavailable'}):BAD,
  confirm_update_ready:(api,p)=>idSchema.safeParse(p.id).success?api.confirmUpdateReady?.(p.id as string)??Promise.resolve({ok:false,message:'coordinated updater unavailable'}):BAD,
  discord_request_allow: (api, p) => connectionRequestSchema.safeParse(p.proposal).success ? api.discordRequestAllow?.(p.proposal) ?? Promise.resolve({ ok: false, message: 'Discord broker unavailable' }) : BAD,
  discord_list_allowed: api => api.discordListAllowed?.() ?? Promise.resolve({ ok: false, message: 'Discord broker unavailable' }),
  discord_inspect: (api, p) => aliasSchema.safeParse(p.alias).success && (p.memberId === undefined || snowflake.safeParse(p.memberId).success) && (p.page === undefined || (Number.isInteger(p.page) && (p.page as number) >= 0 && (p.page as number) <= 999)) ? api.discordInspect?.(p.alias as string, p.memberId as string | undefined, p.page as number | undefined) ?? Promise.resolve({ ok: false, message: 'Discord broker unavailable' }) : BAD,
  discord_apply: (api, p) => aliasSchema.safeParse(p.alias).success && batchSchema.safeParse(p.operations).success ? api.discordApply?.(p.alias as string, p.operations) ?? Promise.resolve({ ok: false, message: 'Discord broker unavailable' }) : BAD,
  discord_revoke: (api, p) => aliasSchema.safeParse(p.alias).success ? api.discordRevoke?.(p.alias as string) ?? Promise.resolve({ ok: false, message: 'Discord broker unavailable' }) : BAD,
  capabilities: api => api.capabilities ? api.capabilities() : Promise.resolve({ ok: false, message: 'unknown method' }),
  diagnose: api => api.diagnose(),
  manage: api => api.manage(),
  sessions: (api, p) => {
    if (!api.sessions || (p.browser !== 'chrome' && p.browser !== 'edge') ||
        (p.clearHost !== undefined && !str(p.clearHost)) || Object.keys(p).some(k => k !== 'browser' && k !== 'clearHost')) return BAD
    return api.sessions(p.browser, p.clearHost)
  },
  login: (api, p) => {
    if (!str(p.domain) || (p.browser !== undefined && p.browser !== 'chrome' && p.browser !== 'edge') ||
        (p.fresh !== undefined && typeof p.fresh !== 'boolean')) return BAD
    if (p.fresh) return api.login(p.domain, p.browser, true)
    return p.browser ? api.login(p.domain, p.browser) : api.login(p.domain)
  },
  request_allow: (api, p) => {
    const sel = selectorsOf(p.selectors)
    if (sel === BAD || !str(p.domain) || !str(p.loginUrl) || !str(p.item)) return BAD
    if (p.options !== undefined) {
      if (!validOptions(p.options)) return BAD
      return api.requestAllow(p.domain, p.loginUrl, p.item, sel, p.options)
    }
    return api.requestAllow(p.domain, p.loginUrl, p.item, sel)
  },
  revoke: (api, p) => (str(p.domain) ? api.revoke(p.domain) : BAD),
  list_allowed: api => api.listAllowed(),
  status: api => api.status(),
  unlock: api => api.unlock(),
  lock: api => api.lock(),
  set_mode: (api, p) => (p.mode === 'easy' || p.mode === 'hardcore' ? api.setMode(p.mode as ApprovalMode) : BAD),
  import_v1: (api, p) => (Array.isArray(p.entries) ? api.importV1(p.entries) : BAD),
  audit: (api, p) => {
    if (p.limit !== undefined && (!Number.isInteger(p.limit) || (p.limit as number) <= 0)) return BAD
    return api.audit(p.limit as number | undefined)
  },
  update: api => api.update(),
}

async function dispatch(api: Api, msg: unknown): Promise<Response> {
  if (!isObj(msg) || !Number.isInteger(msg.id) || !str(msg.method) || !isObj(msg.params)) {
    return { id: 0, ok: false, message: 'bad request' }
  }
  const id = msg.id as number
  if (!Object.hasOwn(handlers, msg.method)) return { id, ok: false, message: 'unknown method' }
  try {
    const r = handlers[msg.method as Method](api, msg.params)
    if (r === BAD) return { id, ok: false, message: 'bad request' }
    const { ok, message, code } = await r
    return { id, ok, message, ...(isResultCode(code) ? { code } : {}) }
  } catch {
    return { id, ok: false, message: 'internal error' }
  }
}

export function startIpcServer(
  path: string,
  api: Api,
  opts: { authorize?: (socket: net.Socket) => Promise<boolean>; beforeRequest?:()=>Promise<void>; admission?:{enter(method:string):(()=>void)|null}; afterResponse?:(method:string,params:Record<string,unknown>)=>Promise<void> } = {},
): Promise<net.Server> {
  const server = net.createServer(socket => {
    const reader = new FrameReader()
    let chain: Promise<void> = Promise.resolve()
    socket.on('error', () => {})
    socket.on('data', chunk => {
      let frames: unknown[]
      try { frames = reader.push(chunk as Buffer) } catch (e) {
        if (e instanceof FrameTooLarge) socket.destroy()
        return
      }
      for (const f of frames) {
        chain = chain.then(async () => {
          const id = isObj(f) && Number.isInteger(f.id) ? (f.id as number) : 0
          let res: Response
          try {
            const allowed = opts.authorize ? await opts.authorize(socket) : true
            if (!allowed) res = { id, ok: false, message: 'caller not allowed' }
            else {
              await opts.beforeRequest?.()
              const method=isObj(f)&&str(f.method)?f.method:''
              const leave=opts.admission?.enter(method)
              if(opts.admission&&!leave)res={id,ok:false,message:'update in progress; reconnect to update status before credential operations'}
              else try{res=await dispatch(api,f)}finally{leave?.()}
            }
          } catch {
            res = { id, ok: false, message: 'internal error' }
          }
          const after=()=>{if(res.ok&&isObj(f)&&str(f.method)&&isObj(f.params))void opts.afterResponse?.(f.method,f.params).catch(()=>{})}
          if (!socket.destroyed) socket.write(encode(res),after)
          else after()
        })
      }
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    // Windows: the SYSTEM-owned pipe's default DACL blocks the user (EPERM). Open it; `authorize` enforces the caller SID.
    const target = process.platform === 'win32' && path.startsWith('\\\\.\\pipe\\') ? { path, readableAll: true, writableAll: true } : { path }
    server.listen(target, () => { server.off('error', reject); resolve(server) })
  })
}

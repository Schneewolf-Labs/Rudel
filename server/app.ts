/**
 * Rudel's HTTP surface: auth, the pack/asks fan-out, the halt ripcord, the Lab (Wald) panels,
 * the agent proxy and the built PWA.
 */
import { existsSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import {
  CSRF_HEADER,
  checkPassword,
  clearCookie,
  isAuthenticated,
  LoginLimiter,
  makeSessionToken,
  sessionCookie,
} from './auth'
import type { RudelConfig } from './config'
import { DirectoryService } from './directory'
import { collectAsks, collectPack } from './fanout'
import { agentHalt, FLEET_CONFIRM, fleetHalt, type HaltAction, parseHaltBody } from './halt'
import { attachInstalls } from './installs'
import {
  attachWork,
  LabService,
  MAX_QUERY_CHARS,
  TRAFFIC_UNAVAILABLE,
  WALD_SLUG_RE,
  waldFailure,
} from './lab'
import { BodyTooLargeError, proxyToAgent, readBodyCapped } from './proxy'
import { parseUpdateBody, type UpdateDeps, UpdateService } from './update'

const MAX_LOGIN_BODY_BYTES = 4096
const MAX_HALT_BODY_BYTES = 8192
const MAX_UPDATE_BODY_BYTES = 8192

/** `POST /api/agents/<slug>/halt|resume`: handled by Rudel (it logs to Wald), not proxied. */
const AGENT_HALT_RE = /^\/api\/agents\/([a-z0-9][a-z0-9_-]*)\/(halt|resume)$/i
const FLEET_HALT_RE = /^\/api\/fleet\/(halt|resume)$/
const LAB_PAGE_RE = /^\/api\/lab\/(wiki|resources)\/([^/]+)$/

/** The subset of Bun's Server the handler uses, so tests can pass a stub. */
export interface ServerLike {
  requestIP(req: Request): { address: string } | null
  timeout(req: Request, seconds: number): void
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } })
}

function withSecurity(res: Response): Response {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!res.headers.has(k)) res.headers.set(k, v)
  }
  return res
}

export interface AppDeps {
  /** Command runner, agent client and timings for Update all (tests pass fakes). */
  update?: UpdateDeps
}

export function createApp(
  config: RudelConfig,
  directory = new DirectoryService(config),
  deps: AppDeps = {},
) {
  const limiter = new LoginLimiter()
  const lab = new LabService(config.wald, directory)
  const updates = new UpdateService(config, directory, deps.update)

  /** Read a small JSON body; an empty body is `null`. Returns a Response on bad input. */
  async function readJsonBody(req: Request, max: number): Promise<unknown | Response> {
    let raw: Uint8Array
    try {
      raw = await readBodyCapped(req, max)
    } catch (err) {
      if (err instanceof BodyTooLargeError) return json(413, { error: 'request body too large' })
      throw err
    }
    const text = new TextDecoder().decode(raw).trim()
    if (!text) return null
    try {
      return JSON.parse(text) as unknown
    } catch {
      return json(400, { error: 'expected a JSON body' })
    }
  }

  async function halt(req: Request, action: HaltAction, slug: string | null): Promise<Response> {
    const raw = await readJsonBody(req, MAX_HALT_BODY_BYTES)
    if (raw instanceof Response) return raw
    const body = parseHaltBody(raw)
    if (typeof body === 'string') return json(400, { error: body })
    if (slug === null) {
      // The fleet ripcord can't fire by accident: it needs a reason (to halt) and an
      // explicit confirmation string.
      if (action === 'halt' && !body.reason) {
        return json(400, { error: 'a reason is required to halt the fleet' })
      }
      if (body.confirm !== FLEET_CONFIRM[action]) {
        return json(400, { error: `confirm must be "${FLEET_CONFIRM[action]}"` })
      }
      return json(200, await fleetHalt(config, await directory.get(), action, body.reason))
    }
    const target = await directory.find(slug)
    if (!target) return json(404, { error: `unknown agent '${slug}'` })
    return json(200, await agentHalt(config, target, action, body.reason))
  }

  async function labRoute<T>(fn: () => Promise<T>): Promise<Response> {
    try {
      return json(200, await fn())
    } catch (err) {
      const f = waldFailure(err)
      return json(f.status, { error: f.error })
    }
  }

  async function labApi(req: Request, url: URL): Promise<Response> {
    if (req.method !== 'GET') return json(405, { error: 'method not allowed' })
    const p = url.pathname
    if (p === '/api/lab/work') return labRoute(() => lab.work())
    if (p === '/api/lab/decisions') return labRoute(() => lab.decisions())
    if (p === '/api/lab/traffic') return json(200, TRAFFIC_UNAVAILABLE)
    if (p === '/api/lab/search') {
      const q = (url.searchParams.get('q') ?? '').trim()
      if (!q) return json(400, { error: 'q is required' })
      if (q.length > MAX_QUERY_CHARS) return json(400, { error: 'query too long' })
      return labRoute(() => lab.search(q))
    }
    const m = LAB_PAGE_RE.exec(p)
    if (m) {
      let slug: string
      try {
        slug = decodeURIComponent(m[2] as string)
      } catch {
        return json(400, { error: 'bad slug' })
      }
      if (!WALD_SLUG_RE.test(slug)) return json(400, { error: 'bad slug' })
      return m[1] === 'wiki'
        ? labRoute(() => lab.wikiPage(slug))
        : labRoute(() => lab.resource(slug))
    }
    return json(404, { error: 'not found' })
  }

  /** `/api/fleet/update`: start (POST), read (GET) or cancel (DELETE) the Update all job. */
  async function fleetUpdate(req: Request): Promise<Response> {
    const installs = config.installs.map((i) => ({
      name: i.name,
      host: i.host ?? 'local',
      path: i.path,
      ref: i.ref,
      agents: i.agents,
    }))
    if (req.method === 'GET') return json(200, { job: updates.current(), installs })
    if (req.method === 'DELETE') {
      if (!updates.cancel()) return json(409, { error: 'no update is running' })
      return json(200, { job: updates.current() })
    }
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' })
    const raw = await readJsonBody(req, MAX_UPDATE_BODY_BYTES)
    if (raw instanceof Response) return raw
    const chosen = parseUpdateBody(raw, config)
    if (typeof chosen === 'string') return json(400, { error: chosen })
    const job = updates.start(chosen)
    if (!job) return json(409, { error: 'an update is already running', job: updates.current() })
    return json(202, { job })
  }

  async function pack(): Promise<Response> {
    const dir = await directory.get()
    const [overview, work, heads] = await Promise.all([
      collectPack(dir),
      config.wald
        ? lab.workByOwner().then(
            (byOwner) => ({ ok: true as const, byOwner }),
            (err: unknown) => ({ ok: false as const, error: waldFailure(err).error }),
          )
        : Promise.resolve({ ok: false as const, error: null }),
      updates.heads.get(),
    ])
    const withWork = attachWork(overview, work)
    return json(200, {
      ...withWork,
      agents: attachInstalls(withWork.agents, config.installs, heads),
      update_running: updates.running(),
    })
  }

  async function login(req: Request, server: ServerLike): Promise<Response> {
    const ip = server.requestIP(req)?.address ?? 'unknown'
    const now = Date.now()
    if (limiter.blocked(ip, now)) {
      const wait = limiter.retryAfterSeconds(ip, now)
      return json(
        429,
        { error: 'too many attempts; wait a minute' },
        { 'retry-after': String(wait) },
      )
    }
    let raw: Uint8Array
    try {
      raw = await readBodyCapped(req, MAX_LOGIN_BODY_BYTES)
    } catch (err) {
      if (err instanceof BodyTooLargeError) return json(413, { error: 'request body too large' })
      throw err
    }
    let body: { password?: unknown }
    try {
      body = JSON.parse(new TextDecoder().decode(raw)) as { password?: unknown }
    } catch {
      return json(400, { error: 'expected JSON { password }' })
    }
    if (!checkPassword(config, body?.password)) {
      limiter.fail(ip)
      return json(401, { error: 'wrong password' })
    }
    limiter.reset(ip)
    return json(
      200,
      { ok: true },
      { 'set-cookie': sessionCookie(config, makeSessionToken(config)) },
    )
  }

  async function api(req: Request, url: URL, server: ServerLike): Promise<Response> {
    if (!isAuthenticated(config, req)) return json(401, { error: 'unauthorized' })
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.get(CSRF_HEADER) !== '1') {
      return json(403, { error: `missing ${CSRF_HEADER} header` })
    }
    const p = url.pathname
    if (req.method === 'GET' && p === '/api/agents') {
      const dir = await directory.get()
      return json(200, { agents: dir.targets.map((t) => t.agent), wald_error: dir.wald_error })
    }
    if (req.method === 'GET' && p === '/api/pack') return pack()
    if (p === '/api/fleet/update') return fleetUpdate(req)
    if (req.method === 'GET' && p === '/api/asks') {
      return json(200, await collectAsks(await directory.get()))
    }
    if (req.method === 'POST') {
      const fleet = FLEET_HALT_RE.exec(p)
      if (fleet) return halt(req, fleet[1] as HaltAction, null)
      const one = AGENT_HALT_RE.exec(p)
      if (one) return halt(req, (one[2] as string).toLowerCase() as HaltAction, one[1] as string)
    }
    if (p === '/api/lab' || p.startsWith('/api/lab/')) return labApi(req, url)
    if (p.startsWith('/api/agents/')) {
      return proxyToAgent(req, url, directory, { onStream: () => server.timeout(req, 0) })
    }
    return json(404, { error: 'not found' })
  }

  function serveStatic(url: URL): Response {
    const root = config.server.staticDir
    let rel: string
    try {
      rel = decodeURIComponent(url.pathname)
    } catch {
      return new Response('bad request', { status: 400 })
    }
    const file = normalize(join(root, rel))
    const inside = file === root || file.startsWith(root.endsWith(sep) ? root : root + sep)
    let target = inside && existsSync(file) && statSync(file).isFile() ? file : null
    // SPA: unknown paths without an extension get the app shell.
    if (!target && inside && !extname(rel)) {
      const index = join(root, 'index.html')
      if (existsSync(index)) target = index
    }
    if (!target) return new Response('not found', { status: 404 })
    const name = target.slice(root.length)
    let cache = 'no-cache'
    if (name.startsWith(`${sep}assets${sep}`)) cache = 'public, max-age=31536000, immutable'
    return new Response(Bun.file(target), {
      headers: {
        'content-type': MIME[extname(target)] ?? 'application/octet-stream',
        'cache-control': cache,
      },
    })
  }

  async function auth(req: Request, path: string, server: ServerLike): Promise<Response> {
    if (path === '/auth/login') {
      if (req.method !== 'POST') return json(405, { error: 'method not allowed' })
      return login(req, server)
    }
    if (path === '/auth/logout') {
      if (req.method !== 'POST') return json(405, { error: 'method not allowed' })
      if (req.headers.get(CSRF_HEADER) !== '1') {
        return json(403, { error: `missing ${CSRF_HEADER} header` })
      }
      return json(200, { ok: true }, { 'set-cookie': clearCookie(config) })
    }
    if (path === '/auth/me') {
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' })
      return json(200, { authenticated: isAuthenticated(config, req) })
    }
    return json(404, { error: 'not found' })
  }

  async function handle(req: Request, server: ServerLike): Promise<Response> {
    const url = new URL(req.url)
    const p = url.pathname
    if (p === '/auth' || p.startsWith('/auth/')) return auth(req, p, server)
    if (p === '/api' || p.startsWith('/api/')) return api(req, url, server)
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return new Response('method not allowed', { status: 405 })
    }
    return serveStatic(url)
  }

  return {
    directory,
    updates,
    async fetch(req: Request, server: ServerLike): Promise<Response> {
      try {
        return withSecurity(await handle(req, server))
      } catch (err) {
        console.error('[rudel]', err)
        return withSecurity(json(500, { error: 'internal server error' }))
      }
    },
  }
}

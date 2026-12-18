/** Fake egirl and Wald servers on port 0 for the server tests. */
import type { Server } from 'bun'
import type { AppDeps } from '../server/app'
import { parseConfig, type RudelConfig } from '../server/config'

export interface FakeEgirlOptions {
  name: string
  token?: string
  model?: string
  contextManagedBy?: string | null
  asks?: unknown[]
  /** Paginate /asks in pages of this size, to test cursor following. */
  asksPageSize?: number
  sessions?: unknown[]
  /** Milliseconds to wait before answering any request (to trigger timeouts). */
  delayMs?: number
  /** Return a 302 redirect to this Location on every request. */
  redirectTo?: string
  features?: string[]
  /**
   * The halt switch (egirl #354). Unset: the agent predates it and /halt is a 404, like most
   * of the pack today. Set: GET /halt, POST /halt and POST /resume work and mutate it.
   */
  halt?: { halted: boolean; reason?: string | null }
  /** Answer every /halt and /resume request with this status (e.g. 403 for a chat token). */
  haltStatus?: number
  /** `/info` version (egirl #358). Unset: an older egirl with no version. Mutable. */
  version?: { release?: string; commit: string | null; started_at?: number }
  /**
   * Drain (egirl #358). Unset: /drain is a 404. Set: POST /drain opens a drain, and after
   * `restartMs` the "process" comes back running `restartTo`.
   */
  drain?: { restartTo: string; restartMs?: number }
}

export interface FakeEgirl {
  server: Server<undefined>
  url: string
  requests: Array<{ method: string; path: string; auth: string | null; body: string }>
  stop(): void
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function fakeEgirl(opts: FakeEgirlOptions): FakeEgirl {
  const requests: FakeEgirl['requests'] = []
  const drainState = { active: false, generation: 0, outcome: null as string | null }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url)
      const body = req.method === 'POST' || req.method === 'DELETE' ? await req.text() : ''
      requests.push({
        method: req.method,
        path: url.pathname + url.search,
        auth: req.headers.get('authorization'),
        body,
      })
      if (opts.delayMs) await sleep(opts.delayMs)
      if (opts.redirectTo) {
        return new Response(null, { status: 302, headers: { location: opts.redirectTo } })
      }
      if (opts.token && req.headers.get('authorization') !== `Bearer ${opts.token}`) {
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      }
      const p = url.pathname
      if (p === '/drain') {
        const d = opts.drain
        if (!d) return Response.json({ error: 'not found' }, { status: 404 })
        const st = drainState
        if (req.method === 'POST') {
          st.active = true
          st.generation += 1
          st.outcome = null
          setTimeout(() => {
            if (!st.active) return
            st.active = false
            st.outcome = 'restarted'
            if (opts.version) opts.version.commit = d.restartTo
          }, d.restartMs ?? 30)
        } else if (req.method === 'DELETE' && st.active) {
          st.active = false
          st.outcome = 'cancelled'
        }
        return Response.json({ ...st, draining_here: st.active, waiting_on: [] })
      }
      if (p === '/halt' || p === '/resume') {
        if (opts.haltStatus) {
          return Response.json({ error: 'admin scope required' }, { status: opts.haltStatus })
        }
        const h = opts.halt
        const ok = (req.method === 'GET' && p === '/halt') || req.method === 'POST'
        if (!h || !ok) return Response.json({ error: 'not found' }, { status: 404 })
        if (req.method === 'POST') {
          const reason = body ? ((JSON.parse(body) as { reason?: string }).reason ?? null) : null
          if (p === '/halt' && !h.halted) Object.assign(h, { halted: true, reason, at: Date.now() })
          if (p === '/resume' && h.halted)
            Object.assign(h, { halted: false, reason, at: Date.now() })
        }
        return Response.json({
          halted: h.halted,
          at: (h as { at?: number }).at ?? null,
          by: 'api',
          reason: h.reason ?? null,
          source: 'local',
        })
      }
      if (p === '/info') {
        return Response.json({
          name: opts.name,
          api: { version: 1, features: opts.features ?? ['chat.stream', 'sessions', 'asks'] },
          model: opts.model ?? 'fake-27b',
          context_managed_by: opts.contextManagedBy ?? null,
          ...(opts.version && { version: { release: '1.0.0', started_at: 1, ...opts.version } }),
        })
      }
      if (p === '/asks') {
        const all = opts.asks ?? []
        const size = opts.asksPageSize ?? all.length
        const start = Number(url.searchParams.get('cursor') ?? 0)
        const page = all.slice(start, start + Math.max(size, 1))
        const next = start + page.length < all.length ? String(start + page.length) : null
        return Response.json({ asks: page, next_cursor: next })
      }
      if (p === '/sessions') {
        return Response.json({ sessions: opts.sessions ?? [], next_cursor: null })
      }
      if (p.startsWith('/sessions/') && p.endsWith('/events')) {
        return sse([{ t: 'idle', v: null }], { ids: true })
      }
      if (p.startsWith('/asks/') && p.endsWith('/reply')) {
        return Response.json({ ok: true, delivered: true })
      }
      if (p === '/chat') {
        const msg = (JSON.parse(body) as { message: string }).message
        return sse(
          [
            { t: 'run_start', v: { message: msg } },
            { t: 'token', v: 'Hel' },
            { t: 'token', v: 'lo' },
            { t: 'run_end', v: { content: 'Hello', aborted: false } },
          ],
          { gapMs: 30 },
        )
      }
      return Response.json({ error: 'not found' }, { status: 404 })
    },
  })
  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  }
}

/** An SSE response that writes frames with a pause between them (to prove streaming). */
export function sse(frames: unknown[], opts: { gapMs?: number; ids?: boolean } = {}): Response {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    async start(ctrl) {
      ctrl.enqueue(enc.encode(': open\n\n'))
      let n = 0
      for (const f of frames) {
        if (opts.gapMs) await sleep(opts.gapMs)
        const id = opts.ids ? `id: s-${++n}\n` : ''
        ctrl.enqueue(enc.encode(`${id}data: ${JSON.stringify(f)}\n\n`))
      }
      ctrl.close()
    },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  })
}

export interface FakeWaldOptions {
  token?: string
  /** Answer every request with this status. */
  status?: number
  redirectTo?: string
  /** Fail single routes: `'GET /decisions': 500`. Keys are method, space, pathname. */
  fail?: Record<string, number>
  /** Active work (GET /work without status). */
  work?: unknown[]
  /** Backlog items, or 'unsupported' for a Wald without #20 (status=backlog is a 422). */
  backlog?: unknown[] | 'unsupported'
  decisions?: unknown[]
  search?: unknown[]
  wiki?: unknown[]
  resources?: unknown[]
}

export interface FakeWald {
  url: string
  auths: Array<string | null>
  requests: Array<{ method: string; path: string; body: string }>
  /** Bodies POSTed to /decisions. */
  logged: Array<Record<string, unknown>>
  stop(): void
}

export function fakeWald(agents: unknown[], opts: FakeWaldOptions = {}): FakeWald {
  const auths: Array<string | null> = []
  const requests: FakeWald['requests'] = []
  const logged: FakeWald['logged'] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const body = req.method === 'POST' ? await req.text() : ''
      auths.push(req.headers.get('authorization'))
      requests.push({ method: req.method, path: url.pathname + url.search, body })
      if (opts.redirectTo) {
        return new Response(null, { status: 302, headers: { location: opts.redirectTo } })
      }
      if (opts.status) return Response.json({ detail: 'boom' }, { status: opts.status })
      if (opts.token && req.headers.get('authorization') !== `Bearer ${opts.token}`) {
        return Response.json({ detail: 'authentication required' }, { status: 401 })
      }
      const p = url.pathname
      const forced = opts.fail?.[`${req.method} ${p}`]
      if (forced) return Response.json({ detail: 'forced failure' }, { status: forced })
      if (p === '/agents') return Response.json(agents)
      if (p === '/work') {
        const status = url.searchParams.get('status')
        if (status === 'backlog') {
          if (opts.backlog === 'unsupported' || opts.backlog === undefined) {
            return Response.json({ detail: "invalid status 'backlog'" }, { status: 422 })
          }
          return Response.json(opts.backlog)
        }
        return Response.json(opts.work ?? [])
      }
      if (p === '/decisions' && req.method === 'POST') {
        const d = JSON.parse(body) as Record<string, unknown>
        logged.push(d)
        return Response.json({ id: crypto.randomUUID(), ...d }, { status: 201 })
      }
      if (p === '/decisions') return Response.json(opts.decisions ?? [])
      if (p === '/search') {
        return Response.json({ query: url.searchParams.get('q'), hits: opts.search ?? [] })
      }
      if (p === '/wiki') return Response.json(opts.wiki ?? [])
      if (p === '/resources') return Response.json(opts.resources ?? [])
      const page = /^\/(wiki|resources)\/([^/]+)$/.exec(p)
      if (page) {
        const list = (page[1] === 'wiki' ? opts.wiki : opts.resources) ?? []
        const slug = decodeURIComponent(page[2] as string)
        const hit = list.find((x) => (x as { slug?: string }).slug === slug)
        if (hit) return Response.json(hit)
        return Response.json({ detail: `'${slug}' not found` }, { status: 404 })
      }
      return Response.json({ detail: 'Not Found' }, { status: 404 })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    auths,
    requests,
    logged,
    stop: () => server.stop(true),
  }
}

export function waldAgent(slug: string, extra: Record<string, unknown> = {}) {
  return {
    id: crypto.randomUUID(),
    slug,
    name: slug[0]?.toUpperCase() + slug.slice(1),
    description: `${slug} is a test agent`,
    capabilities: ['chat'],
    endpoint_url: null,
    protocol: 'mcp',
    auth: {},
    owner: 'nina',
    status: 'active',
    agent_card: {},
    created_at: '2026-11-18T00:00:00Z',
    updated_at: '2026-11-18T00:00:00Z',
    ...extra,
  }
}

export const PASSWORD = 'correct horse battery'

export function testConfig(raw: Record<string, unknown>): RudelConfig {
  return parseConfig({ auth: { password: PASSWORD, session_secret: 'test-secret' }, ...raw }, {})
}

/** Start a rudel on port 0 and log in. */
export async function rudelWithLogin(raw: Record<string, unknown>, deps: AppDeps = {}) {
  const { startServer } = await import('../server/index')
  const config = testConfig({ server: { port: 0, static_dir: '/nonexistent' }, ...raw })
  const { server, app } = startServer(config, deps)
  const base = `http://127.0.0.1:${server.port}`
  const res = await fetch(`${base}/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ password: PASSWORD }),
  })
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] as string
  const get = (path: string) => fetch(`${base}${path}`, { headers: { cookie } })
  const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-rudel': '1', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const del = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: 'DELETE', headers: { cookie, 'x-rudel': '1', ...headers } })
  return { base, cookie, get, post, del, app, stop: () => server.stop(true) }
}

/** A ServerLike stub for calling app.fetch directly. */
export const stubServer = {
  requestIP: () => ({ address: '127.0.0.1' }),
  timeout: () => {},
}

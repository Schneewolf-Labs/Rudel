/** Fake egirl and Wald servers on port 0 for the server tests. */
import type { Server } from 'bun'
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
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url)
      const body = req.method === 'POST' ? await req.text() : ''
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
      if (p === '/info') {
        return Response.json({
          name: opts.name,
          api: { version: 1, features: opts.features ?? ['chat.stream', 'sessions', 'asks'] },
          model: opts.model ?? 'fake-27b',
          context_managed_by: opts.contextManagedBy ?? null,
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

export interface FakeWald {
  url: string
  auths: Array<string | null>
  stop(): void
}

export function fakeWald(
  agents: unknown[],
  opts: { token?: string; status?: number; redirectTo?: string } = {},
): FakeWald {
  const auths: Array<string | null> = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url)
      auths.push(req.headers.get('authorization'))
      if (opts.redirectTo) {
        return new Response(null, { status: 302, headers: { location: opts.redirectTo } })
      }
      if (opts.status) return Response.json({ detail: 'boom' }, { status: opts.status })
      if (opts.token && req.headers.get('authorization') !== `Bearer ${opts.token}`) {
        return Response.json({ detail: 'authentication required' }, { status: 401 })
      }
      if (url.pathname === '/agents') return Response.json(agents)
      return Response.json({ detail: 'Not Found' }, { status: 404 })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, auths, stop: () => server.stop(true) }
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

/** A ServerLike stub for calling app.fetch directly. */
export const stubServer = {
  requestIP: () => ({ address: '127.0.0.1' }),
  timeout: () => {},
}

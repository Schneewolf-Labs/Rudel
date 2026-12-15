/** Rudel's HTTP surface: auth, the pack/asks fan-out, the agent proxy and the built PWA. */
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
import { BodyTooLargeError, proxyToAgent, readBodyCapped } from './proxy'

const MAX_LOGIN_BODY_BYTES = 4096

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

export function createApp(config: RudelConfig, directory = new DirectoryService(config)) {
  const limiter = new LoginLimiter()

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
    if (req.method === 'GET' && p === '/api/pack') {
      return json(200, await collectPack(await directory.get()))
    }
    if (req.method === 'GET' && p === '/api/asks') {
      return json(200, await collectAsks(await directory.get()))
    }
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

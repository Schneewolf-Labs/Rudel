/**
 * `/api/agents/:slug/<path>` → `<agent base URL>/<path>`, with the agent's token added
 * server-side. Bodies stream both ways unbuffered, so SSE (`POST /chat` with `stream`,
 * `GET /sessions/:id/events`) reaches the phone frame by frame.
 *
 * Only the routes a chat client needs are forwarded (egirl's `chat` device scope, minus
 * push): nothing that deletes history or reconfigures an agent goes through Rudel in v0.
 */
import type { AgentTarget, DirectoryService } from './directory'
import { authHeaders, describeFetchError } from './upstream'

const SEG = '[^/]+'
export const ALLOWED_ROUTES: Array<[method: string, pattern: RegExp]> = [
  ['GET', /^\/info$/],
  ['POST', /^\/chat$/],
  ['GET', /^\/sessions$/],
  ['GET', new RegExp(`^/sessions/${SEG}$`)],
  ['GET', new RegExp(`^/sessions/${SEG}/events$`)],
  ['GET', new RegExp(`^/sessions/${SEG}/context$`)],
  ['POST', new RegExp(`^/sessions/${SEG}/interrupt$`)],
  ['GET', /^\/asks$/],
  ['POST', new RegExp(`^/asks/${SEG}/reply$`)],
  ['POST', new RegExp(`^/asks/${SEG}/dismiss$`)],
]

/** Request headers passed to the agent. Cookies and the browser's own auth never are. */
const FORWARD_REQUEST = ['accept', 'content-type', 'last-event-id']
/** Response headers passed back. */
const FORWARD_RESPONSE = ['content-type', 'cache-control', 'retry-after']

export interface ProxyTarget {
  slug: string
  /** The agent-side path, still percent-encoded as the client sent it, e.g. `/sessions/api%3Ax`. */
  path: string
}

/** Split `/api/agents/<slug>/<rest>` from a raw (not decoded) pathname. */
export function parseProxyPath(pathname: string): ProxyTarget | null {
  const m = /^\/api\/agents\/([a-z0-9][a-z0-9_-]*)(\/.*)$/i.exec(pathname)
  if (!m) return null
  const path = m[2] as string
  // `..` can't climb out of a route that must match the allowlist exactly, but refuse
  // encoded dot segments outright rather than reason about how the agent decodes them.
  if (/(^|\/)(\.|%2e){1,2}(\/|$)/i.test(path)) return null
  return { slug: m[1] as string, path }
}

export function isAllowed(method: string, path: string): boolean {
  return ALLOWED_ROUTES.some(([m, re]) => m === method && re.test(path))
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

export interface ProxyOptions {
  /** Called for streaming responses so the server can lift its idle timeout. */
  onStream?: () => void
}

export async function proxyToAgent(
  req: Request,
  url: URL,
  directory: DirectoryService,
  opts: ProxyOptions = {},
): Promise<Response> {
  const target = parseProxyPath(url.pathname)
  if (!target) return json(404, { error: 'not found' })
  if (!isAllowed(req.method, target.path)) {
    return json(403, { error: `rudel does not forward ${req.method} ${target.path}` })
  }
  const agent = await directory.find(target.slug)
  if (!agent) return json(404, { error: `unknown agent '${target.slug}'` })
  if (!agent.baseUrl) {
    return json(503, {
      error: `agent '${target.slug}' is unreachable: ${agent.agent.unreachable_reason}`,
    })
  }
  return forward(req, url, target, agent, opts)
}

async function forward(
  req: Request,
  url: URL,
  target: ProxyTarget,
  agent: AgentTarget,
  opts: ProxyOptions,
): Promise<Response> {
  const headers: Record<string, string> = { ...authHeaders(agent) }
  for (const h of FORWARD_REQUEST) {
    const v = req.headers.get(h)
    if (v) headers[h] = v
  }

  // Abort upstream when the phone goes away, and, until the agent sends headers, after the
  // agent's timeout. POST /chat as JSON holds its headers for the whole run, so it gets no
  // header timeout: the client decides how long to wait.
  const ctrl = new AbortController()
  const onClientAbort = () => ctrl.abort(req.signal.reason)
  req.signal.addEventListener('abort', onClientAbort, { once: true })
  const isChat = req.method === 'POST' && target.path === '/chat'
  let timedOut = false
  const timer = isChat
    ? undefined
    : setTimeout(() => {
        timedOut = true
        ctrl.abort()
      }, agent.timeoutMs)

  let upstream: Response
  try {
    upstream = await fetch(`${agent.baseUrl}${target.path}${url.search}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
      signal: ctrl.signal,
      redirect: 'manual',
    })
  } catch (err) {
    clearTimeout(timer)
    req.signal.removeEventListener('abort', onClientAbort)
    const e = timedOut
      ? describeFetchError(Object.assign(new Error('timeout'), { name: 'TimeoutError' }), agent)
      : describeFetchError(err, agent)
    return json(e.status, { error: `agent '${target.slug}': ${e.message}` })
  }
  clearTimeout(timer)

  const out = new Headers({ 'x-accel-buffering': 'no' })
  for (const h of FORWARD_RESPONSE) {
    const v = upstream.headers.get(h)
    if (v) out.set(h, v)
  }
  if (!out.has('cache-control')) out.set('cache-control', 'no-store')
  const isStream = (upstream.headers.get('content-type') ?? '').includes('text/event-stream')
  if (isStream) opts.onStream?.()

  // An agent 401 means rudel's token for it is wrong; that's not the phone's session expiring,
  // so don't let the app mistake it for one and bounce the lead to the login screen.
  if (upstream.status === 401) {
    await upstream.body?.cancel()
    return json(502, { error: `agent '${target.slug}' rejected rudel's token (401)` })
  }

  return new Response(upstream.body, { status: upstream.status, headers: out })
}

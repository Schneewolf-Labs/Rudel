/** Calls to the rudel server. Same origin; the session is an HttpOnly cookie. */
import { type Frame, readFrames } from './sse'

export interface PackAgent {
  slug: string
  name: string
  description: string
  capabilities: string[]
  protocol: string | null
  owner: string | null
  status: string
  last_seen_at?: string | null
  runtime?: { operator: string | null; model: string | null } | null
  source: 'wald' | 'config'
  reachable: boolean
  unreachable_reason: string | null
}

export interface PackEntry extends PackAgent {
  online: boolean
  info: {
    name: string | null
    operator: string | null
    model: string | null
    features: string[]
  } | null
  busy: boolean | null
  busy_sessions: string[]
  pending_asks: number | null
  error: string | null
}

export interface Ask {
  id: string
  agent: string
  agent_name: string
  from?: string
  question?: string
  kind?: string
  asked_at?: number | null
  instance?: string
  session_id?: string | null
  asker?: string
  answers?: string[]
  permission?: {
    backend?: string
    tool?: string
    command?: string | null
    input?: unknown
    reason?: string
    supervisor_reason?: string
    working_dir?: string
  }
  task?: { id: string; name: string }
}

export interface AgentError {
  agent: string
  agent_name: string
  error: string
}

export interface SessionRow {
  id: string
  channel: string
  message_count: number
  last_active_at: number | null
  busy: boolean
}

export interface SessionDetail {
  session_id: string
  message_count: number
  busy: boolean
  messages: Array<{ role: string; content: unknown }>
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

let onUnauthorized: () => void = () => {}
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn
}

async function request(method: string, path: string, body?: unknown, signal?: AbortSignal) {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (method !== 'GET') {
    headers['x-rudel'] = '1'
    headers['content-type'] = 'application/json'
  }
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
    signal,
  })
  if (res.status === 401 && path.startsWith('/api/')) onUnauthorized()
  return res
}

async function errorOf(res: Response): Promise<ApiError> {
  let msg = `${res.status} ${res.statusText}`
  try {
    const b = (await res.json()) as { error?: unknown }
    if (typeof b.error === 'string') msg = b.error
  } catch {
    // not JSON
  }
  return new ApiError(msg, res.status)
}

export async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await request('GET', path, undefined, signal)
  if (!res.ok) throw await errorOf(res)
  return (await res.json()) as T
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await request('POST', path, body)
  if (!res.ok) throw await errorOf(res)
  return (await res.json()) as T
}

/** Open an SSE route (GET or POST) and feed its frames to `onFrame` until it closes. */
export async function stream(
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  onFrame: (f: Frame) => void,
  signal: AbortSignal,
): Promise<void> {
  const res = await request(method, path, body, signal)
  if (!res.ok) throw await errorOf(res)
  if (!res.body) throw new ApiError('empty response', 502)
  await readFrames(res.body, onFrame)
}

export const agentPath = (slug: string, rest: string) =>
  `/api/agents/${encodeURIComponent(slug)}${rest}`

/**
 * egirl URL-decodes session ids in paths but matches ask ids raw (src/api/console.ts), and a
 * parked task's ask id is `task:<id>`. So keep `:` literal (it is legal in a path segment) and
 * encode the rest.
 */
export const askPath = (slug: string, askId: string, action: 'reply' | 'dismiss') =>
  agentPath(slug, `/asks/${encodeURIComponent(askId).replace(/%3A/gi, ':')}/${action}`)

export const sessionPath = (slug: string, sessionId: string, rest = '') =>
  agentPath(slug, `/sessions/${encodeURIComponent(sessionId)}${rest}`)

export async function login(password: string): Promise<void> {
  const res = await fetch('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
    credentials: 'same-origin',
  })
  if (!res.ok) throw await errorOf(res)
}

export async function logout(): Promise<void> {
  await fetch('/auth/logout', {
    method: 'POST',
    headers: { 'x-rudel': '1' },
    credentials: 'same-origin',
  })
}

export async function checkSession(): Promise<boolean> {
  const res = await fetch('/auth/me', { credentials: 'same-origin' })
  if (!res.ok) return false
  return ((await res.json()) as { authenticated?: boolean }).authenticated === true
}

export function newSessionId(): string {
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
  return `api:rudel-${rand}`
}

export function timeAgo(ms: number | null | undefined, now = Date.now()): string {
  if (typeof ms !== 'number') return ''
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

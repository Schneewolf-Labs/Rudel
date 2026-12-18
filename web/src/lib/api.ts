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
  /** egirl's halt switch; null when unknown. */
  halt: HaltState | null
  /** False: the agent's egirl predates the ripcord (GET /halt was a 404). */
  halt_supported: boolean | null
  /** The agent's in-progress / blocked items on Wald's work board. */
  work?: WorkItem[]
  /** The build it runs (/info version); null when offline or on an egirl without it. */
  version?: AgentVersion | null
  /** The [[installs]] checkout it runs from, or null when it isn't on one. */
  install?: { name: string; head: string | null; head_error: string | null } | null
  /** True: it runs a different commit than its checkout has on disk. Null: unknown. */
  stale?: boolean | null
  error: string | null
}

export interface AgentVersion {
  release: string | null
  commit: string | null
  started_at: number | null
}

export interface PackResponse {
  agents: PackEntry[]
  wald_error: string | null
  work_error?: string | null
  update_running?: boolean
}

// --- Update all (server/update.ts) ---

export type UpdateAgentState =
  | 'waiting'
  | 'draining'
  | 'restarting'
  | 'updated'
  | 'skipped'
  | 'needs_manual_restart'
  | 'failed'

export type InstallStatus =
  | 'waiting'
  | 'updating'
  | 'refused'
  | 'rolled_back'
  | 'failed'
  | 'draining'
  | 'done'
  | 'stopped'
  | 'cancelled'

export type UpdateStatus = 'running' | 'succeeded' | 'partial' | 'stopped' | 'cancelled'

export interface UpdateAgentRun {
  agent: string
  agent_name: string
  state: UpdateAgentState
  detail: string | null
  from_commit: string | null
  to_commit: string | null
  started_at: number | null
  ended_at: number | null
}

export interface UpdateInstallRun {
  name: string
  host: string
  path: string
  ref: string
  status: InstallStatus
  detail: string | null
  old_commit: string | null
  new_commit: string | null
  log: Array<{ at: number; text: string }>
  agents: UpdateAgentRun[]
  started_at: number | null
  ended_at: number | null
}

export interface LogResult {
  logged: boolean
  decision_id: string | null
  log_error: string | null
}

export interface UpdateJob {
  id: string
  status: UpdateStatus
  by: string
  started_at: number
  ended_at: number | null
  stopped_reason: string | null
  cancel_requested: boolean
  installs: UpdateInstallRun[]
  wald: { start: LogResult | null; end: LogResult | null }
}

export interface InstallSummary {
  name: string
  host: string
  path: string
  ref: string
  agents: string[]
}

export interface UpdateView {
  job: UpdateJob | null
  installs: InstallSummary[]
}

/** What POST /api/fleet/update wants in `confirm` (server/update.ts UPDATE_CONFIRM). */
export const UPDATE_CONFIRM = 'update-all'

export const UPDATE_STATE_LABEL: Record<UpdateAgentState, string> = {
  waiting: 'waiting',
  draining: 'draining (waiting for idle)',
  restarting: 'restarting',
  updated: 'updated',
  skipped: 'skipped',
  needs_manual_restart: 'needs a manual restart',
  failed: 'failed',
}

export function updateStateTone(s: UpdateAgentState): 'ok' | 'warn' | 'bad' | '' {
  if (s === 'updated') return 'ok'
  if (s === 'failed') return 'bad'
  if (s === 'skipped' || s === 'needs_manual_restart' || s === 'draining' || s === 'restarting') {
    return 'warn'
  }
  return ''
}

export function installTone(s: InstallStatus): 'ok' | 'warn' | 'bad' | '' {
  if (s === 'done') return 'ok'
  if (s === 'failed' || s === 'stopped' || s === 'rolled_back') return 'bad'
  if (s === 'refused' || s === 'cancelled' || s === 'updating' || s === 'draining') return 'warn'
  return ''
}

/** First 7 hex digits, as the server shows commits. */
export function shortCommit(c: string | null | undefined): string {
  return c ? c.slice(0, 7) : '?'
}

/** "1m 05s" for a span in ms; '' when it hasn't started. */
export function duration(from: number | null, to: number | null, now = Date.now()): string {
  if (from === null) return ''
  const s = Math.max(0, Math.round(((to ?? now) - from) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

export function getUpdate(signal?: AbortSignal): Promise<UpdateView> {
  return getJson<UpdateView>('/api/fleet/update', signal)
}

export function startUpdate(installs?: string[]): Promise<{ job: UpdateJob }> {
  return postJson<{ job: UpdateJob }>('/api/fleet/update', {
    confirm: UPDATE_CONFIRM,
    ...(installs && { installs }),
  })
}

export async function cancelUpdate(): Promise<{ job: UpdateJob }> {
  const res = await request('DELETE', '/api/fleet/update')
  if (!res.ok) throw await errorOf(res)
  return (await res.json()) as { job: UpdateJob }
}

export interface HaltState {
  halted: boolean
  at: number | null
  by: string | null
  reason: string | null
  source: string | null
}

export type HaltAction = 'halt' | 'resume'

export type HaltOutcome =
  | 'halted'
  | 'already_halted'
  | 'resumed'
  | 'not_halted'
  | 'not_supported'
  | 'unreachable'
  | 'error'

export interface HaltResult {
  agent: string
  agent_name: string
  outcome: HaltOutcome
  state: HaltState | null
  error: string | null
}

export interface HaltResponse {
  action: HaltAction
  scope: 'fleet' | 'agent'
  reason: string | null
  results: HaltResult[]
  at: number
  logged: boolean
  decision_id: string | null
  log_error: string | null
}

/** What the fleet routes want in `confirm` (server/halt.ts FLEET_CONFIRM). */
export const FLEET_CONFIRM: Record<HaltAction, string> = {
  halt: 'halt-all',
  resume: 'resume-all',
}

export const OUTCOME_LABEL: Record<HaltOutcome, string> = {
  halted: 'halted',
  already_halted: 'already halted',
  resumed: 'resumed',
  not_halted: 'was running',
  not_supported: 'not supported: needs an egirl update',
  unreachable: 'unreachable',
  error: 'error',
}

/** Pill tone per outcome: did the switch end up where it was asked to go? */
export function outcomeTone(o: HaltOutcome): 'ok' | 'warn' | 'bad' {
  if (o === 'halted' || o === 'already_halted' || o === 'resumed' || o === 'not_halted') return 'ok'
  if (o === 'not_supported') return 'warn'
  return 'bad'
}

export function fleetHalt(action: HaltAction, reason: string): Promise<HaltResponse> {
  return postJson<HaltResponse>(`/api/fleet/${action}`, {
    reason: reason.trim() || undefined,
    confirm: FLEET_CONFIRM[action],
  })
}

export function agentHalt(slug: string, action: HaltAction, reason: string): Promise<HaltResponse> {
  return postJson<HaltResponse>(agentPath(slug, `/${action}`), {
    reason: reason.trim() || undefined,
  })
}

// --- Lab (Wald, via the rudel server) ---

export interface WorkItem {
  slug: string
  title: string
  owner: string | null
  owner_name: string | null
  status: string
  project: string | null
  summary: string
  blocked_on: string | null
  url: string | null
  updated_at: string | null
}

export type BoardStatus = 'in_progress' | 'blocked' | 'review' | 'backlog'

export interface WorkBoard {
  groups: Record<BoardStatus, WorkItem[]>
  other: WorkItem[]
  backlog_supported: boolean
  backlog_error: string | null
}

export interface DecisionRef {
  id: string
  title: string
}

export interface Decision {
  id: string
  title: string
  decision: string
  decided_by: string
  recorded_by: string
  tags: string[]
  context_url: string | null
  supersedes: DecisionRef | null
  superseded_by: DecisionRef | null
  created_at: string | null
}

export interface DecisionLog {
  decisions: Decision[]
  tags: string[]
  window: number
}

export type HitTarget =
  | { kind: 'wiki'; slug: string }
  | { kind: 'resource'; slug: string }
  | { kind: 'agent'; slug: string }
  | { kind: 'decision'; id: string }

export interface SearchHit {
  source_type: string
  source_id: string
  title: string
  snippet: string
  score: number
  target: HitTarget | null
}

export interface SearchResponse {
  query: string
  hits: SearchHit[]
  link_error: string | null
}

export interface WikiPage {
  slug: string
  title: string
  space: string
  content: string
  tags: string[]
  version: number | null
  updated_at: string | null
}

export interface ResourceView {
  slug: string
  name: string
  kind: string
  description: string
  docs_url: string | null
  owner: string | null
  tags: string[]
  status: string
  updated_at: string | null
}

/** Case-insensitive match of every whitespace-separated term against a decision's text. */
export function matchesDecision(d: Decision, query: string, tag: string | null): boolean {
  if (tag && !d.tags.includes(tag)) return false
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return true
  const hay = [d.title, d.decision, d.decided_by, d.recorded_by, ...d.tags].join('\n').toLowerCase()
  return terms.every((t) => hay.includes(t))
}

/** Wald's ISO timestamps as epoch ms, for timeAgo. */
export function isoMs(iso: string | null | undefined): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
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

/** Drop a page's leading `# Title` when it repeats the title shown above it. */
export function dropTitle(content: string, title: string): string {
  const m = /^\s*#\s+(.+?)\s*#*\s*(\r?\n|$)/.exec(content)
  if (m && (m[1] as string).trim().toLowerCase() === title.trim().toLowerCase()) {
    return content.slice(m[0].length)
  }
  return content
}

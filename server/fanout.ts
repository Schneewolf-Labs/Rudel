/**
 * Calls that go to every reachable agent at once: the merged asks stack (Decisions) and the
 * pack overview. Each agent has its own timeout, so one slow or dead agent costs its own
 * entry in `errors`, never the whole response.
 */
import type { AgentTarget, Directory, PackAgent } from './directory'
import { getJson, UpstreamError } from './upstream'

/** An entry of egirl's `GET /asks`. Only id, from, question and kind are stable. */
export interface EgirlAsk {
  id: string
  from?: string
  question?: string
  kind?: string
  asked_at?: number | null
  instance?: string
  session_id?: string | null
  asker?: string
  answers?: string[]
  permission?: Record<string, unknown>
  task?: { id: string; name: string }
  [extra: string]: unknown
}

export interface MergedAsk extends EgirlAsk {
  /** The Wald slug of the agent this ask lives on: reply via /api/agents/<agent>/asks/<id>. */
  agent: string
  agent_name: string
}

export interface AgentError {
  agent: string
  agent_name: string
  error: string
}

export interface AsksResponse {
  asks: MergedAsk[]
  errors: AgentError[]
  wald_error: string | null
  fetched_at: number
}

const ASKS_PAGE = 500
const ASKS_MAX_PAGES = 4

async function fetchAsks(target: AgentTarget, signal: AbortSignal): Promise<EgirlAsk[]> {
  const all: EgirlAsk[] = []
  let cursor: string | null = null
  for (let page = 0; page < ASKS_MAX_PAGES; page++) {
    const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
    const body = await getJson<{ asks?: unknown; next_cursor?: unknown }>(
      target,
      `/asks?limit=${ASKS_PAGE}${q}`,
      signal,
    )
    if (!Array.isArray(body.asks)) throw new UpstreamError('/asks returned no asks list', 502)
    for (const a of body.asks) {
      if (a && typeof a === 'object' && typeof (a as EgirlAsk).id === 'string') {
        all.push(a as EgirlAsk)
      }
    }
    cursor = typeof body.next_cursor === 'string' ? body.next_cursor : null
    if (!cursor) break
  }
  return all
}

/** Newest first. Asks without `asked_at` sort last; ties break on agent then id, for stability. */
export function sortAsks(asks: MergedAsk[]): MergedAsk[] {
  return asks.sort((a, b) => {
    const ta = typeof a.asked_at === 'number' ? a.asked_at : Number.NEGATIVE_INFINITY
    const tb = typeof b.asked_at === 'number' ? b.asked_at : Number.NEGATIVE_INFINITY
    if (ta !== tb) return tb - ta
    if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export type FanOutResult<T> =
  | { target: AgentTarget; ok: true; value: T }
  | { target: AgentTarget; ok: false; error: unknown }

/**
 * Run `fn` against every target at once. Each call gets its own deadline (the agent's
 * `timeoutMs`) as `signal`, and a failure is that agent's entry, never the whole result.
 * Results come back in `targets` order.
 */
export async function fanOut<T>(
  targets: AgentTarget[],
  fn: (t: AgentTarget, signal: AbortSignal) => Promise<T>,
): Promise<FanOutResult<T>[]> {
  const settled = await Promise.allSettled(
    targets.map((t) => fn(t, AbortSignal.timeout(t.timeoutMs))),
  )
  return settled.map((r, i) => {
    const target = targets[i] as AgentTarget
    return r.status === 'fulfilled'
      ? { target, ok: true, value: r.value }
      : { target, ok: false, error: r.reason }
  })
}

export async function collectAsks(dir: Directory): Promise<AsksResponse> {
  const reachable = dir.targets.filter((t) => t.agent.reachable)
  const results = await fanOut(reachable, fetchAsks)
  const asks: MergedAsk[] = []
  const errors: AgentError[] = []
  for (const r of results) {
    const t = r.target
    if (r.ok) {
      for (const a of r.value) asks.push({ ...a, agent: t.agent.slug, agent_name: t.agent.name })
    } else {
      errors.push({ agent: t.agent.slug, agent_name: t.agent.name, error: errorText(r.error) })
    }
  }
  return { asks: sortAsks(asks), errors, wald_error: dir.wald_error, fetched_at: Date.now() }
}

/** What `GET /info` tells us that the pack tile shows. */
export interface AgentInfoSummary {
  name: string | null
  /** Hosted operator (`claude`, `codex`, `antigravity`), or null for a local-model agent. */
  operator: string | null
  model: string | null
  features: string[]
}

/** The build a process runs (`GET /info` `version`, egirl #358). */
export interface AgentVersion {
  release: string | null
  /** Short git commit the process runs; null when the build doesn't know it. */
  commit: string | null
  /** When the process started (epoch ms). */
  started_at: number | null
}

/** Read `version` from an /info body; null for an egirl from before #358. */
export function parseVersion(info: unknown): AgentVersion | null {
  if (typeof info !== 'object' || info === null) return null
  const v = (info as Record<string, unknown>).version
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  return {
    release: typeof o.release === 'string' && o.release ? o.release : null,
    commit: typeof o.commit === 'string' && /^[0-9a-f]{4,40}$/i.test(o.commit) ? o.commit : null,
    started_at: typeof o.started_at === 'number' ? o.started_at : null,
  }
}

/** egirl's halt switch (`GET /halt`, egirl #354). */
export interface HaltState {
  halted: boolean
  /** When the switch last changed (epoch ms); null if it never has. */
  at: number | null
  /** Who changed it: `api`, `cli`, `discord:<id>`, ... */
  by: string | null
  reason: string | null
  source: string | null
}

export function parseHaltState(v: unknown): HaltState {
  if (typeof v !== 'object' || v === null || typeof (v as HaltState).halted !== 'boolean') {
    throw new UpstreamError('/halt returned no halt state', 502)
  }
  const o = v as Record<string, unknown>
  const s = (x: unknown) => (typeof x === 'string' && x ? x : null)
  return {
    halted: o.halted as boolean,
    at: typeof o.at === 'number' ? o.at : null,
    by: s(o.by),
    reason: s(o.reason),
    source: s(o.source),
  }
}

/** GET /halt on one agent. A 404 (an egirl from before the ripcord) throws like any error. */
export async function fetchHalt(t: AgentTarget, signal?: AbortSignal): Promise<HaltState> {
  return parseHaltState(await getJson<unknown>(t, '/halt', signal))
}

export interface PackEntry extends PackAgent {
  /** True when /info answered just now. */
  online: boolean
  info: AgentInfoSummary | null
  /** A run is going on one of its sessions (from GET /sessions `busy`). Null when unknown. */
  busy: boolean | null
  busy_sessions: string[]
  pending_asks: number | null
  /** The halt switch, or null when unknown (offline, or an egirl without it). */
  halt: HaltState | null
  /** False when the agent answered 404 to GET /halt: its egirl predates the ripcord. */
  halt_supported: boolean | null
  /** The build it runs, from /info; null when offline or on an egirl from before #358. */
  version: AgentVersion | null
  error: string | null
}

export interface PackResponse {
  agents: PackEntry[]
  wald_error: string | null
  fetched_at: number
}

interface SessionRow {
  id?: unknown
  busy?: unknown
}

async function probe(t: AgentTarget): Promise<PackEntry> {
  const base: PackEntry = {
    ...t.agent,
    online: false,
    info: null,
    busy: null,
    busy_sessions: [],
    pending_asks: null,
    halt: null,
    halt_supported: null,
    version: null,
    error: t.agent.reachable ? null : t.agent.unreachable_reason,
  }
  if (!t.agent.reachable) return base

  // /info first: if it fails, the agent is down and the other two would only fail slower.
  let info: Record<string, unknown>
  try {
    info = await getJson<Record<string, unknown>>(t, '/info')
  } catch (err) {
    return { ...base, error: errorText(err) }
  }
  const api = (info.api ?? {}) as { features?: unknown }
  const features = Array.isArray(api.features)
    ? api.features.filter((f): f is string => typeof f === 'string')
    : []
  const operator =
    typeof info.context_managed_by === 'string' && info.context_managed_by
      ? info.context_managed_by
      : null
  const runtime = t.agent.runtime
  // Hosted backends (claude, codex, antigravity) report egirl's local side-work model in
  // /info.model; prefer the operator's advertised runtime model from Wald when available.
  const model = operator
    ? runtime?.operator === operator && runtime.model
      ? runtime.model
      : null
    : typeof info.model === 'string' && info.model
      ? info.model
      : null
  const entry: PackEntry = {
    ...base,
    online: true,
    version: parseVersion(info),
    info: {
      name: typeof info.name === 'string' ? info.name : null,
      operator,
      model,
      features,
    },
  }

  // egirl's /info has no busy flag; a run shows as `busy` on its session. Sessions with no
  // last_active_at (a task's first run) sort last, so ask for a full page.
  // egirl doesn't list the ripcord in api.features, so ask for /halt and read a 404 as
  // "this build doesn't have it".
  const [sessions, asks, halt] = await Promise.allSettled([
    getJson<{ sessions?: SessionRow[] }>(t, '/sessions?limit=500'),
    features.includes('asks')
      ? fetchAsks(t, AbortSignal.timeout(t.timeoutMs))
      : Promise.resolve([] as EgirlAsk[]),
    fetchHalt(t),
  ])
  const problems: string[] = []
  if (sessions.status === 'fulfilled' && Array.isArray(sessions.value.sessions)) {
    entry.busy_sessions = sessions.value.sessions
      .filter((s) => s.busy === true && typeof s.id === 'string')
      .map((s) => s.id as string)
    entry.busy = entry.busy_sessions.length > 0
  } else if (sessions.status === 'rejected') {
    problems.push(`sessions: ${errorText(sessions.reason)}`)
  }
  if (asks.status === 'fulfilled') entry.pending_asks = asks.value.length
  else problems.push(`asks: ${errorText(asks.reason)}`)
  if (halt.status === 'fulfilled') {
    entry.halt = halt.value
    entry.halt_supported = true
  } else if (halt.reason instanceof UpstreamError && halt.reason.status === 404) {
    entry.halt_supported = false
  } else {
    problems.push(`halt: ${errorText(halt.reason)}`)
  }
  entry.error = problems.length ? problems.join('; ') : null
  return entry
}

export async function collectPack(dir: Directory): Promise<PackResponse> {
  const agents = await Promise.all(dir.targets.map((t) => probe(t)))
  return { agents, wald_error: dir.wald_error, fetched_at: Date.now() }
}

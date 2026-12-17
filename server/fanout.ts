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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export async function collectAsks(dir: Directory): Promise<AsksResponse> {
  const reachable = dir.targets.filter((t) => t.agent.reachable)
  const results = await Promise.allSettled(
    reachable.map((t) => fetchAsks(t, AbortSignal.timeout(t.timeoutMs))),
  )
  const asks: MergedAsk[] = []
  const errors: AgentError[] = []
  results.forEach((r, i) => {
    const t = reachable[i] as AgentTarget
    if (r.status === 'fulfilled') {
      for (const a of r.value) asks.push({ ...a, agent: t.agent.slug, agent_name: t.agent.name })
    } else {
      errors.push({ agent: t.agent.slug, agent_name: t.agent.name, error: errorText(r.reason) })
    }
  })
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

export interface PackEntry extends PackAgent {
  /** True when /info answered just now. */
  online: boolean
  info: AgentInfoSummary | null
  /** A run is going on one of its sessions (from GET /sessions `busy`). Null when unknown. */
  busy: boolean | null
  busy_sessions: string[]
  pending_asks: number | null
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
    info: {
      name: typeof info.name === 'string' ? info.name : null,
      operator,
      model,
      features,
    },
  }

  // egirl's /info has no busy flag; a run shows as `busy` on its session. Sessions with no
  // last_active_at (a task's first run) sort last, so ask for a full page.
  const [sessions, asks] = await Promise.allSettled([
    getJson<{ sessions?: SessionRow[] }>(t, '/sessions?limit=500'),
    features.includes('asks')
      ? fetchAsks(t, AbortSignal.timeout(t.timeoutMs))
      : Promise.resolve([] as EgirlAsk[]),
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
  entry.error = problems.length ? problems.join('; ') : null
  return entry
}

export async function collectPack(dir: Directory): Promise<PackResponse> {
  const agents = await Promise.all(dir.targets.map((t) => probe(t)))
  return { agents, wald_error: dir.wald_error, fetched_at: Date.now() }
}

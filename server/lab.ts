/**
 * The Lab screen's data: Wald's work board, decision log, hybrid search and wiki pages, read
 * server-side with Rudel's Wald token and reshaped for the phone. Each panel is its own route,
 * so one failing (or Wald being down) never takes the others, or the rest of Rudel, with it.
 */
import type { DirectoryService } from './directory'
import type { PackResponse } from './fanout'
import { type WaldConfig, WaldError, waldRequest } from './wald'

/** Only http(s) links reach the browser; Wald stores whatever an agent wrote. */
export function safeUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null
  try {
    const u = new URL(v)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null
  } catch {
    return null
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

// --- Work board ------------------------------------------------------------------------------

export const BOARD_STATUSES = ['in_progress', 'blocked', 'review', 'backlog'] as const
export type BoardStatus = (typeof BOARD_STATUSES)[number]

/** A Wald work item (wald.schemas.WorkItemOut). `owner` is null for unowned backlog (#20). */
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

export interface WorkBoard {
  groups: Record<BoardStatus, WorkItem[]>
  /** Items in statuses Rudel doesn't know yet, so nothing silently disappears. */
  other: WorkItem[]
  /** False when this Wald has no `backlog` status (Wald #20 not deployed). */
  backlog_supported: boolean
  backlog_error: string | null
  fetched_at: number
}

function asWorkItem(v: unknown, names: Map<string, string>): WorkItem | null {
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  const slug = str(o.slug)
  if (!slug) return null
  const owner = str(o.owner)
  return {
    slug,
    title: str(o.title) ?? slug,
    owner,
    owner_name: owner ? (names.get(owner) ?? owner) : null,
    status: str(o.status) ?? 'unknown',
    project: str(o.project),
    summary: typeof o.summary === 'string' ? o.summary : '',
    blocked_on: str(o.blocked_on),
    url: safeUrl(o.url),
    updated_at: str(o.updated_at),
  }
}

// --- Decisions -------------------------------------------------------------------------------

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
  /** The newer decision that replaced this one, when it is in the same window. */
  superseded_by: DecisionRef | null
  created_at: string | null
}

export interface DecisionLog {
  decisions: Decision[]
  /** Every tag in the window, most used first, for the filter. */
  tags: string[]
  /** How many of the newest decisions Rudel read (Wald's maximum page). */
  window: number
  fetched_at: number
}

export const DECISION_WINDOW = 200

/** Shape Wald's decisions and link `supersedes` both ways. Input order (newest first) is kept. */
export function buildDecisionLog(rows: unknown[]): Decision[] {
  const out: Decision[] = []
  for (const v of rows) {
    if (typeof v !== 'object' || v === null) continue
    const o = v as Record<string, unknown>
    const id = str(o.id)
    if (!id) continue
    out.push({
      id,
      title: str(o.title) ?? '(untitled)',
      decision: typeof o.decision === 'string' ? o.decision : '',
      decided_by: str(o.decided_by) ?? '',
      recorded_by: str(o.recorded_by) ?? '',
      tags: strs(o.tags),
      context_url: safeUrl(o.context_url),
      supersedes: str(o.supersedes_id) ? { id: o.supersedes_id as string, title: '' } : null,
      superseded_by: null,
      created_at: str(o.created_at),
    })
  }
  const byId = new Map(out.map((d) => [d.id, d]))
  // Newest first: walk oldest to newest so the newest replacement wins if two claim one.
  for (const d of [...out].reverse()) {
    if (!d.supersedes) continue
    const old = byId.get(d.supersedes.id)
    if (old) {
      d.supersedes.title = old.title
      old.superseded_by = { id: d.id, title: d.title }
    }
  }
  return out
}

function tagsByUse(decisions: Decision[]): string[] {
  const n = new Map<string, number>()
  for (const d of decisions) for (const t of d.tags) n.set(t, (n.get(t) ?? 0) + 1)
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t)
}

// --- Search ----------------------------------------------------------------------------------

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
  /** Where the hit opens in Rudel, or null when it can't be resolved. */
  target: HitTarget | null
}

export interface SearchResponse {
  query: string
  hits: SearchHit[]
  /** Set when some hits couldn't be linked (Wald's hits carry ids, not slugs). */
  link_error: string | null
}

export const MAX_QUERY_CHARS = 300
export const SEARCH_TOP_K = 20
const SLUG_MAP_TTL_MS = 60_000

// --- Wiki / resource viewer ------------------------------------------------------------------

export interface WikiPage {
  slug: string
  title: string
  space: string
  content: string
  tags: string[]
  version: number | null
  updated_at: string | null
}

/** A resource entry minus `connection` and `auth`, which can hold credentials. */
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

export const WALD_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

// --- Agent-to-agent traffic ------------------------------------------------------------------

export interface TrafficResponse {
  available: false
  reason: string
}

/**
 * Wald has no route that lists mailbox messages across agents: with a token, an inbox is
 * readable only by its owner and a thread only by its participants (wald/api/agents.py). See
 * docs/wald-gaps.md for the endpoint Rudel needs.
 */
export const TRAFFIC_UNAVAILABLE: TrafficResponse = {
  available: false,
  reason:
    "Wald has no operator route for reading other agents' mail yet: an inbox is readable " +
    'only by its owner and a thread only by its participants. See docs/wald-gaps.md.',
}

// --- Service ---------------------------------------------------------------------------------

export class WaldNotConfigured extends Error {
  constructor() {
    super('Wald is not configured ([wald] in rudel.toml)')
    this.name = 'WaldNotConfigured'
  }
}

/** What a failed Wald call becomes in Rudel's JSON: never a 401, which would log the lead out. */
export function waldFailure(err: unknown): { status: number; error: string } {
  if (err instanceof WaldNotConfigured) return { status: 503, error: err.message }
  if (err instanceof WaldError) {
    if (err.status === 404) return { status: 404, error: err.message }
    if (err.status === 401) return { status: 502, error: "Wald rejected rudel's token (401)" }
    return { status: 502, error: err.message }
  }
  return { status: 502, error: (err as Error)?.message ?? String(err) }
}

export class LabService {
  private slugMaps = new Map<'wiki' | 'resources', { at: number; map: Map<string, string> }>()

  constructor(
    private wald: WaldConfig | null,
    private directory: DirectoryService,
  ) {}

  private cfg(): WaldConfig {
    if (!this.wald) throw new WaldNotConfigured()
    return this.wald
  }

  private get<T>(path: string): Promise<T> {
    return waldRequest<T>(this.cfg(), 'GET', path)
  }

  private async agentNames(): Promise<Map<string, string>> {
    const dir = await this.directory.get()
    return new Map(dir.targets.map((t) => [t.agent.slug, t.agent.name]))
  }

  async work(): Promise<WorkBoard> {
    const [active, backlog, names] = await Promise.all([
      this.get<unknown>('/work?limit=200'),
      this.get<unknown>('/work?status=backlog&limit=200').then(
        (v) => ({ ok: true as const, v }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
      this.agentNames(),
    ])
    if (!Array.isArray(active)) throw new WaldError('Wald /work did not return a list', 502)
    const board: WorkBoard = {
      groups: { in_progress: [], blocked: [], review: [], backlog: [] },
      other: [],
      backlog_supported: true,
      backlog_error: null,
      fetched_at: Date.now(),
    }
    const seen = new Set<string>()
    const place = (item: WorkItem) => {
      if (seen.has(item.slug) || item.status === 'done') return
      seen.add(item.slug)
      const g = board.groups[item.status as BoardStatus]
      if (g) g.push(item)
      else board.other.push(item)
    }
    for (const v of active) {
      const item = asWorkItem(v, names)
      if (item) place(item)
    }
    if (backlog.ok && Array.isArray(backlog.v)) {
      for (const v of backlog.v) {
        const item = asWorkItem(v, names)
        if (item) place(item)
      }
    } else if (!backlog.ok && backlog.err instanceof WaldError && backlog.err.status === 422) {
      // A Wald without #20 rejects the status as invalid.
      board.backlog_supported = false
    } else {
      board.backlog_error = backlog.ok
        ? 'Wald /work?status=backlog did not return a list'
        : (backlog.err as Error).message
    }
    return board
  }

  /** Each agent's in-progress and blocked items, newest first, for the pack tiles. */
  async workByOwner(): Promise<Map<string, WorkItem[]>> {
    const rows = await this.get<unknown>('/work?limit=200')
    if (!Array.isArray(rows)) throw new WaldError('Wald /work did not return a list', 502)
    const by = new Map<string, WorkItem[]>()
    for (const v of rows) {
      const item = asWorkItem(v, new Map())
      if (!item?.owner || (item.status !== 'in_progress' && item.status !== 'blocked')) continue
      const list = by.get(item.owner) ?? []
      list.push(item)
      by.set(item.owner, list)
    }
    return by
  }

  async decisions(): Promise<DecisionLog> {
    const rows = await this.get<unknown>(`/decisions?limit=${DECISION_WINDOW}`)
    if (!Array.isArray(rows)) throw new WaldError('Wald /decisions did not return a list', 502)
    const decisions = buildDecisionLog(rows)
    return {
      decisions,
      tags: tagsByUse(decisions),
      window: DECISION_WINDOW,
      fetched_at: Date.now(),
    }
  }

  /** id → slug for every wiki page or resource the token can read, cached for a minute. */
  private async slugMap(kind: 'wiki' | 'resources'): Promise<Map<string, string>> {
    const hit = this.slugMaps.get(kind)
    if (hit && Date.now() - hit.at < SLUG_MAP_TTL_MS) return hit.map
    const rows = await this.get<unknown>(`/${kind}`)
    if (!Array.isArray(rows)) throw new WaldError(`Wald /${kind} did not return a list`, 502)
    const map = new Map<string, string>()
    for (const r of rows) {
      const o = r as Record<string, unknown> | null
      if (o && typeof o.id === 'string' && typeof o.slug === 'string') map.set(o.id, o.slug)
    }
    this.slugMaps.set(kind, { at: Date.now(), map })
    return map
  }

  async search(q: string): Promise<SearchResponse> {
    const body = await this.get<{ hits?: unknown }>(
      `/search?q=${encodeURIComponent(q)}&top_k=${SEARCH_TOP_K}`,
    )
    const raw = Array.isArray(body?.hits) ? body.hits : []
    const hits: SearchHit[] = []
    for (const v of raw) {
      if (typeof v !== 'object' || v === null) continue
      const o = v as Record<string, unknown>
      const id = str(o.source_id)
      const type = str(o.source_type)
      if (!id || !type) continue
      hits.push({
        source_type: type,
        source_id: id,
        title: typeof o.title === 'string' ? o.title : '',
        snippet: typeof o.snippet === 'string' ? o.snippet : '',
        score: typeof o.score === 'number' ? o.score : 0,
        target: type === 'decision' ? { kind: 'decision', id } : null,
      })
    }

    // Wald's hits name their source by id; its REST routes look pages up by slug.
    const errors: string[] = []
    const resolve = async (type: string, kind: 'wiki' | 'resources') => {
      if (!hits.some((h) => h.source_type === type)) return
      try {
        const map = await this.slugMap(kind)
        for (const h of hits) {
          const slug = h.source_type === type ? map.get(h.source_id) : undefined
          if (slug) h.target = { kind: type === 'wiki' ? 'wiki' : 'resource', slug }
        }
      } catch (err) {
        errors.push(`${type}: ${(err as Error).message}`)
      }
    }
    await Promise.all([
      resolve('wiki', 'wiki'),
      resolve('resource', 'resources'),
      (async () => {
        if (!hits.some((h) => h.source_type === 'agent')) return
        const dir = await this.directory.get()
        const ids = new Map(dir.targets.map((t) => [t.agent.wald_id, t.agent.slug]))
        for (const h of hits) {
          const slug = h.source_type === 'agent' ? ids.get(h.source_id) : undefined
          if (slug) h.target = { kind: 'agent', slug }
        }
      })(),
    ])
    return { query: q, hits, link_error: errors.length ? errors.join('; ') : null }
  }

  async wikiPage(slug: string): Promise<WikiPage> {
    const o = await this.get<Record<string, unknown>>(`/wiki/${encodeURIComponent(slug)}`)
    return {
      slug: str(o?.slug) ?? slug,
      title: str(o?.title) ?? slug,
      space: str(o?.space) ?? '',
      content: typeof o?.content === 'string' ? o.content : '',
      tags: strs(o?.tags),
      version: typeof o?.version === 'number' ? o.version : null,
      updated_at: str(o?.updated_at),
    }
  }

  async resource(slug: string): Promise<ResourceView> {
    const o = await this.get<Record<string, unknown>>(`/resources/${encodeURIComponent(slug)}`)
    return {
      slug: str(o?.slug) ?? slug,
      name: str(o?.name) ?? slug,
      kind: str(o?.kind) ?? '',
      description: typeof o?.description === 'string' ? o.description : '',
      docs_url: safeUrl(o?.docs_url),
      owner: str(o?.owner),
      tags: strs(o?.tags),
      status: str(o?.status) ?? '',
      updated_at: str(o?.updated_at),
    }
  }
}

export interface PackWithWork extends PackResponse {
  /** Set when Wald's work board couldn't be read; tiles then show no work. */
  work_error: string | null
}

/** Put each agent's current Wald work on its pack tile. */
export function attachWork(
  pack: PackResponse,
  work: { ok: true; byOwner: Map<string, WorkItem[]> } | { ok: false; error: string | null },
): PackWithWork {
  return {
    ...pack,
    agents: pack.agents.map((a) => ({
      ...a,
      work: work.ok ? (work.byOwner.get(a.slug) ?? []) : [],
    })),
    work_error: work.ok ? null : work.error,
  }
}

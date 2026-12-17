/**
 * The pack's directory: Wald's `GET /agents`, merged with the `[agents.<slug>]` overrides in
 * rudel's config. An agent is reachable when it is `active` and has an endpoint, from the
 * config override or from Wald's `endpoint_url`.
 */
import type { RudelConfig } from './config'

export interface AgentRuntimeCard {
  operator: string | null
  model: string | null
}

/** One entry of Wald's `GET /agents` (wald.schemas.AgentOut). Extra fields are ignored. */
export interface WaldAgent {
  id?: string
  slug: string
  name: string
  description: string
  capabilities: string[]
  endpoint_url: string | null
  protocol: string
  owner: string | null
  status: string
  last_seen_at?: string | null
  runtime?: AgentRuntimeCard | null
}

export interface PackAgent {
  slug: string
  name: string
  description: string
  capabilities: string[]
  protocol: string | null
  owner: string | null
  status: string
  /** Where the agent's entry came from. */
  source: 'wald' | 'config'
  reachable: boolean
  /** Why it isn't reachable, when it isn't. */
  unreachable_reason: string | null
  endpoint_source: 'config' | 'wald' | null
  last_seen_at: string | null
  runtime: AgentRuntimeCard | null
}

/** Server-side view of an agent: never sent to the browser (it holds the token). */
export interface AgentTarget {
  agent: PackAgent
  baseUrl: string | null
  token: string | null
  timeoutMs: number
}

export interface Directory {
  targets: AgentTarget[]
  /** Set when Wald couldn't be read; the list is then the last good one, or config only. */
  wald_error: string | null
}

function parseRuntime(card: unknown): AgentRuntimeCard | null {
  if (typeof card !== 'object' || card === null) return null
  const rt = (card as Record<string, unknown>).runtime
  if (typeof rt !== 'object' || rt === null) return null
  const o = rt as Record<string, unknown>
  const operator = typeof o.operator === 'string' && o.operator ? o.operator : null
  const model = typeof o.model === 'string' && o.model ? o.model : null
  return operator || model ? { operator, model } : null
}

function asWaldAgent(v: unknown): WaldAgent | null {
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  if (typeof o.slug !== 'string' || !o.slug) return null
  return {
    id: typeof o.id === 'string' ? o.id : undefined,
    slug: o.slug,
    name: typeof o.name === 'string' && o.name ? o.name : o.slug,
    description: typeof o.description === 'string' ? o.description : '',
    capabilities: Array.isArray(o.capabilities)
      ? o.capabilities.filter((c): c is string => typeof c === 'string')
      : [],
    endpoint_url: typeof o.endpoint_url === 'string' && o.endpoint_url ? o.endpoint_url : null,
    protocol: typeof o.protocol === 'string' ? o.protocol : '',
    owner: typeof o.owner === 'string' ? o.owner : null,
    status: typeof o.status === 'string' ? o.status : 'unknown',
    last_seen_at: typeof o.last_seen_at === 'string' && o.last_seen_at ? o.last_seen_at : null,
    runtime: parseRuntime(o.agent_card),
  }
}

export async function fetchWaldAgents(config: RudelConfig): Promise<WaldAgent[]> {
  const wald = config.wald
  if (!wald) return []
  const headers: Record<string, string> = { accept: 'application/json' }
  if (wald.token) headers.authorization = `Bearer ${wald.token}`
  const res = await fetch(`${wald.url}/agents`, {
    headers,
    signal: AbortSignal.timeout(wald.timeoutMs),
    redirect: 'manual',
  })
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel()
    throw new Error(`Wald redirected (${res.status})`)
  }
  if (!res.ok) throw new Error(`Wald answered ${res.status}`)
  const body = (await res.json()) as unknown
  if (!Array.isArray(body)) throw new Error('Wald /agents did not return a list')
  return body.map(asWaldAgent).filter((a): a is WaldAgent => a !== null)
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s)
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    )
  } catch {
    return false
  }
}

export function buildDirectory(
  config: RudelConfig,
  waldAgents: WaldAgent[],
  waldError: string | null,
): Directory {
  const targets: AgentTarget[] = []
  const seen = new Set<string>()

  const make = (w: WaldAgent | null, slug: string): AgentTarget => {
    const o = config.agents[slug] ?? {}
    let baseUrl: string | null = null
    let endpointSource: PackAgent['endpoint_source'] = null
    if (o.endpoint) {
      baseUrl = o.endpoint
      endpointSource = 'config'
    } else if (w?.endpoint_url && isHttpUrl(w.endpoint_url)) {
      baseUrl = w.endpoint_url.replace(/\/+$/, '')
      endpointSource = 'wald'
    }
    // An agent only in rudel's config has no Wald status; treat it as active.
    const status = w ? w.status : 'active'
    let reason: string | null = null
    if (status !== 'active') reason = `status is ${status}`
    else if (!baseUrl) reason = 'no endpoint (set agents.<slug>.endpoint in rudel.toml)'
    return {
      agent: {
        slug,
        name: o.name ?? w?.name ?? slug,
        description: o.description ?? w?.description ?? '',
        capabilities: w?.capabilities ?? [],
        protocol: w?.protocol ?? null,
        owner: w?.owner ?? null,
        status,
        source: w ? 'wald' : 'config',
        reachable: reason === null,
        unreachable_reason: reason,
        endpoint_source: endpointSource,
        last_seen_at: w?.last_seen_at ?? null,
        runtime: w?.runtime ?? null,
      },
      baseUrl: reason === null ? baseUrl : null,
      token: o.token ?? null,
      timeoutMs: o.timeoutMs ?? config.agentTimeoutMs,
    }
  }

  for (const w of waldAgents) {
    // Human identities (registered in Wald for bearer auth) aren't pack agents unless pinned in config.
    if (w.protocol === 'human' && !config.agents[w.slug]) continue
    if (seen.has(w.slug)) continue
    seen.add(w.slug)
    targets.push(make(w, w.slug))
  }
  for (const slug of Object.keys(config.agents)) {
    if (seen.has(slug)) continue
    seen.add(slug)
    targets.push(make(null, slug))
  }
  targets.sort((a, b) => a.agent.name.localeCompare(b.agent.name))
  return { targets, wald_error: waldError }
}

const ERROR_CACHE_MAX_MS = 5_000

/** Caches Wald's list for `wald.cache_ms`; on a Wald failure keeps serving the last good list. */
export class DirectoryService {
  private lastGood: WaldAgent[] = []
  private fetchedAt = 0
  private inflight: Promise<Directory> | null = null
  private lastError: string | null = null

  constructor(private config: RudelConfig) {}

  async get(): Promise<Directory> {
    const wald = this.config.wald
    if (!wald) return buildDirectory(this.config, [], null)
    const ttl = this.lastError ? Math.min(wald.cacheMs, ERROR_CACHE_MAX_MS) : wald.cacheMs
    if (this.fetchedAt > 0 && Date.now() - this.fetchedAt < ttl) {
      return buildDirectory(this.config, this.lastGood, this.lastError)
    }
    this.inflight ??= this.refresh().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async refresh(): Promise<Directory> {
    try {
      this.lastGood = await fetchWaldAgents(this.config)
      this.lastError = null
    } catch (err) {
      this.lastError = `Wald unavailable: ${(err as Error).message}`
    }
    this.fetchedAt = Date.now()
    return buildDirectory(this.config, this.lastGood, this.lastError)
  }

  async find(slug: string): Promise<AgentTarget | null> {
    const dir = await this.get()
    return dir.targets.find((t) => t.agent.slug === slug) ?? null
  }
}

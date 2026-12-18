/**
 * Calls to Wald's REST API with Rudel's Wald token. The browser never talks to Wald: every
 * call goes through here, and only the routes below are used.
 *
 *   GET  /agents                       the directory (directory.ts)
 *   GET  /work?status=&limit=          the work board
 *   GET  /decisions?limit=             the decision log
 *   POST /decisions                    append a decision (halt/resume and update records)
 *   GET  /search?q=&top_k=             hybrid search across wiki, resources, agents, decisions
 *   GET  /wiki, GET /wiki/{slug}       wiki pages (the list maps search hits to slugs)
 *   GET  /resources, /resources/{slug} resource entries (connection/auth never leave the server)
 */
import type { RudelConfig } from './config'

export class WaldError extends Error {
  constructor(
    message: string,
    /** Wald's HTTP status, or 0 when Wald couldn't be reached at all. */
    readonly status: number,
  ) {
    super(message)
    this.name = 'WaldError'
  }
}

export type WaldConfig = NonNullable<RudelConfig['wald']>

/** One Wald call. Throws WaldError on network failure, timeout, redirect or non-2xx. */
export async function waldRequest<T>(
  wald: WaldConfig,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (wald.token) headers.authorization = `Bearer ${wald.token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  let res: Response
  try {
    res = await fetch(`${wald.url}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(wald.timeoutMs),
      redirect: 'manual',
    })
  } catch (err) {
    const e = err as Error
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new WaldError(`Wald timed out after ${wald.timeoutMs} ms`, 0)
    }
    throw new WaldError(`Wald unreachable: ${e?.message ?? String(err)}`, 0)
  }
  // Never follow a redirect: it would carry the bearer token somewhere else.
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel()
    throw new WaldError(`Wald redirected (${res.status})`, res.status)
  }
  if (!res.ok) {
    let detail = ''
    try {
      const b = (await res.json()) as { detail?: unknown }
      if (typeof b.detail === 'string') detail = `: ${b.detail}`
    } catch {
      // not JSON
    }
    throw new WaldError(`Wald answered ${res.status}${detail}`, res.status)
  }
  try {
    return (await res.json()) as T
  } catch {
    throw new WaldError(`Wald ${path} did not return JSON`, 502)
  }
}

/** An entry for Wald's append-only decision log (wald.schemas.DecisionIn). */
export interface DecisionIn {
  title: string
  decision: string
  decided_by?: string
  tags?: string[]
  context_url?: string
}

export interface LogResult {
  logged: boolean
  /** Wald's id for the new decision, when it was logged. */
  decision_id: string | null
  /** Why it wasn't logged. */
  log_error: string | null
}

/** Append a decision. Never throws: a halt must go through whether or not Wald records it. */
export async function logDecision(config: RudelConfig, entry: DecisionIn): Promise<LogResult> {
  if (!config.wald) {
    return { logged: false, decision_id: null, log_error: 'Wald is not configured' }
  }
  try {
    const row = await waldRequest<{ id?: unknown }>(config.wald, 'POST', '/decisions', entry)
    return {
      logged: true,
      decision_id: typeof row?.id === 'string' ? row.id : null,
      log_error: null,
    }
  } catch (err) {
    return { logged: false, decision_id: null, log_error: (err as Error).message }
  }
}

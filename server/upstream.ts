/** Calls to one agent's egirl API, with its token and a timeout. */
import type { AgentTarget } from './directory'

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'UpstreamError'
  }
}

export function authHeaders(target: AgentTarget): Record<string, string> {
  return target.token ? { authorization: `Bearer ${target.token}` } : {}
}

/** GET a JSON route on the agent. Throws UpstreamError on timeout, network error or non-2xx. */
export async function getJson<T>(
  target: AgentTarget,
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  if (!target.baseUrl) {
    throw new UpstreamError(target.agent.unreachable_reason ?? 'unreachable', 503)
  }
  let res: Response
  try {
    res = await fetch(`${target.baseUrl}${path}`, {
      headers: { accept: 'application/json', ...authHeaders(target) },
      signal: signal ?? AbortSignal.timeout(target.timeoutMs),
      redirect: 'manual',
    })
  } catch (err) {
    throw describeFetchError(err, target)
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel()
    throw new UpstreamError(`${path} redirected (${res.status})`, 502)
  }
  if (!res.ok) {
    let detail = ''
    try {
      const body = (await res.json()) as { error?: unknown }
      if (typeof body.error === 'string') detail = `: ${body.error}`
    } catch {
      // not JSON
    }
    throw new UpstreamError(`${path} answered ${res.status}${detail}`, res.status)
  }
  return (await res.json()) as T
}

export function describeFetchError(err: unknown, target: AgentTarget): UpstreamError {
  const e = err as Error
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return new UpstreamError(`timed out after ${target.timeoutMs} ms`, 504)
  }
  return new UpstreamError(`unreachable: ${e?.message ?? String(err)}`, 502)
}

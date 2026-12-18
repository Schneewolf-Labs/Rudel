/** Calls to one agent's egirl API, with its token and a timeout. */
import type { AgentTarget } from './directory'

/**
 * What went wrong, for callers that sort failures: the agent answered with an error status
 * (`http`), couldn't be reached (`unreachable`: no endpoint, network error), took too long
 * (`timeout`), or answered with a redirect Rudel won't follow (`redirect`).
 */
export type UpstreamErrorKind = 'http' | 'unreachable' | 'timeout' | 'redirect'

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly kind: UpstreamErrorKind = 'http',
  ) {
    super(message)
    this.name = 'UpstreamError'
  }
}

export function authHeaders(target: AgentTarget): Record<string, string> {
  return target.token ? { authorization: `Bearer ${target.token}` } : {}
}

/** GET a JSON route on the agent. Throws UpstreamError on timeout, network error or non-2xx. */
export function getJson<T>(target: AgentTarget, path: string, signal?: AbortSignal): Promise<T> {
  return requestJson<T>(target, 'GET', path, undefined, signal)
}

/** POST a JSON body to the agent. Same errors as getJson. */
export function postJson<T>(
  target: AgentTarget,
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  return requestJson<T>(target, 'POST', path, body, signal)
}

/** DELETE a route on the agent. Same errors as getJson. */
export function deleteJson<T>(target: AgentTarget, path: string, signal?: AbortSignal): Promise<T> {
  return requestJson<T>(target, 'DELETE', path, undefined, signal)
}

async function requestJson<T>(
  target: AgentTarget,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  if (!target.baseUrl) {
    throw new UpstreamError(target.agent.unreachable_reason ?? 'unreachable', 503, 'unreachable')
  }
  const headers: Record<string, string> = { accept: 'application/json', ...authHeaders(target) }
  if (body !== undefined) headers['content-type'] = 'application/json'
  let res: Response
  try {
    res = await fetch(`${target.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(target.timeoutMs),
      redirect: 'manual',
    })
  } catch (err) {
    throw describeFetchError(err, target)
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel()
    throw new UpstreamError(`${path} redirected (${res.status})`, 502, 'redirect')
  }
  if (!res.ok) {
    let detail = ''
    try {
      const b = (await res.json()) as { error?: unknown }
      if (typeof b.error === 'string') detail = `: ${b.error}`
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
    return new UpstreamError(`timed out after ${target.timeoutMs} ms`, 504, 'timeout')
  }
  return new UpstreamError(`unreachable: ${e?.message ?? String(err)}`, 502, 'unreachable')
}

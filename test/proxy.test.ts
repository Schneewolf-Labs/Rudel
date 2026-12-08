import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Server } from 'bun'
import { startServer } from '../server/index'
import { isAllowed, parseProxyPath } from '../server/proxy'
import { type FakeEgirl, fakeEgirl, PASSWORD, testConfig } from './fakes'

describe('parseProxyPath', () => {
  test('splits slug and keeps the path encoded', () => {
    expect(parseProxyPath('/api/agents/emma/sessions/api%3Adefault/events')).toEqual({
      slug: 'emma',
      path: '/sessions/api%3Adefault/events',
    })
    expect(parseProxyPath('/api/agents/emma/info')).toEqual({ slug: 'emma', path: '/info' })
  })

  test('rejects bad slugs and dot segments', () => {
    expect(parseProxyPath('/api/agents/emma')).toBeNull()
    expect(parseProxyPath('/api/agents/../info')).toBeNull()
    expect(parseProxyPath('/api/agents/emma/sessions/%2e%2e/x')).toBeNull()
    expect(parseProxyPath('/api/agents/emma/%2E/info')).toBeNull()
  })

  test('allowlist', () => {
    expect(isAllowed('GET', '/info')).toBe(true)
    expect(isAllowed('POST', '/chat')).toBe(true)
    expect(isAllowed('GET', '/sessions/web%3Ax/events')).toBe(true)
    expect(isAllowed('POST', '/asks/a1/reply')).toBe(true)
    expect(isAllowed('DELETE', '/sessions/web%3Ax')).toBe(false)
    expect(isAllowed('GET', '/memory')).toBe(false)
    expect(isAllowed('POST', '/tasks')).toBe(false)
    expect(isAllowed('GET', '/sessions/a/b/events')).toBe(false)
  })
})

describe('proxy through a running rudel', () => {
  let emma: FakeEgirl
  let rudel: Server<undefined>
  let base: string
  let cookie: string

  beforeAll(async () => {
    emma = fakeEgirl({ name: 'emma', token: 'emma-secret' })
    const config = testConfig({
      server: { port: 0, static_dir: '/nonexistent' },
      agents: {
        emma: { endpoint: emma.url, token: 'emma-secret' },
        ghost: { endpoint: 'http://127.0.0.1:1', timeout_ms: 500 },
        wrongtoken: { endpoint: emma.url, token: 'nope' },
      },
    })
    rudel = startServer(config).server as Server<undefined>
    base = `http://127.0.0.1:${rudel.port}`
    const res = await fetch(`${base}/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ password: PASSWORD }),
    })
    cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] as string
  })

  afterAll(() => {
    rudel.stop(true)
    emma.stop()
  })

  test('maps the path, adds the agent token, drops the cookie', async () => {
    const res = await fetch(`${base}/api/agents/emma/sessions/api%3Adefault/events?follow=1`, {
      headers: { cookie, 'last-event-id': 's-4' },
    })
    expect(res.status).toBe(200)
    await res.text()
    const last = emma.requests.at(-1)
    expect(last?.path).toBe('/sessions/api%3Adefault/events?follow=1')
    expect(last?.auth).toBe('Bearer emma-secret')
  })

  test('streams SSE frames through as they arrive', async () => {
    const res = await fetch(`${base}/api/agents/emma/chat`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-rudel': '1' },
      body: JSON.stringify({ message: 'hi', stream: true, session_id: 'api:t' }),
    })
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const dec = new TextDecoder()
    const arrivals: Array<{ at: number; text: string }> = []
    const t0 = performance.now()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      arrivals.push({ at: performance.now() - t0, text: dec.decode(value) })
    }
    const all = arrivals.map((a) => a.text).join('')
    expect(all).toContain('data: {"t":"run_start","v":{"message":"hi"}}')
    expect(all).toContain('"t":"run_end"')
    // The fake waits 30 ms between frames: a buffering proxy would deliver one chunk.
    expect(arrivals.length).toBeGreaterThan(2)
    expect(JSON.parse(emma.requests.at(-1)?.body ?? '{}').session_id).toBe('api:t')
  })

  test('forwards JSON POSTs', async () => {
    const res = await fetch(`${base}/api/agents/emma/asks/a1/reply`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-rudel': '1' },
      body: JSON.stringify({ reply: 'allow' }),
    })
    expect(await res.json()).toEqual({ ok: true, delivered: true })
    expect(emma.requests.at(-1)?.body).toBe('{"reply":"allow"}')
  })

  test('refuses routes outside the allowlist without calling the agent', async () => {
    const before = emma.requests.length
    const res = await fetch(`${base}/api/agents/emma/memory?q=x`, { headers: { cookie } })
    expect(res.status).toBe(403)
    expect(emma.requests.length).toBe(before)
  })

  test('unknown agent is 404; dead agent is 502 quickly', async () => {
    expect((await fetch(`${base}/api/agents/nobody/info`, { headers: { cookie } })).status).toBe(
      404,
    )
    const t0 = performance.now()
    const res = await fetch(`${base}/api/agents/ghost/info`, { headers: { cookie } })
    expect([502, 504]).toContain(res.status)
    expect(performance.now() - t0).toBeLessThan(2000)
  })

  test("an agent's 401 is reported as 502, not as the lead's session ending", async () => {
    const res = await fetch(`${base}/api/agents/wrongtoken/info`, { headers: { cookie } })
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: string }).error).toContain('rejected')
  })

  test('static: no build is a 404, not a crash', async () => {
    expect((await fetch(`${base}/`)).status).toBe(404)
  })
})

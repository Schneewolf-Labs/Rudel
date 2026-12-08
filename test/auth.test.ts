import { describe, expect, test } from 'bun:test'
import { createApp } from '../server/app'
import {
  COOKIE_NAME,
  LoginLimiter,
  makeSessionToken,
  readCookie,
  verifySessionToken,
} from '../server/auth'
import { PASSWORD, stubServer, testConfig } from './fakes'

const config = testConfig({ agents: { emma: { endpoint: 'http://127.0.0.1:9' } } })

function req(path: string, init: RequestInit = {}) {
  return new Request(`http://rudel.test${path}`, init)
}

async function loginCookie(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await app.fetch(
    req('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    }),
    stubServer,
  )
  expect(res.status).toBe(200)
  const setCookie = res.headers.get('set-cookie') ?? ''
  expect(setCookie).toContain('HttpOnly')
  expect(setCookie).toContain('SameSite=Strict')
  return setCookie.split(';')[0] as string
}

describe('session tokens', () => {
  test('round-trip, expire, and reject tampering', () => {
    const now = 1_000_000
    const t = makeSessionToken(config, now)
    expect(verifySessionToken(config, t, now + 1000)).toBe(true)
    expect(verifySessionToken(config, t, now + 721 * 3_600_000)).toBe(false)
    const [exp, mac] = t.split('.')
    expect(verifySessionToken(config, `${Number(exp) + 1}.${mac}`, now)).toBe(false)
    expect(verifySessionToken(config, `${exp}.x${mac}`, now)).toBe(false)
    expect(verifySessionToken(config, 'garbage', now)).toBe(false)
    const other = testConfig({
      auth: { password: PASSWORD, session_secret: 'other' },
      wald: { url: 'http://w' },
    })
    expect(verifySessionToken(other, t, now)).toBe(false)
  })

  test('readCookie', () => {
    const r = req('/', { headers: { cookie: `a=1; ${COOKIE_NAME}=abc.def; b=2` } })
    expect(readCookie(r, COOKIE_NAME)).toBe('abc.def')
    expect(readCookie(r, 'missing')).toBeNull()
  })
})

describe('app auth', () => {
  test('/api needs the session cookie', async () => {
    const app = createApp(config)
    for (const path of ['/api/agents', '/api/asks', '/api/pack', '/api/agents/emma/info']) {
      const res = await app.fetch(req(path), stubServer)
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'unauthorized' })
    }
    const forged = await app.fetch(
      req('/api/agents', { headers: { cookie: `${COOKIE_NAME}=9999999999999.forged` } }),
      stubServer,
    )
    expect(forged.status).toBe(401)
  })

  test('login sets a cookie that opens /api', async () => {
    const app = createApp(config)
    const cookie = await loginCookie(app)
    const res = await app.fetch(req('/api/agents', { headers: { cookie } }), stubServer)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { agents: Array<Record<string, unknown>> }
    expect(body.agents[0]?.slug).toBe('emma')
    // Tokens and endpoints never reach the browser.
    expect(JSON.stringify(body)).not.toContain('127.0.0.1')

    const me = await app.fetch(req('/auth/me', { headers: { cookie } }), stubServer)
    expect(await me.json()).toEqual({ authenticated: true })
  })

  test('wrong password is 401, then 429 after five failures', async () => {
    const app = createApp(config)
    const bad = () =>
      app.fetch(
        req('/auth/login', { method: 'POST', body: JSON.stringify({ password: 'nope-nope' }) }),
        stubServer,
      )
    for (let i = 0; i < 5; i++) expect((await bad()).status).toBe(401)
    expect((await bad()).status).toBe(429)
  })

  test('unsafe /api methods need the x-rudel header', async () => {
    const app = createApp(config)
    const cookie = await loginCookie(app)
    const res = await app.fetch(
      req('/api/agents/emma/asks/a1/dismiss', { method: 'POST', headers: { cookie }, body: '{}' }),
      stubServer,
    )
    expect(res.status).toBe(403)
  })

  test('logout clears the cookie', async () => {
    const app = createApp(config)
    const res = await app.fetch(req('/auth/logout', { method: 'POST' }), stubServer)
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  test('LoginLimiter forgets after the window', () => {
    const l = new LoginLimiter(2, 1000)
    l.fail('ip', 0)
    l.fail('ip', 10)
    expect(l.blocked('ip', 20)).toBe(true)
    expect(l.blocked('ip', 1011)).toBe(false)
  })
})

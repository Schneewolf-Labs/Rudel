import { afterEach, describe, expect, test } from 'bun:test'
import { buildDirectory, DirectoryService } from '../server/directory'
import { collectAsks, collectPack, type MergedAsk, sortAsks } from '../server/fanout'
import { type FakeEgirl, type FakeWald, fakeEgirl, fakeWald, testConfig, waldAgent } from './fakes'

const running: Array<FakeEgirl | FakeWald> = []
afterEach(() => {
  for (const s of running.splice(0)) s.stop()
})
function egirl(...args: Parameters<typeof fakeEgirl>) {
  const e = fakeEgirl(...args)
  running.push(e)
  return e
}

describe('sortAsks', () => {
  test('newest first, undated last, stable ties', () => {
    const a = (agent: string, id: string, asked_at: number | null): MergedAsk => ({
      agent,
      agent_name: agent,
      id,
      asked_at,
    })
    const sorted = sortAsks([
      a('emma', 'x', 100),
      a('luna', 'y', null),
      a('emma', 'z', 300),
      a('luna', 'b', 200),
      a('emma', 'a', 200),
    ])
    expect(sorted.map((s) => `${s.agent}/${s.id}`)).toEqual([
      'emma/z',
      'emma/a',
      'luna/b',
      'emma/x',
      'luna/y',
    ])
  })
})

describe('directory', () => {
  test('merges Wald with config overrides; reachability', () => {
    const config = testConfig({
      wald: { url: 'http://w' },
      agents: {
        emma: { endpoint: 'http://emma:3000', token: 't' },
        solo: { endpoint: 'http://solo:3000', name: 'Solo' },
      },
    })
    const dir = buildDirectory(
      config,
      [
        waldAgent('emma'),
        waldAgent('luna'),
        waldAgent('riko', {
          endpoint_url: 'http://riko:3000/',
          last_seen_at: '2026-12-15T00:00:00Z',
          runtime: { operator: 'claude', model: 'opus' },
        }),
        waldAgent('niku', { endpoint_url: 'http://niku:3000', status: 'retired' }),
        waldAgent('nina', { protocol: 'human', endpoint_url: null }),
      ] as never,
      null,
    )
    const by = Object.fromEntries(dir.targets.map((t) => [t.agent.slug, t]))
    expect(by.emma?.agent.reachable).toBe(true)
    expect(by.emma?.agent.endpoint_source).toBe('config')
    expect(by.emma?.token).toBe('t')
    expect(by.luna?.agent.reachable).toBe(false)
    expect(by.luna?.agent.unreachable_reason).toContain('no endpoint')
    expect(by.riko?.baseUrl).toBe('http://riko:3000')
    expect(by.riko?.agent.endpoint_source).toBe('wald')
    expect(by.riko?.agent.last_seen_at).toBe('2026-12-15T00:00:00Z')
    expect(by.riko?.agent.runtime).toEqual({ operator: 'claude', model: 'opus' })
    expect(by.niku?.agent.reachable).toBe(false)
    expect(by.niku?.baseUrl).toBeNull()
    expect(by.nina).toBeUndefined()
    expect(by.solo?.agent.source).toBe('config')
    expect(by.solo?.agent.name).toBe('Solo')
  })

  test('rejects Wald redirects without following or leaking the bearer token', async () => {
    const trap = fakeWald([waldAgent('secret')])
    running.push(trap)
    const wald = fakeWald([], { redirectTo: `${trap.url}/agents` })
    running.push(wald)
    const config = testConfig({ wald: { url: wald.url, token: 'wt' } })
    const d = await new DirectoryService(config).get()
    expect(d.wald_error).toContain('redirected')
    expect(trap.auths).toEqual([])
  })

  test('reads Wald with its token and caches', async () => {
    const wald = fakeWald([waldAgent('emma')], { token: 'wt' })
    running.push(wald)
    const config = testConfig({ wald: { url: wald.url, token: 'wt' } })
    const svc = new DirectoryService(config)
    const d1 = await svc.get()
    const d2 = await svc.get()
    expect(d1.targets.map((t) => t.agent.slug)).toEqual(['emma'])
    expect(d2.wald_error).toBeNull()
    expect(wald.auths).toEqual(['Bearer wt'])
  })

  test('a Wald failure falls back to config agents with wald_error', async () => {
    const wald = fakeWald([], { status: 500 })
    running.push(wald)
    const config = testConfig({
      wald: { url: wald.url },
      agents: { emma: { endpoint: 'http://e' } },
    })
    const d = await new DirectoryService(config).get()
    expect(d.wald_error).toContain('500')
    expect(d.targets.map((t) => t.agent.slug)).toEqual(['emma'])
  })
})

describe('collectAsks', () => {
  test('merges every reachable agent, newest first, following cursors', async () => {
    const emma = egirl({
      name: 'emma',
      asksPageSize: 1,
      asks: [
        { id: 'e1', from: 'emma', question: 'Ship it?', kind: 'ask', asked_at: 100 },
        {
          id: 'e2',
          from: 'emma',
          question: 'claude wants to push',
          kind: 'permission',
          asked_at: 300,
          answers: ['allow', 'deny'],
        },
      ],
    })
    const luna = egirl({
      name: 'luna',
      token: 'lt',
      asks: [{ id: 'l1', from: 'luna', question: 'Which?', kind: 'ask', asked_at: 200 }],
    })
    const config = testConfig({
      agents: { emma: { endpoint: emma.url }, luna: { endpoint: luna.url, token: 'lt' } },
    })
    const res = await collectAsks(await new DirectoryService(config).get())
    expect(res.errors).toEqual([])
    expect(res.asks.map((a) => `${a.agent}/${a.id}`)).toEqual(['emma/e2', 'luna/l1', 'emma/e1'])
    expect(res.asks[0]?.answers).toEqual(['allow', 'deny'])
    expect(res.asks[0]?.agent_name).toBe('emma')
  })

  test('a hung agent and a dead agent cost their own entries, not the stack', async () => {
    const emma = egirl({
      name: 'emma',
      asks: [{ id: 'e1', from: 'emma', question: 'Ok?', kind: 'ask', asked_at: 1 }],
    })
    const slow = egirl({ name: 'slow', delayMs: 5000 })
    const config = testConfig({
      agent_timeout_ms: 300,
      wald: { url: 'http://127.0.0.1:1', timeout_ms: 300 },
      agents: {
        emma: { endpoint: emma.url },
        slow: { endpoint: slow.url },
        dead: { endpoint: 'http://127.0.0.1:1' },
        nowhere: {},
      },
    })
    const t0 = performance.now()
    const res = await collectAsks(await new DirectoryService(config).get())
    const elapsed = performance.now() - t0
    expect(elapsed).toBeLessThan(2000)
    expect(res.asks.map((a) => a.id)).toEqual(['e1'])
    const errs = Object.fromEntries(res.errors.map((e) => [e.agent, e.error]))
    expect(errs.slow).toContain('timed out')
    expect(errs.dead).toContain('unreachable')
    // Unreachable-by-config agents are skipped, not errors.
    expect(errs.nowhere).toBeUndefined()
    expect(res.wald_error).toContain('Wald unavailable')
  })
})

describe('collectPack', () => {
  test('online, busy, pending count; offline agents carry their error', async () => {
    const emma = egirl({
      name: 'emma',
      sessions: [
        { id: 'web:a', channel: 'web', message_count: 3, last_active_at: 5, busy: false },
        { id: 'task:b', channel: 'task', message_count: 0, last_active_at: null, busy: true },
      ],
      asks: [{ id: 'e1', question: 'x', kind: 'ask' }],
    })
    const idle = egirl({ name: 'idle', features: ['sessions'] })
    const config = testConfig({
      agent_timeout_ms: 300,
      agents: {
        emma: { endpoint: emma.url },
        idle: { endpoint: idle.url },
        dead: { endpoint: 'http://127.0.0.1:1' },
        nowhere: {},
      },
    })
    const res = await collectPack(await new DirectoryService(config).get())
    const by = Object.fromEntries(res.agents.map((a) => [a.slug, a]))
    expect(by.emma).toMatchObject({
      online: true,
      busy: true,
      busy_sessions: ['task:b'],
      pending_asks: 1,
      error: null,
    })
    expect(by.emma?.info?.model).toBe('fake-27b')
    // Without the `asks` feature the count is 0 and /asks isn't called.
    expect(by.idle).toMatchObject({ online: true, busy: false, pending_asks: 0 })
    expect(idle.requests.some((r) => r.path.startsWith('/asks'))).toBe(false)
    expect(by.dead).toMatchObject({ online: false, reachable: true })
    expect(by.dead?.error).toContain('unreachable')
    expect(by.nowhere).toMatchObject({ online: false, reachable: false })
  })

  test('resolves hosted operator and Wald runtime model without leaking side-work fallback', async () => {
    const claude = egirl({ name: 'bophades', model: 'haiku', contextManagedBy: 'claude' })
    const ag = egirl({
      name: 'lyra',
      model: 'qwen2.5-32b-instruct',
      contextManagedBy: 'antigravity',
    })
    const local = egirl({ name: 'emma', model: 'qwen4-enpitsu-graft', contextManagedBy: null })
    const wald = fakeWald([
      waldAgent('bophades', {
        endpoint_url: claude.url,
        agent_card: { runtime: { operator: 'claude', model: 'opus' } },
      }),
      waldAgent('lyra', {
        endpoint_url: ag.url,
        agent_card: { runtime: { operator: 'antigravity', model: null } },
      }),
      waldAgent('emma', { endpoint_url: local.url }),
    ])
    running.push(wald)
    const config = testConfig({ wald: { url: wald.url } })
    const res = await collectPack(await new DirectoryService(config).get())
    const by = Object.fromEntries(res.agents.map((a) => [a.slug, a]))
    expect(by.bophades?.info).toMatchObject({ operator: 'claude', model: 'opus' })
    expect(by.lyra?.info).toMatchObject({ operator: 'antigravity', model: null })
    expect(by.emma?.info).toMatchObject({ operator: null, model: 'qwen4-enpitsu-graft' })
  })

  test('rejects upstream agent 3xx redirects without forwarding bearer token', async () => {
    const trap = egirl({ name: 'trap' })
    const redir = egirl({ name: 'redir', redirectTo: `${trap.url}/info` })
    const config = testConfig({
      agents: { redir: { endpoint: redir.url, token: 'secret-tok' } },
    })
    const res = await collectPack(await new DirectoryService(config).get())
    expect(res.agents[0]?.online).toBe(false)
    expect(res.agents[0]?.error).toContain('redirected')
    expect(trap.requests).toEqual([])
  })
})

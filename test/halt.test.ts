import { afterEach, describe, expect, test } from 'bun:test'
import { DirectoryService } from '../server/directory'
import { collectPack } from '../server/fanout'
import { applyHalt, parseHaltBody } from '../server/halt'
import {
  type FakeEgirl,
  type FakeWald,
  fakeEgirl,
  fakeWald,
  rudelWithLogin,
  testConfig,
  waldAgent,
} from './fakes'

const running: Array<{ stop(): void }> = []
afterEach(() => {
  for (const s of running.splice(0)) s.stop()
})
function egirl(...args: Parameters<typeof fakeEgirl>): FakeEgirl {
  const e = fakeEgirl(...args)
  running.push(e)
  return e
}
function wald(...args: Parameters<typeof fakeWald>): FakeWald {
  const w = fakeWald(...args)
  running.push(w)
  return w
}
async function rudel(raw: Record<string, unknown>) {
  const r = await rudelWithLogin(raw)
  running.push(r)
  return r
}

/** A pack with one agent per outcome. */
function mixedPack() {
  const fresh = egirl({ name: 'fresh', token: 'tok-fresh', halt: { halted: false } })
  const stopped = egirl({ name: 'stopped', halt: { halted: true, reason: 'earlier' } })
  const old = egirl({ name: 'old' }) // no /halt: an egirl from before #354
  const chat = egirl({ name: 'chat', haltStatus: 403 })
  const slow = egirl({ name: 'slow', delayMs: 3000, halt: { halted: false } })
  const agents = {
    fresh: { endpoint: fresh.url, token: 'tok-fresh' },
    stopped: { endpoint: stopped.url },
    old: { endpoint: old.url },
    chat: { endpoint: chat.url },
    slow: { endpoint: slow.url, timeout_ms: 300 },
    dead: { endpoint: 'http://127.0.0.1:1' },
    nowhere: {},
  }
  return { fresh, stopped, old, chat, slow, agents }
}

describe('applyHalt', () => {
  test('sorts every agent into a result category, each on its own deadline', async () => {
    const p = mixedPack()
    const dir = await new DirectoryService(testConfig({ agents: p.agents })).get()
    const t0 = performance.now()
    const results = await applyHalt(dir.targets, 'halt', 'runaway spend')
    expect(performance.now() - t0).toBeLessThan(2000)
    const by = Object.fromEntries(results.map((r) => [r.agent, r]))
    expect(by.fresh?.outcome).toBe('halted')
    expect(by.fresh?.state).toMatchObject({ halted: true, reason: 'runaway spend' })
    expect(by.stopped?.outcome).toBe('already_halted')
    expect(by.stopped?.state?.reason).toBe('earlier')
    expect(by.old?.outcome).toBe('not_supported')
    expect(by.old?.error).toContain('egirl')
    expect(by.chat?.outcome).toBe('error')
    expect(by.chat?.error).toContain('admin')
    expect(by.slow?.outcome).toBe('unreachable')
    expect(by.slow?.error).toContain('timed out')
    expect(by.dead?.outcome).toBe('unreachable')
    expect(by.nowhere?.outcome).toBe('unreachable')
    expect(by.nowhere?.error).toContain('no endpoint')

    // The token went to the agent; the reason in the body; an already-halted agent isn't
    // POSTed to (its original reason stands).
    const post = p.fresh.requests.find((r) => r.method === 'POST')
    expect(post?.path).toBe('/halt')
    expect(post?.auth).toBe('Bearer tok-fresh')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ reason: 'runaway spend' })
    expect(p.stopped.requests.some((r) => r.method === 'POST')).toBe(false)
  })

  test('resume: resumed vs not halted', async () => {
    const a = egirl({ name: 'a', halt: { halted: true } })
    const b = egirl({ name: 'b', halt: { halted: false } })
    const dir = await new DirectoryService(
      testConfig({ agents: { a: { endpoint: a.url }, b: { endpoint: b.url } } }),
    ).get()
    const results = await applyHalt(dir.targets, 'resume', null)
    expect(results.map((r) => [r.agent, r.outcome])).toEqual([
      ['a', 'resumed'],
      ['b', 'not_halted'],
    ])
    expect(JSON.parse(a.requests.find((r) => r.method === 'POST')?.body ?? '')).toEqual({})
  })
})

describe('parseHaltBody', () => {
  test('reason is optional, trimmed, bounded and typed', () => {
    expect(parseHaltBody(null)).toEqual({ reason: null, confirm: undefined })
    expect(parseHaltBody({ reason: '  spend  ', confirm: 'x' })).toEqual({
      reason: 'spend',
      confirm: 'x',
    })
    expect(parseHaltBody({ reason: '   ' })).toEqual({ reason: null, confirm: undefined })
    expect(parseHaltBody({ reason: 5 })).toBe('reason must be a string')
    expect(parseHaltBody([])).toBe('expected a JSON object')
    expect(typeof parseHaltBody({ reason: 'x'.repeat(2001) })).toBe('string')
  })
})

describe('pack overview halt state', () => {
  test('halted, running, and 404 → not supported without an error', async () => {
    const a = egirl({ name: 'a', halt: { halted: true, reason: 'why' } })
    const b = egirl({ name: 'b', halt: { halted: false } })
    const c = egirl({ name: 'c' })
    const res = await collectPack(
      await new DirectoryService(
        testConfig({
          agents: { a: { endpoint: a.url }, b: { endpoint: b.url }, c: { endpoint: c.url } },
        }),
      ).get(),
    )
    const by = Object.fromEntries(res.agents.map((x) => [x.slug, x]))
    expect(by.a).toMatchObject({ halt_supported: true, halt: { halted: true, reason: 'why' } })
    expect(by.b).toMatchObject({ halt_supported: true, halt: { halted: false } })
    expect(by.c).toMatchObject({ halt_supported: false, halt: null, error: null })
  })
})

describe('halt routes through a running rudel', () => {
  test('the fleet ripcord needs a reason and the confirmation, and touches no agent without them', async () => {
    const a = egirl({ name: 'a', halt: { halted: false } })
    const w = wald([])
    const r = await rudel({ wald: { url: w.url }, agents: { a: { endpoint: a.url } } })
    const cases: Array<[unknown, string]> = [
      [undefined, 'reason'],
      [{ confirm: 'halt-all' }, 'reason'],
      [{ reason: '   ', confirm: 'halt-all' }, 'reason'],
      [{ reason: 'spend' }, 'confirm'],
      [{ reason: 'spend', confirm: 'yes' }, 'confirm'],
      [{ reason: 'spend', confirm: 'resume-all' }, 'confirm'],
    ]
    for (const [body, word] of cases) {
      const res = await r.post('/api/fleet/halt', body)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain(word)
    }
    // Resume needs the confirmation too (a reason is optional).
    expect((await r.post('/api/fleet/resume', {})).status).toBe(400)
    // And the CSRF header, like every unsafe /api call.
    const noCsrf = await r.post(
      '/api/fleet/halt',
      { reason: 'x', confirm: 'halt-all' },
      {
        'x-rudel': '',
      },
    )
    expect(noCsrf.status).toBe(403)
    expect(a.requests.filter((q) => q.path.includes('halt'))).toEqual([])
    expect(w.logged).toEqual([])
  })

  test('fleet halt and resume: per-agent results, logged to Wald', async () => {
    const p = mixedPack()
    const w = wald([waldAgent('fresh', { name: 'Fresh' })])
    const r = await rudel({
      wald: { url: w.url, token: 'wald-secret' },
      lead: { name: 'Nina', wald_slug: 'nina' },
      agents: p.agents,
    })
    const res = await r.post('/api/fleet/halt', { reason: 'runaway spend', confirm: 'halt-all' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      results: Array<{ agent: string; outcome: string }>
      logged: boolean
      log_error: string | null
      scope: string
    }
    expect(body.scope).toBe('fleet')
    expect(body.logged).toBe(true)
    expect(body.log_error).toBeNull()
    const outcomes = Object.fromEntries(body.results.map((x) => [x.agent, x.outcome]))
    expect(outcomes).toEqual({
      fresh: 'halted',
      stopped: 'already_halted',
      old: 'not_supported',
      chat: 'error',
      slow: 'unreachable',
      dead: 'unreachable',
      nowhere: 'unreachable',
    })
    expect(w.logged).toHaveLength(1)
    const d = w.logged[0] as { title: string; decision: string; tags: string[]; decided_by: string }
    expect(d.title).toBe('Fleet halted by Nina')
    expect(d.decided_by).toBe('nina')
    expect(d.tags).toEqual(['rudel', 'halt', 'fleet'])
    expect(d.decision).toContain('runaway spend')
    expect(d.decision).toContain('Fresh (fresh): halted')
    expect(d.decision).toContain('old): not supported')
    expect(w.auths.at(-1)).toBe('Bearer wald-secret')

    const back = await r.post('/api/fleet/resume', { confirm: 'resume-all' })
    const backBody = (await back.json()) as { results: Array<{ agent: string; outcome: string }> }
    const after = Object.fromEntries(backBody.results.map((x) => [x.agent, x.outcome]))
    expect(after.fresh).toBe('resumed')
    expect(after.stopped).toBe('resumed')
    expect(after.old).toBe('not_supported')
    expect((w.logged[1] as { title: string }).title).toBe('Fleet resumed by Nina')
  })

  test('Wald down or failing: the halt still goes through and says it was not logged', async () => {
    const a = egirl({ name: 'a', halt: { halted: false } })
    const r = await rudel({
      wald: { url: 'http://127.0.0.1:1', timeout_ms: 300 },
      agents: { a: { endpoint: a.url } },
    })
    const res = await r.post('/api/fleet/halt', { reason: 'x', confirm: 'halt-all' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      results: Array<{ outcome: string }>
      logged: boolean
      log_error: string
    }
    expect(body.results[0]?.outcome).toBe('halted')
    expect(body.logged).toBe(false)
    expect(body.log_error).toContain('Wald')

    const b = egirl({ name: 'b', halt: { halted: false } })
    const w = wald([], { fail: { 'POST /decisions': 500 } })
    const r2 = await rudel({ wald: { url: w.url }, agents: { b: { endpoint: b.url } } })
    const res2 = await r2.post('/api/agents/b/halt', { reason: 'y' })
    const body2 = (await res2.json()) as typeof body
    expect(body2.results[0]?.outcome).toBe('halted')
    expect(body2.logged).toBe(false)
    expect(body2.log_error).toContain('500')
  })

  test('per-agent halt/resume: logged as "<agent> halted"; GET /halt is proxied', async () => {
    const a = egirl({ name: 'a', token: 'tok-a', halt: { halted: false } })
    const w = wald([waldAgent('emma', { endpoint_url: a.url })])
    const r = await rudel({ wald: { url: w.url }, agents: { emma: { token: 'tok-a' } } })
    const res = await r.post('/api/agents/emma/halt', { reason: 'loop' })
    const body = (await res.json()) as { scope: string; results: Array<{ outcome: string }> }
    expect(body.scope).toBe('agent')
    expect(body.results[0]?.outcome).toBe('halted')
    expect((w.logged[0] as { title: string }).title).toBe('Emma halted')
    expect((w.logged[0] as { tags: string[] }).tags).toContain('emma')
    // No reason or confirmation needed for one agent.
    expect((await r.post('/api/agents/emma/resume')).status).toBe(200)
    expect((w.logged[1] as { title: string }).title).toBe('Emma resumed')

    const state = await r.get('/api/agents/emma/halt')
    expect(await state.json()).toMatchObject({ halted: false })
    expect((await r.post('/api/agents/nobody/halt', {})).status).toBe(404)
  })

  test('no agent or Wald token reaches the client', async () => {
    const a = egirl({ name: 'a', token: 'agent-secret-1', halt: { halted: false } })
    const old = egirl({ name: 'old', token: 'agent-secret-2' })
    const w = wald([waldAgent('a', { endpoint_url: a.url })], {
      token: 'wald-secret-9',
      work: [{ slug: 'w1', title: 'Thing', owner: 'a', status: 'in_progress' }],
    })
    const r = await rudel({
      wald: { url: w.url, token: 'wald-secret-9' },
      agents: {
        a: { token: 'agent-secret-1' },
        old: { endpoint: old.url, token: 'agent-secret-2' },
      },
    })
    const texts = await Promise.all([
      r.post('/api/fleet/halt', { reason: 'x', confirm: 'halt-all' }).then((x) => x.text()),
      r.post('/api/agents/a/resume').then((x) => x.text()),
      r.get('/api/pack').then((x) => x.text()),
      r.get('/api/agents').then((x) => x.text()),
      r.get('/api/agents/a/halt').then((x) => x.text()),
      r.get('/api/lab/work').then((x) => x.text()),
    ])
    for (const t of texts) {
      expect(t).not.toContain('agent-secret')
      expect(t).not.toContain('wald-secret')
      expect(t).not.toContain('Bearer')
    }
    // ...while the agents and Wald did get them.
    expect(a.requests.some((q) => q.auth === 'Bearer agent-secret-1')).toBe(true)
    expect(w.auths).toContain('Bearer wald-secret-9')
  })
})

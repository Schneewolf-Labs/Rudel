import { afterEach, describe, expect, test } from 'bun:test'
import { buildDecisionLog, safeUrl } from '../server/lab'
import { type FakeWald, fakeEgirl, fakeWald, rudelWithLogin, waldAgent } from './fakes'

const running: Array<{ stop(): void }> = []
afterEach(() => {
  for (const s of running.splice(0)) s.stop()
})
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

const work = (slug: string, owner: string | null, status: string, extra = {}) => ({
  id: crypto.randomUUID(),
  slug,
  title: `Work ${slug}`,
  owner,
  status,
  project: 'rudel',
  summary: '',
  blocked_on: null,
  url: null,
  created_at: '2026-12-17T00:00:00Z',
  updated_at: '2026-12-17T00:00:00Z',
  ...extra,
})

const decision = (id: string, title: string, extra = {}) => ({
  id,
  title,
  decision: `Full text of ${title}`,
  decided_by: 'nina',
  recorded_by: 'rudel',
  tags: [],
  context_url: null,
  supersedes_id: null,
  created_at: '2026-12-17T00:00:00Z',
  ...extra,
})

const ID = {
  wiki: '11111111-1111-4111-8111-111111111111',
  res: '22222222-2222-4222-8222-222222222222',
  agent: '33333333-3333-4333-8333-333333333333',
  dec: '44444444-4444-4444-8444-444444444444',
  gone: '55555555-5555-4555-8555-555555555555',
}

describe('lab helpers', () => {
  test('safeUrl keeps http(s) only', () => {
    expect(safeUrl('https://github.com/x')).toBe('https://github.com/x')
    expect(safeUrl('javascript:alert(1)')).toBeNull()
    expect(safeUrl('data:text/html,x')).toBeNull()
    expect(safeUrl('not a url')).toBeNull()
    expect(safeUrl(null)).toBeNull()
  })

  test('decision log links supersedes both ways, within the window', () => {
    const log = buildDecisionLog([
      decision('c', 'Third', { supersedes_id: 'b' }),
      decision('b', 'Second', { supersedes_id: 'a' }),
      decision('x', 'Orphan', { supersedes_id: 'outside-window' }),
      decision('a', 'First', { context_url: 'javascript:x' }),
    ])
    const by = Object.fromEntries(log.map((d) => [d.id, d]))
    expect(log.map((d) => d.id)).toEqual(['c', 'b', 'x', 'a'])
    expect(by.a?.superseded_by).toEqual({ id: 'b', title: 'Second' })
    expect(by.b?.superseded_by).toEqual({ id: 'c', title: 'Third' })
    expect(by.b?.supersedes).toEqual({ id: 'a', title: 'First' })
    expect(by.c?.superseded_by).toBeNull()
    expect(by.x?.supersedes).toEqual({ id: 'outside-window', title: '' })
    expect(by.a?.context_url).toBeNull()
  })
})

describe('lab routes against a fake Wald', () => {
  function fullWald() {
    return wald([waldAgent('emma', { id: ID.agent }), waldAgent('lyra')], {
      token: 'wt',
      work: [
        work('w-prog', 'emma', 'in_progress', { url: 'https://github.com/a/b/pull/1' }),
        work('w-block', 'lyra', 'blocked', {
          blocked_on: 'Nina: approve spend',
          url: 'javascript:x',
        }),
        work('w-review', 'emma', 'review'),
        work('w-odd', 'emma', 'paused'),
      ],
      backlog: [work('w-later', null, 'backlog')],
      decisions: [
        decision('d2', 'Use Postgres 17', { tags: ['infra', 'db'], supersedes_id: 'd1' }),
        decision('d1', 'Use Postgres 16', { tags: ['infra'] }),
      ],
      search: [
        {
          source_type: 'wiki',
          source_id: ID.wiki,
          title: 'Runbook',
          snippet: 'restart',
          score: 0.9,
        },
        {
          source_type: 'resource',
          source_id: ID.res,
          title: 'Merlina',
          snippet: 'gpu',
          score: 0.8,
        },
        { source_type: 'agent', source_id: ID.agent, title: 'Emma', snippet: 'lead', score: 0.7 },
        { source_type: 'decision', source_id: ID.dec, title: 'Use PG', snippet: 'pg', score: 0.6 },
        { source_type: 'wiki', source_id: ID.gone, title: 'Hidden', snippet: '', score: 0.5 },
      ],
      wiki: [
        {
          id: ID.wiki,
          slug: 'runbook',
          title: 'Runbook',
          space: 'ops',
          content: '# Runbook\n\n<script>alert(1)</script> **restart** it',
          tags: ['ops'],
          version: 3,
          updated_at: '2026-12-17T00:00:00Z',
        },
      ],
      resources: [
        {
          id: ID.res,
          slug: 'merlina',
          name: 'Merlina',
          kind: 'service',
          description: 'Trainer',
          connection: { url: 'http://gpu:8000' },
          auth: { token: 'resource-secret' },
          docs_url: 'https://docs',
          owner: 'nina',
          tags: [],
          status: 'active',
        },
      ],
    })
  }

  test('work board: grouped by status, backlog, owner names, safe links', async () => {
    const w = fullWald()
    const r = await rudel({ wald: { url: w.url, token: 'wt' } })
    const res = await r.get('/api/lab/work')
    expect(res.status).toBe(200)
    const b = (await res.json()) as {
      groups: Record<string, Array<Record<string, unknown>>>
      other: Array<Record<string, unknown>>
      backlog_supported: boolean
    }
    expect(b.groups.in_progress?.map((i) => i.slug)).toEqual(['w-prog'])
    expect(b.groups.in_progress?.[0]).toMatchObject({
      owner: 'emma',
      owner_name: 'Emma',
      project: 'rudel',
      url: 'https://github.com/a/b/pull/1',
    })
    expect(b.groups.blocked?.[0]).toMatchObject({ blocked_on: 'Nina: approve spend', url: null })
    expect(b.groups.review?.map((i) => i.slug)).toEqual(['w-review'])
    expect(b.groups.backlog?.[0]).toMatchObject({ slug: 'w-later', owner: null })
    expect(b.other.map((i) => i.slug)).toEqual(['w-odd'])
    expect(b.backlog_supported).toBe(true)
  })

  test('a Wald without backlog (#20) still gives the board', async () => {
    const w = wald([], { work: [work('a', 'emma', 'in_progress')], backlog: 'unsupported' })
    const r = await rudel({ wald: { url: w.url } })
    const b = (await (await r.get('/api/lab/work')).json()) as {
      backlog_supported: boolean
      backlog_error: string | null
      groups: Record<string, unknown[]>
    }
    expect(b.backlog_supported).toBe(false)
    expect(b.backlog_error).toBeNull()
    expect(b.groups.in_progress).toHaveLength(1)
    expect(b.groups.backlog).toEqual([])
  })

  test('decisions: newest first with chains and tags', async () => {
    const w = fullWald()
    const r = await rudel({ wald: { url: w.url, token: 'wt' } })
    const b = (await (await r.get('/api/lab/decisions')).json()) as {
      decisions: Array<{ id: string; superseded_by: { id: string } | null }>
      tags: string[]
    }
    expect(b.decisions.map((d) => d.id)).toEqual(['d2', 'd1'])
    expect(b.decisions[1]?.superseded_by?.id).toBe('d2')
    expect(b.tags).toEqual(['infra', 'db'])
    expect(w.requests.some((q) => q.path === '/decisions?limit=200')).toBe(true)
  })

  test('search: hits link to wiki, resource, agent and decision; unknown ids stay unlinked', async () => {
    const w = fullWald()
    const r = await rudel({ wald: { url: w.url, token: 'wt' } })
    expect((await r.get('/api/lab/search?q=')).status).toBe(400)
    const res = await r.get(`/api/lab/search?q=${encodeURIComponent('restart & pg')}`)
    const b = (await res.json()) as {
      hits: Array<{ title: string; target: unknown }>
      link_error: string | null
    }
    expect(b.hits.map((h) => h.target)).toEqual([
      { kind: 'wiki', slug: 'runbook' },
      { kind: 'resource', slug: 'merlina' },
      { kind: 'agent', slug: 'emma' },
      { kind: 'decision', id: ID.dec },
      null,
    ])
    expect(b.link_error).toBeNull()
    expect(w.requests.some((q) => q.path === '/search?q=restart%20%26%20pg&top_k=20')).toBe(true)
  })

  test('wiki page and resource viewer; resource credentials never leave the server', async () => {
    const w = fullWald()
    const r = await rudel({ wald: { url: w.url, token: 'wt' } })
    const page = (await (await r.get('/api/lab/wiki/runbook')).json()) as { content: string }
    // Raw markdown: the browser renders it through markdown.ts, which escapes it.
    expect(page.content).toContain('<script>')
    expect((await r.get('/api/lab/wiki/missing')).status).toBe(404)
    expect((await r.get('/api/lab/wiki/..%2Fagents')).status).toBe(400)
    const resText = await (await r.get('/api/lab/resources/merlina')).text()
    expect(JSON.parse(resText)).toMatchObject({ name: 'Merlina', docs_url: 'https://docs/' })
    expect(resText).not.toContain('resource-secret')
    expect(resText).not.toContain('gpu:8000')
  })

  test('agent traffic is a documented placeholder', async () => {
    const w = fullWald()
    const r = await rudel({ wald: { url: w.url, token: 'wt' } })
    const b = (await (await r.get('/api/lab/traffic')).json()) as {
      available: boolean
      reason: string
    }
    expect(b.available).toBe(false)
    expect(b.reason).toContain('wald-gaps.md')
  })

  test('pack tiles carry each agent’s in-progress / blocked work', async () => {
    const e = fakeEgirl({ name: 'emma' })
    running.push(e)
    const w = wald([waldAgent('emma', { endpoint_url: e.url })], {
      work: [
        work('a', 'emma', 'in_progress'),
        work('b', 'emma', 'review'),
        work('c', 'lyra', 'blocked'),
      ],
    })
    const r = await rudel({ wald: { url: w.url } })
    const b = (await (await r.get('/api/pack')).json()) as {
      agents: Array<{ slug: string; work: Array<{ slug: string }> }>
      work_error: string | null
    }
    expect(b.work_error).toBeNull()
    expect(b.agents[0]?.work.map((x) => x.slug)).toEqual(['a'])
  })
})

describe('Wald down or failing', () => {
  test('every Lab panel fails on its own, as a 502 (never a 401); Pack and Decisions still work', async () => {
    const e = fakeEgirl({ name: 'emma', asks: [{ id: 'q1', question: 'ok?', kind: 'ask' }] })
    running.push(e)
    const r = await rudel({
      wald: { url: 'http://127.0.0.1:1', timeout_ms: 300 },
      agents: { emma: { endpoint: e.url } },
    })
    for (const path of [
      '/api/lab/work',
      '/api/lab/decisions',
      '/api/lab/search?q=x',
      '/api/lab/wiki/runbook',
    ]) {
      const res = await r.get(path)
      expect(res.status).toBe(502)
      expect(((await res.json()) as { error: string }).error).toContain('Wald')
    }
    expect((await r.get('/api/lab/traffic')).status).toBe(200)
    const pack = await r.get('/api/pack')
    expect(pack.status).toBe(200)
    const pb = (await pack.json()) as { agents: Array<{ online: boolean }>; work_error: string }
    expect(pb.agents[0]?.online).toBe(true)
    expect(pb.work_error).toContain('Wald')
    const asks = (await (await r.get('/api/asks')).json()) as { asks: unknown[] }
    expect(asks.asks).toHaveLength(1)
  })

  test('one failing Wald route takes down only its own panel', async () => {
    const w = wald([], {
      fail: { 'GET /decisions': 500, 'GET /wiki': 500 },
      work: [work('a', 'emma', 'in_progress')],
      search: [{ source_type: 'wiki', source_id: ID.wiki, title: 'T', snippet: '', score: 1 }],
    })
    const r = await rudel({ wald: { url: w.url } })
    expect((await r.get('/api/lab/work')).status).toBe(200)
    expect((await r.get('/api/lab/decisions')).status).toBe(502)
    // Search answers; only the id → slug link is missing, and it says why.
    const s = (await (await r.get('/api/lab/search?q=t')).json()) as {
      hits: Array<{ target: unknown }>
      link_error: string
    }
    expect(s.hits[0]?.target).toBeNull()
    expect(s.link_error).toContain('500')
  })

  test("Wald rejecting rudel's token is a 502, so the phone isn't logged out", async () => {
    const w = wald([], { token: 'right' })
    const r = await rudel({ wald: { url: w.url, token: 'wrong' } })
    const res = await r.get('/api/lab/work')
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: string }).error).toContain('401')
  })

  test('no [wald] configured: Lab panels say so with a 503', async () => {
    const r = await rudel({ agents: { emma: { endpoint: 'http://127.0.0.1:1' } } })
    const res = await r.get('/api/lab/decisions')
    expect(res.status).toBe(503)
    expect(((await res.json()) as { error: string }).error).toContain('not configured')
  })
})

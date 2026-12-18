import { afterEach, describe, expect, test } from 'bun:test'
import { parseConfig } from '../server/config'
import { DirectoryService } from '../server/directory'
import { attachInstalls, isStale, sameCommit, steps, updateCode } from '../server/installs'
import type { CommandRunner } from '../server/shell'
import {
  type AgentClient,
  type DrainState,
  NEVER_CAME_BACK,
  parseUpdateBody,
  redactor,
  type UpdateJob,
  UpdateService,
} from '../server/update'
import { UpstreamError } from '../server/upstream'
import { fakeEgirl, fakeWald, rudelWithLogin, testConfig } from './fakes'

const OLD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)

const running: Array<{ stop(): void }> = []
afterEach(() => {
  for (const s of running.splice(0)) s.stop()
})

// --- A fake checkout behind a fake command runner --------------------------------------------

interface Repo {
  head: string
  remote: string
  dirty?: string
  detached?: boolean
  diverged?: boolean
  depsChanged?: boolean
  fetchFails?: boolean
  installFails?: boolean
  typecheckFails?: boolean
  /** Printed by every command, to prove job output is scrubbed. */
  noise?: string
}

/** Undo shellQuote for one argument: '...' with '\'' for each quote inside. */
function unquote(a: string): string {
  expect(a.startsWith("'") && a.endsWith("'")).toBe(true)
  return a.slice(1, -1).replaceAll("'\\''", "'")
}

function fakeRunner(repos: Record<string, Repo>) {
  /** Every argv as spawned (ssh-wrapped when remote). */
  const spawned: string[][] = []
  /** The argv each one runs on its host, with the host ('local' or the ssh destination). */
  const calls: Array<{ host: string; argv: string[] }> = []
  const run: CommandRunner = async (argv) => {
    spawned.push(argv)
    let host = 'local'
    let inner = argv
    if (argv[0] === 'ssh') {
      const dd = argv.indexOf('--')
      host = argv[dd - 1] as string
      inner = argv.slice(dd + 1).map(unquote)
    }
    calls.push({ host, argv: inner })
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: r?.noise ?? '', timedOut: false })
    const fail = (stderr: string, code = 1) => ({
      code,
      stdout: '',
      stderr: `${stderr}${r?.noise ? `\n${r.noise}` : ''}`,
      timedOut: false,
    })
    const path = inner[0] === 'git' ? (inner[2] as string) : (inner[3] as string)
    const r = repos[path]
    if (!r) return fail(`no repo at ${path}`, 128)
    const a = inner.join(' ')
    if (inner[0] === 'git') {
      const cmd = inner.slice(3)
      switch (cmd[0]) {
        case 'fetch':
          return r.fetchFails ? fail('fatal: could not read from remote', 128) : ok()
        case 'status':
          return ok(r.dirty ?? '')
        case 'symbolic-ref':
          return r.detached ? fail('', 1) : ok('main\n')
        case 'rev-parse':
          if (cmd[1] === '--short') return ok(`${r.head.slice(0, 7)}\n`)
          if (cmd[1] === '--verify') return ok(`${r.remote}\n`)
          return ok(`${r.head}\n`)
        case 'merge-base':
          return r.diverged ? fail('', 1) : ok()
        case 'merge':
          r.head = r.remote
          return ok('Fast-forward\n')
        case 'diff':
          return ok(r.depsChanged ? 'bun.lock\npackage.json\n' : '')
        case 'reset':
          r.head = cmd[2] as string
          return ok(`HEAD is now at ${r.head.slice(0, 7)}\n`)
      }
    }
    if (inner[1] === 'install') return r.installFails ? fail('error: lockfile had changes') : ok()
    if (inner[1] === 'run' && inner[4] === 'typecheck') {
      return r.typecheckFails ? fail("src/x.ts(1,1): error TS2322: Type 'a' is not 'b'.") : ok()
    }
    return fail(`unexpected command: ${a}`, 127)
  }
  return { run, spawned, calls }
}

const install = (extra: Record<string, unknown> = {}) => ({
  name: 'sabre',
  path: '/srv/egirl',
  agents: ['emma', 'luna', 'nova'],
  ...extra,
})

function configWith(raw: Record<string, unknown> = {}) {
  return testConfig({
    agents: {
      emma: { endpoint: 'http://emma.test', token: 'tok-emma-secret' },
      luna: { endpoint: 'http://luna.test', token: 'tok-luna-secret' },
      nova: { endpoint: 'http://nova.test', token: 'tok-nova-secret' },
    },
    installs: [install()],
    ...raw,
  })
}

// --- A fake pack behind a fake AgentClient ---------------------------------------------------

interface FakeAgent {
  commit: string | null
  /** POST /drain fails with this status (404: an egirl from before drain). */
  drainStatus?: number
  /** Polls it answers nothing for while it restarts. */
  downPolls?: number
  /** What it comes back running (default NEW). */
  restartTo?: string
  /** Stays busy until the drain times out. */
  neverIdle?: boolean
  /** Goes down and never comes back. */
  neverBack?: boolean
}

function fakePack(agents: Record<string, FakeAgent>) {
  const events: string[] = []
  const state: Record<string, { draining: boolean; polls: number }> = {}
  let concurrent = 0
  let maxConcurrent = 0
  const drains: Record<string, { reason: string; timeout_s: number }> = {}
  const find = (slug: string) => {
    const a = agents[slug]
    if (!a) throw new UpstreamError('unreachable: no such agent', 502, 'unreachable')
    state[slug] ??= { draining: false, polls: 0 }
    return { a, s: state[slug] }
  }
  const finish = (slug: string, what: string) => {
    concurrent--
    events.push(`${what}:${slug}`)
  }
  const client: AgentClient = {
    async commit(t) {
      const slug = t.agent.slug
      const { a, s } = find(slug)
      if (!s.draining) return a.commit
      s.polls++
      if (a.neverIdle) return a.commit
      if (a.neverBack || s.polls <= (a.downPolls ?? 1)) {
        throw new UpstreamError('unreachable: connection refused', 502, 'unreachable')
      }
      a.commit = a.restartTo ?? NEW
      s.draining = false
      finish(slug, 'back')
      return a.commit
    },
    async drain(t, body): Promise<DrainState> {
      const slug = t.agent.slug
      const { a, s } = find(slug)
      events.push(`drain:${slug}`)
      if (a.drainStatus) throw new UpstreamError(`/drain answered ${a.drainStatus}`, a.drainStatus)
      drains[slug] = body
      s.draining = true
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      return { active: true, generation: 4, outcome: null }
    },
    async drainState(t): Promise<DrainState> {
      const { a, s } = find(t.agent.slug)
      if (a.neverIdle && s.polls >= 3) {
        if (s.draining) {
          s.draining = false
          finish(t.agent.slug, 'gaveup')
        }
        return { active: false, generation: 4, outcome: 'timed_out' }
      }
      return { active: s.draining, generation: 4, outcome: null }
    },
    async cancelDrain(t): Promise<DrainState> {
      const { s } = find(t.agent.slug)
      if (s.draining) {
        s.draining = false
        finish(t.agent.slug, 'withdrawn')
      }
      return { active: false, generation: 4, outcome: 'cancelled' }
    },
  }
  return {
    client,
    events,
    drains,
    get maxConcurrent() {
      return maxConcurrent
    },
  }
}

async function runJob(
  config: ReturnType<typeof configWith>,
  runner: ReturnType<typeof fakeRunner>,
  pack: ReturnType<typeof fakePack>,
  opts: { graceMs?: number } = {},
): Promise<UpdateJob> {
  const svc = new UpdateService(config, new DirectoryService(config), {
    run: runner.run,
    client: pack.client,
    pollMs: 2,
    graceMs: opts.graceMs ?? 2000,
  })
  expect(svc.start(config.installs)).not.toBeNull()
  await svc.done
  return svc.current() as UpdateJob
}

const states = (job: UpdateJob) =>
  Object.fromEntries(job.installs.flatMap((i) => i.agents.map((a) => [a.agent, a.state])))

// --- Config ----------------------------------------------------------------------------------

describe('[[installs]] config', () => {
  test('defaults: ref origin/main, local, bun on PATH, drain timeout 3600 s', () => {
    const c = configWith()
    expect(c.installs).toEqual([
      {
        name: 'sabre',
        path: '/srv/egirl',
        ref: 'origin/main',
        host: null,
        agents: ['emma', 'luna', 'nova'],
        bun: 'bun',
        drainTimeoutS: 3600,
      },
    ])
  })

  test('rejects anything that could become an option, a second command or a bad path', () => {
    const bad: Array<Record<string, unknown>> = [
      { path: 'relative/egirl' },
      { path: '/srv/egirl\nrm -rf /' },
      { ref: '--upload-pack=sh' },
      { ref: 'origin/main;reboot' },
      { ref: 'origin/../x' },
      { ref: 'main@{1}' },
      { host: '-oProxyCommand=sh' },
      { host: 'user@host; reboot' },
      { host: 'a b' },
      { bun: 'bun; reboot' },
      { bun: 'relative/bun' },
      { agents: [] },
      { agents: ['../x'] },
      { name: 'has space' },
      { drain_timeout_s: 0 },
    ]
    for (const extra of bad) {
      expect(() => configWith({ installs: [install(extra)] })).toThrow()
    }
    expect(() =>
      configWith({ installs: [install(), install({ name: 'other', agents: ['emma'] })] }),
    ).toThrow(/both installs/)
    expect(() => configWith({ installs: [install(), install()] })).toThrow(/twice/)
  })

  test('accepts an ssh install with a custom bun and ref', () => {
    const c = configWith({
      installs: [
        install({
          host: 'enakamura@192.168.72.114',
          bun: '/home/enakamura/.bun/bin/bun',
          ref: 'origin/release-1.x',
          drain_timeout_s: 600,
        }),
      ],
    })
    expect(c.installs[0]).toMatchObject({
      host: 'enakamura@192.168.72.114',
      bun: '/home/enakamura/.bun/bin/bun',
      ref: 'origin/release-1.x',
      drainTimeoutS: 600,
    })
  })

  test('no installs is fine (the feature is just off)', () => {
    expect(
      parseConfig({ auth: { password: 'longenough' }, agents: { a: {} } }, {}).installs,
    ).toEqual([])
  })
})

// --- Step one: the code --------------------------------------------------------------------

describe('updateCode', () => {
  const local = () =>
    configWith().installs[0] as NonNullable<ReturnType<typeof configWith>['installs'][0]>

  test('runs exactly these argvs, locally, when the lockfile changed', async () => {
    const r = fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW, depsChanged: true } })
    const lines: string[] = []
    const out = await updateCode(local(), { run: r.run, log: (l) => lines.push(l) })
    expect(out).toEqual({ ok: true, oldHead: OLD, newHead: NEW, changed: true })
    expect(r.spawned).toEqual([
      ['git', '-C', '/srv/egirl', 'fetch', 'origin'],
      ['git', '-C', '/srv/egirl', 'status', '--porcelain', '--untracked-files=no'],
      ['git', '-C', '/srv/egirl', 'symbolic-ref', '-q', '--short', 'HEAD'],
      ['git', '-C', '/srv/egirl', 'rev-parse', 'HEAD'],
      ['git', '-C', '/srv/egirl', 'rev-parse', '--verify', '--quiet', 'origin/main^{commit}'],
      ['git', '-C', '/srv/egirl', 'merge-base', '--is-ancestor', 'HEAD', 'origin/main'],
      ['git', '-C', '/srv/egirl', 'merge', '--ff-only', 'origin/main'],
      ['git', '-C', '/srv/egirl', 'rev-parse', 'HEAD'],
      [
        'git',
        '-C',
        '/srv/egirl',
        'diff',
        '--name-only',
        OLD,
        NEW,
        '--',
        'bun.lock',
        'package.json',
      ],
      ['bun', 'install', '--cwd', '/srv/egirl', '--frozen-lockfile'],
      ['bun', 'run', '--cwd', '/srv/egirl', 'typecheck'],
    ])
    expect(lines).toContain('$ git -C /srv/egirl fetch origin')
  })

  test('over ssh: the same argvs, each prefixed and quoted', async () => {
    const i = configWith({
      installs: [install({ host: 'enakamura@192.168.72.114', bun: '/opt/bun/bin/bun' })],
    }).installs[0] as ReturnType<typeof local>
    const r = fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW, depsChanged: true } })
    const lines: string[] = []
    await updateCode(i, { run: r.run, log: (l) => lines.push(l) })
    const ssh = [
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      'enakamura@192.168.72.114',
      '--',
    ]
    const q = (...a: string[]) => [...ssh, ...a.map((x) => `'${x}'`)]
    expect(r.spawned[0]).toEqual(q('git', '-C', '/srv/egirl', 'fetch', 'origin'))
    expect(r.spawned[6]).toEqual(q('git', '-C', '/srv/egirl', 'merge', '--ff-only', 'origin/main'))
    expect(r.spawned[9]).toEqual(
      q('/opt/bun/bin/bun', 'install', '--cwd', '/srv/egirl', '--frozen-lockfile'),
    )
    expect(r.spawned[10]).toEqual(q('/opt/bun/bin/bun', 'run', '--cwd', '/srv/egirl', 'typecheck'))
    // Unwrapped, they are exactly the argvs a local install runs.
    const localRun = fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW, depsChanged: true } })
    await updateCode({ ...i, host: null }, { run: localRun.run, log: () => {} })
    expect(r.calls.map((c) => c.argv)).toEqual(localRun.spawned)
    expect(r.calls[0]?.argv).toEqual(steps(i).fetch)
    expect(r.calls.every((c) => c.host === 'enakamura@192.168.72.114')).toBe(true)
    expect(lines[0]).toBe('[enakamura@192.168.72.114] $ git -C /srv/egirl fetch origin')
  })

  test('bun install is skipped when neither bun.lock nor package.json changed', async () => {
    const r = fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } })
    const out = await updateCode(local(), { run: r.run, log: () => {} })
    expect(out.ok).toBe(true)
    expect(r.calls.some((c) => c.argv[1] === 'install')).toBe(false)
    expect(r.calls.at(-1)?.argv).toEqual(['bun', 'run', '--cwd', '/srv/egirl', 'typecheck'])
  })

  test('already at the ref: no merge, no install, still typechecks', async () => {
    const r = fakeRunner({ '/srv/egirl': { head: NEW, remote: NEW } })
    const out = await updateCode(local(), { run: r.run, log: () => {} })
    expect(out).toEqual({ ok: true, oldHead: NEW, newHead: NEW, changed: false })
    const verbs = r.calls.map((c) => c.argv[3] ?? c.argv[1])
    expect(verbs).not.toContain('merge')
    expect(verbs).not.toContain('diff')
    expect(r.calls.at(-1)?.argv[4]).toBe('typecheck')
  })

  test('a dirty checkout is refused before anything changes', async () => {
    const repo = { head: OLD, remote: NEW, dirty: ' M src/agent.ts\n' }
    const r = fakeRunner({ '/srv/egirl': repo })
    const lines: string[] = []
    const out = await updateCode(local(), { run: r.run, log: (l) => lines.push(l) })
    expect(out).toMatchObject({ ok: false, status: 'refused' })
    expect(!out.ok && out.reason).toContain('uncommitted changes')
    expect(r.calls.map((c) => c.argv[3])).toEqual(['fetch', 'status'])
    expect(repo.head).toBe(OLD)
    expect(lines.join('\n')).toContain('M src/agent.ts')
  })

  test('detached HEAD and a branch that does not fast-forward are refused', async () => {
    const d = fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW, detached: true } })
    const out1 = await updateCode(local(), { run: d.run, log: () => {} })
    expect(!out1.ok && out1.reason).toContain('not on a branch')
    const v = fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW, diverged: true } })
    const out2 = await updateCode(local(), { run: v.run, log: () => {} })
    expect(out2).toMatchObject({ ok: false, status: 'refused' })
    expect(!out2.ok && out2.reason).toContain("can't fast-forward")
    expect(v.calls.some((c) => c.argv[3] === 'merge')).toBe(false)
  })

  test('typecheck failure rolls back to the recorded old HEAD', async () => {
    const repo = { head: OLD, remote: NEW, typecheckFails: true }
    const r = fakeRunner({ '/srv/egirl': repo })
    const lines: string[] = []
    const out = await updateCode(local(), { run: r.run, log: (l) => lines.push(l) })
    expect(out).toMatchObject({ ok: false, status: 'rolled_back', oldHead: OLD, newHead: NEW })
    expect(r.calls.at(-1)?.argv).toEqual(['git', '-C', '/srv/egirl', 'reset', '--hard', OLD])
    expect(repo.head).toBe(OLD)
    expect(lines.join('\n')).toContain('error TS2322')
  })

  test('typecheck failure after a lockfile change reinstalls the old dependencies too', async () => {
    const r = fakeRunner({
      '/srv/egirl': { head: OLD, remote: NEW, typecheckFails: true, depsChanged: true },
    })
    const out = await updateCode(local(), { run: r.run, log: () => {} })
    expect(out).toMatchObject({ ok: false, status: 'rolled_back' })
    expect(r.calls.slice(-2).map((c) => c.argv)).toEqual([
      ['git', '-C', '/srv/egirl', 'reset', '--hard', OLD],
      ['bun', 'install', '--cwd', '/srv/egirl', '--frozen-lockfile'],
    ])
  })

  test('a failed fetch changes nothing', async () => {
    const r = fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW, fetchFails: true } })
    const out = await updateCode(local(), { run: r.run, log: () => {} })
    expect(out).toMatchObject({ ok: false, status: 'failed' })
    expect(r.calls).toHaveLength(1)
  })
})

// --- Step two: the rolling drain ---------------------------------------------------------

describe('rolling drain', () => {
  test('success: one agent at a time, in config order, each onto the new commit', async () => {
    const pack = fakePack({
      emma: { commit: 'aaaaaaa', downPolls: 3 },
      luna: { commit: 'aaaaaaa' },
      nova: { commit: 'aaaaaaa', downPolls: 2 },
    })
    const job = await runJob(
      configWith(),
      fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } }),
      pack,
    )
    expect(job.status).toBe('succeeded')
    expect(pack.events).toEqual([
      'drain:emma',
      'back:emma',
      'drain:luna',
      'back:luna',
      'drain:nova',
      'back:nova',
    ])
    expect(pack.maxConcurrent).toBe(1)
    expect(states(job)).toEqual({ emma: 'updated', luna: 'updated', nova: 'updated' })
    expect(pack.drains.emma).toEqual({ reason: 'Rudel update to bbbbbbb', timeout_s: 3600 })
    const i = job.installs[0]
    expect(i).toMatchObject({ status: 'done', old_commit: OLD, new_commit: NEW, host: 'local' })
    for (const a of i?.agents ?? []) {
      expect(a.from_commit).toBe('aaaaaaa')
      expect(a.to_commit).toBe(NEW)
      expect(a.ended_at).toBeGreaterThanOrEqual(a.started_at as number)
    }
  })

  test('404 on /drain → needs a manual restart, and the run carries on', async () => {
    const pack = fakePack({
      emma: { commit: 'aaaaaaa', drainStatus: 404 },
      luna: { commit: 'aaaaaaa' },
      nova: { commit: 'aaaaaaa' },
    })
    const job = await runJob(
      configWith(),
      fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } }),
      pack,
    )
    expect(states(job)).toEqual({ emma: 'needs_manual_restart', luna: 'updated', nova: 'updated' })
    expect(job.status).toBe('partial')
  })

  test('drain gave up (timed_out) → skipped with the reason, and the run carries on', async () => {
    const pack = fakePack({
      emma: { commit: 'aaaaaaa' },
      luna: { commit: 'aaaaaaa', neverIdle: true },
      nova: { commit: 'aaaaaaa' },
    })
    const job = await runJob(
      configWith(),
      fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } }),
      pack,
    )
    expect(states(job)).toEqual({ emma: 'updated', luna: 'skipped', nova: 'updated' })
    const luna = job.installs[0]?.agents[1]
    expect(luna?.detail).toContain('gave up')
    expect(luna?.to_commit).toBe('aaaaaaa')
  })

  test('an agent that never comes back stops the run; later agents and installs are untouched', async () => {
    const pack = fakePack({
      emma: { commit: 'aaaaaaa' },
      luna: { commit: 'aaaaaaa', neverBack: true },
      nova: { commit: 'aaaaaaa' },
      kai: { commit: 'aaaaaaa' },
    })
    const config = configWith({
      agents: {
        emma: { endpoint: 'http://emma.test' },
        luna: { endpoint: 'http://luna.test' },
        nova: { endpoint: 'http://nova.test' },
        kai: { endpoint: 'http://kai.test' },
      },
      installs: [
        install({ drain_timeout_s: 1 }),
        { name: 'kai', path: '/srv/kai', agents: ['kai'] },
      ],
    })
    const runner = fakeRunner({
      '/srv/egirl': { head: OLD, remote: NEW },
      '/srv/kai': { head: OLD, remote: NEW },
    })
    const t0 = Date.now()
    const job = await runJob(config, runner, pack, { graceMs: 50 })
    // Deadline: timeout_s (1 s) + grace.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1000)
    expect(job.status).toBe('stopped')
    expect(states(job)).toEqual({
      emma: 'updated',
      luna: 'failed',
      nova: 'waiting',
      kai: 'waiting',
    })
    expect(job.installs[0]?.agents[1]?.detail).toContain(NEVER_CAME_BACK)
    expect(job.stopped_reason).toContain('luna didn')
    expect(job.stopped_reason).toContain('not touched')
    expect(job.installs[1]?.status).toBe('stopped')
    expect(pack.events).toEqual(['drain:emma', 'back:emma', 'drain:luna'])
    // The second install's code wasn't touched either.
    expect(runner.calls.some((c) => c.argv[2] === '/srv/kai')).toBe(false)
  })

  test('typecheck failure: rolled back, and no agent is drained', async () => {
    const pack = fakePack({ emma: { commit: 'aaaaaaa' }, luna: { commit: 'aaaaaaa' } })
    const job = await runJob(
      configWith(),
      fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW, typecheckFails: true } }),
      pack,
    )
    expect(pack.events).toEqual([])
    expect(job.installs[0]?.status).toBe('rolled_back')
    expect(job.installs[0]?.new_commit).toBe(OLD)
    expect(job.installs[0]?.detail).toContain('not drained')
    expect(states(job)).toEqual({ emma: 'waiting', luna: 'waiting', nova: 'waiting' })
    expect(job.status).toBe('partial')
  })

  test('an agent already on the new commit is not restarted; a halted one drains like any other', async () => {
    const pack = fakePack({
      emma: { commit: 'bbbbbbbbb' },
      luna: { commit: 'aaaaaaa' },
      nova: { commit: 'aaaaaaa' },
    })
    const job = await runJob(
      configWith(),
      fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } }),
      pack,
    )
    expect(states(job)).toEqual({ emma: 'updated', luna: 'updated', nova: 'updated' })
    expect(pack.events).not.toContain('drain:emma')
  })
})

// --- Routes: confirm, 409, cancel, Wald, secrets -------------------------------------------

describe('/api/fleet/update', () => {
  async function rudel(raw: Record<string, unknown>, deps: Parameters<typeof rudelWithLogin>[1]) {
    const r = await rudelWithLogin(raw, deps)
    running.push(r)
    return r
  }
  async function settle(r: Awaited<ReturnType<typeof rudel>>): Promise<UpdateJob> {
    for (let i = 0; i < 500; i++) {
      const { job } = (await (await r.get('/api/fleet/update')).json()) as { job: UpdateJob }
      if (job.status !== 'running') return job
      await Bun.sleep(10)
    }
    throw new Error('job never finished')
  }
  const agents = {
    emma: { endpoint: 'http://emma.test', token: 'tok-emma-secret' },
    luna: { endpoint: 'http://luna.test', token: 'tok-luna-secret' },
  }

  test('needs the confirm string and known install names; touches nothing otherwise', async () => {
    const runner = fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } })
    const r = await rudel(
      { agents, installs: [install({ agents: ['emma', 'luna'] })] },
      { update: { run: runner.run, client: fakePack({}).client, pollMs: 2 } },
    )
    for (const [body, word] of [
      [undefined, 'confirm'],
      [{}, 'confirm'],
      [{ confirm: 'yes' }, 'confirm'],
      [{ confirm: 'halt-all' }, 'confirm'],
      [{ confirm: 'update-all', installs: ['nope'] }, 'unknown install'],
      [{ confirm: 'update-all', installs: [] }, 'empty'],
      [{ confirm: 'update-all', installs: 'sabre' }, 'list'],
    ] as Array<[unknown, string]>) {
      const res = await r.post('/api/fleet/update', body)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain(word)
    }
    expect(
      (await r.post('/api/fleet/update', { confirm: 'update-all' }, { 'x-rudel': '' })).status,
    ).toBe(403)
    expect(runner.calls).toEqual([])
    expect(((await (await r.get('/api/fleet/update')).json()) as { job: unknown }).job).toBeNull()
  })

  test('the request cannot steer paths, refs, hosts or commands', () => {
    const config = configWith()
    const chosen = parseUpdateBody(
      {
        confirm: 'update-all',
        installs: ['sabre'],
        path: '/etc',
        ref: '--upload-pack=sh',
        host: 'evil',
        bun: '/bin/sh',
      },
      config,
    )
    expect(chosen).toEqual(config.installs)
  })

  test('409 while a run is going; DELETE cancels it and withdraws the drain in progress', async () => {
    const pack = fakePack({
      emma: { commit: 'aaaaaaa', neverBack: true },
      luna: { commit: 'aaaaaaa' },
    })
    const w = fakeWald([])
    running.push(w)
    const r = await rudel(
      {
        wald: { url: w.url },
        lead: { name: 'Nina' },
        agents,
        installs: [install({ agents: ['emma', 'luna'] })],
      },
      {
        update: {
          run: fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } }).run,
          client: pack.client,
          pollMs: 5,
          graceMs: 60_000,
        },
      },
    )
    expect((await r.del('/api/fleet/update')).status).toBe(409) // nothing running yet
    const first = await r.post('/api/fleet/update', { confirm: 'update-all' })
    expect(first.status).toBe(202)
    const second = await r.post('/api/fleet/update', { confirm: 'update-all' })
    expect(second.status).toBe(409)
    expect(((await second.json()) as { error: string }).error).toContain('already running')

    // Wait until emma is mid-drain, then cancel.
    for (let i = 0; i < 200 && !pack.events.includes('drain:emma'); i++) await Bun.sleep(5)
    const res = await r.del('/api/fleet/update')
    expect(res.status).toBe(200)
    const job = await settle(r)
    expect(job.status).toBe('cancelled')
    expect(pack.events).toEqual(['drain:emma', 'withdrawn:emma'])
    expect(states(job)).toEqual({ emma: 'skipped', luna: 'waiting' })
    expect(job.installs[0]?.agents[0]?.detail).toContain('withdrawn')
    expect((w.logged.at(-1) as { title: string }).title).toBe(
      'Fleet update to bbbbbbb cancelled by Nina',
    )

    // And a new run may start once it ended.
    const again = await r.post('/api/fleet/update', { confirm: 'update-all' })
    expect(again.status).toBe(202)
    await r.del('/api/fleet/update')
    await settle(r)
  })

  test('logs the start and the outcome to Wald', async () => {
    const w = fakeWald([])
    running.push(w)
    const r = await rudel(
      {
        wald: { url: w.url, token: 'wald-secret-token' },
        lead: { name: 'Nina', wald_slug: 'nina' },
        agents,
        installs: [install({ agents: ['emma', 'luna'] })],
      },
      {
        update: {
          run: fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } }).run,
          client: fakePack({
            emma: { commit: 'aaaaaaa' },
            luna: { commit: 'aaaaaaa', drainStatus: 404 },
          }).client,
          pollMs: 2,
        },
      },
    )
    expect((await r.post('/api/fleet/update', { confirm: 'update-all' })).status).toBe(202)
    const job = await settle(r)
    expect(job.wald.start?.logged).toBe(true)
    expect(job.wald.end?.logged).toBe(true)
    const logged = w.logged as Array<{
      title: string
      decision: string
      tags: string[]
      decided_by: string
    }>
    expect(logged.map((d) => d.title)).toEqual([
      'Fleet update started by Nina',
      'Fleet updated to bbbbbbb by Nina, with problems',
    ])
    expect(logged[0]?.decision).toContain('pull origin/main')
    expect(logged[1]?.decision).toContain('emma (emma): updated')
    expect(logged[1]?.decision).toContain('luna (luna): needs a manual restart')
    expect(logged[1]?.tags).toEqual(['rudel', 'update', 'fleet', 'partial'])
    expect(logged[1]?.decided_by).toBe('nina')
  })

  test('a clean run is titled "Fleet updated to <commit> by <lead>"', async () => {
    const w = fakeWald([])
    running.push(w)
    const r = await rudel(
      {
        wald: { url: w.url },
        lead: { name: 'Nina' },
        agents,
        installs: [install({ agents: ['emma'] })],
      },
      {
        update: {
          run: fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } }).run,
          client: fakePack({ emma: { commit: 'aaaaaaa' } }).client,
          pollMs: 2,
        },
      },
    )
    await r.post('/api/fleet/update', { confirm: 'update-all' })
    expect((await settle(r)).status).toBe('succeeded')
    expect((w.logged.at(-1) as { title: string }).title).toBe('Fleet updated to bbbbbbb by Nina')
  })

  test('Wald failing does not block the update', async () => {
    const w = fakeWald([], { fail: { 'POST /decisions': 500 } })
    running.push(w)
    const pack = fakePack({ emma: { commit: 'aaaaaaa' } })
    const r = await rudel(
      { wald: { url: w.url }, agents, installs: [install({ agents: ['emma'] })] },
      {
        update: {
          run: fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } }).run,
          client: pack.client,
          pollMs: 2,
        },
      },
    )
    await r.post('/api/fleet/update', { confirm: 'update-all' })
    const job = await settle(r)
    expect(job.status).toBe('succeeded')
    expect(pack.events).toEqual(['drain:emma', 'back:emma'])
    expect(job.wald.start).toMatchObject({ logged: false })
    expect(job.wald.end?.log_error).toContain('500')
  })

  test('no token reaches the job output, even when a command prints one', async () => {
    const noise =
      'remote: https://nina:ghp_abcdefghijklmnop1234@github.com/x.git\n' +
      'authorization: Bearer tok-emma-secret\nwald-secret-token tok-luna-secret'
    const w = fakeWald([])
    running.push(w)
    const r = await rudel(
      {
        wald: { url: w.url, token: 'wald-secret-token' },
        agents,
        installs: [install({ agents: ['emma', 'luna'] })],
      },
      {
        update: {
          run: fakeRunner({
            '/srv/egirl': { head: OLD, remote: NEW, typecheckFails: true, noise },
          }).run,
          client: fakePack({}).client,
          pollMs: 2,
        },
      },
    )
    await r.post('/api/fleet/update', { confirm: 'update-all' })
    await settle(r)
    const text = await (await r.get('/api/fleet/update')).text()
    expect(text).toContain('error TS2322') // the output is there...
    for (const secret of [
      'tok-emma-secret',
      'tok-luna-secret',
      'wald-secret-token',
      'ghp_abcdef',
    ]) {
      expect(text).not.toContain(secret) // ...without the secrets
    }
    expect(JSON.stringify(w.logged)).not.toContain('tok-emma-secret')
  })

  test('drains through the HTTP client against fake egirls (POST /drain, /info version)', async () => {
    const e = fakeEgirl({
      name: 'emma',
      token: 'tok-emma-secret',
      version: { commit: 'aaaaaaa' },
      drain: { restartTo: 'bbbbbbb', restartMs: 40 },
    })
    const old = fakeEgirl({
      name: 'luna',
      token: 'tok-luna-secret',
      version: { commit: 'aaaaaaa' },
    })
    running.push(e, old)
    const r = await rudel(
      {
        agents: {
          emma: { endpoint: e.url, token: 'tok-emma-secret' },
          luna: { endpoint: old.url, token: 'tok-luna-secret' },
        },
        installs: [install({ agents: ['emma', 'luna'], drain_timeout_s: 30 })],
      },
      { update: { run: fakeRunner({ '/srv/egirl': { head: OLD, remote: NEW } }).run, pollMs: 10 } },
    )
    await r.post('/api/fleet/update', { confirm: 'update-all' })
    const job = await settle(r)
    expect(states(job)).toEqual({ emma: 'updated', luna: 'needs_manual_restart' })
    const post = e.requests.find((q) => q.method === 'POST' && q.path === '/drain')
    expect(JSON.parse(post?.body ?? '')).toEqual({
      reason: 'Rudel update to bbbbbbb',
      timeout_s: 30,
    })
    expect(post?.auth).toBe('Bearer tok-emma-secret')
  })
})

// --- Pack: running commit and the stale badge ------------------------------------------------

describe('stale badge', () => {
  test('sameCommit / isStale', () => {
    expect(sameCommit('abc1234', 'abc1234')).toBe(true)
    expect(sameCommit('abc1234', 'abc1234def')).toBe(true)
    expect(sameCommit('ABC1234', `abc1234${'0'.repeat(33)}`)).toBe(true)
    expect(sameCommit('abc1234', 'abc1235')).toBe(false)
    expect(sameCommit('abc', 'abcdef0')).toBe(false) // too short to trust
    expect(sameCommit(null, 'abc1234')).toBe(false)
    expect(isStale('abc1234', 'abc1234')).toBe(false)
    expect(isStale('abc1234', 'def5678')).toBe(true)
    expect(isStale(null, 'def5678')).toBeNull()
    expect(isStale('abc1234', null)).toBeNull()
  })

  test('attachInstalls: stale, current, unknown head, and agents on no install', () => {
    const installs = configWith({
      installs: [
        install({ agents: ['emma', 'luna', 'nova'] }),
        { name: 'far', path: '/x', host: 'far', agents: ['kai'] },
      ],
    }).installs
    const heads = new Map([
      ['sabre', { head: 'bbbbbbb', error: null, checked_at: 0 }],
      ['far', { head: null, error: "couldn't read HEAD on far", checked_at: 0 }],
    ])
    const v = (commit: string | null) => ({ commit })
    const out = attachInstalls(
      [
        { slug: 'emma', version: v('aaaaaaa') },
        { slug: 'luna', version: v('bbbbbbbbb') },
        { slug: 'nova', version: null },
        { slug: 'kai', version: v('aaaaaaa') },
        { slug: 'solo', version: v('aaaaaaa') },
      ],
      installs,
      heads,
    )
    const by = Object.fromEntries(out.map((a) => [a.slug, a]))
    expect(by.emma).toMatchObject({ stale: true, install: { name: 'sabre', head: 'bbbbbbb' } })
    expect(by.luna?.stale).toBe(false)
    expect(by.nova?.stale).toBeNull()
    expect(by.kai).toMatchObject({
      stale: null,
      install: { head: null, head_error: expect.stringContaining('far') },
    })
    expect(by.solo).toMatchObject({ stale: null, install: null })
  })

  test("/api/pack carries each agent's running commit and the stale badge", async () => {
    const a = fakeEgirl({ name: 'emma', version: { commit: 'aaaaaaa' } })
    const b = fakeEgirl({ name: 'luna', version: { commit: 'bbbbbbb' } })
    const c = fakeEgirl({ name: 'old' })
    running.push(a, b, c)
    const runner = fakeRunner({ '/srv/egirl': { head: NEW, remote: NEW } })
    const r = await rudelWithLogin(
      {
        agents: { emma: { endpoint: a.url }, luna: { endpoint: b.url }, old: { endpoint: c.url } },
        installs: [install({ agents: ['emma', 'luna'] })],
      },
      { update: { run: runner.run } },
    )
    running.push(r)
    const body = (await (await r.get('/api/pack')).json()) as {
      agents: Array<{ slug: string; version: { commit: string } | null; stale: boolean | null }>
    }
    const by = Object.fromEntries(body.agents.map((x) => [x.slug, x]))
    expect(by.emma?.version?.commit).toBe('aaaaaaa')
    expect(by.emma?.stale).toBe(true)
    expect(by.luna?.stale).toBe(false)
    expect(by.old).toMatchObject({ version: null, stale: null })
    // HEAD is cached: a second pack request doesn't run git again.
    await r.get('/api/pack')
    expect(runner.calls.filter((x) => x.argv.includes('--short'))).toHaveLength(1)
  })
})

describe('redactor', () => {
  test('scrubs configured secrets, URL credentials and bearer tokens', () => {
    const red = redactor(['s3cret-token'])
    expect(red('x s3cret-token y')).toBe('x *** y')
    expect(red('https://u:p@host/x')).toBe('https://***@host/x')
    expect(red('Authorization: Bearer abcdefghijkl')).toBe('Authorization: Bearer ***')
  })
})

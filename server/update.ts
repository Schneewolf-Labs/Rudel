/**
 * Update all: pull each `[[installs]]` checkout to its ref (installs.ts), then restart its
 * agents onto the new code one at a time with egirl's drain (egirl #358):
 *
 *   POST /drain {reason: "Rudel update to <commit>", timeout_s}
 *   poll GET /info until version.commit is the new commit          → updated
 *     GET /drain outcome "timed_out" (never went idle)              → skipped
 *     no new commit by timeout_s + grace (default 300 s)            → failed, and the run stops
 *   404 on POST /drain (egirl from before drain)                    → needs manual restart
 *
 * An agent that doesn't answer while it drains is expected (it is restarting); only the
 * deadline makes it a failure. The first agent that never comes back stops the whole run, so a
 * bad build can't take down the pack: agents not reached yet stay untouched.
 *
 * The job lives in memory. Restarting Rudel loses it (the agents and checkouts are unaffected;
 * an agent mid-drain finishes its restart on its own). One job at a time.
 */
import type { InstallConfig, RudelConfig } from './config'
import type { AgentTarget, DirectoryService } from './directory'
import { errorText, parseVersion } from './fanout'
import { type CodeOutcome, InstallHeads, sameCommit, short, updateCode } from './installs'
import { type CommandRunner, spawnRunner } from './shell'
import { deleteJson, getJson, postJson, UpstreamError } from './upstream'
import { type LogResult, logDecision } from './wald'

export const UPDATE_CONFIRM = 'update-all'
/** How long past `timeout_s` an agent may take to come back before the run stops. */
export const DEFAULT_GRACE_MS = 300_000
export const DEFAULT_POLL_MS = 5_000
/** Lines kept per install log, so a chatty failure can't grow the job without bound. */
const MAX_LOG_LINES = 400

export const NEVER_CAME_BACK =
  "didn't come back: check the service restarts on a clean exit " +
  '(systemd Restart=always / launchd KeepAlive)'

// --- Agent calls (injectable) ----------------------------------------------------------------

/** egirl's drain state (`GET|POST|DELETE /drain`). */
export interface DrainState {
  active: boolean
  generation: number | null
  /** `restarted`, `cancelled`, `timed_out`, or null while open. */
  outcome: string | null
}

export function parseDrainState(v: unknown): DrainState {
  if (typeof v !== 'object' || v === null || typeof (v as DrainState).active !== 'boolean') {
    throw new UpstreamError('/drain returned no drain state', 502)
  }
  const o = v as Record<string, unknown>
  return {
    active: o.active as boolean,
    generation: typeof o.generation === 'number' ? o.generation : null,
    outcome: typeof o.outcome === 'string' && o.outcome ? o.outcome : null,
  }
}

/** The four agent calls a rolling drain makes. Tests pass a fake. */
export interface AgentClient {
  /** The commit the agent's process runs (`/info` version.commit); null when it doesn't say. */
  commit(t: AgentTarget): Promise<string | null>
  drain(t: AgentTarget, body: { reason: string; timeout_s: number }): Promise<DrainState>
  drainState(t: AgentTarget): Promise<DrainState>
  cancelDrain(t: AgentTarget): Promise<DrainState>
}

export const httpAgentClient: AgentClient = {
  async commit(t) {
    return parseVersion(await getJson<unknown>(t, '/info'))?.commit ?? null
  },
  async drain(t, body) {
    return parseDrainState(await postJson<unknown>(t, '/drain', body))
  },
  async drainState(t) {
    return parseDrainState(await getJson<unknown>(t, '/drain'))
  },
  async cancelDrain(t) {
    return parseDrainState(await deleteJson<unknown>(t, '/drain'))
  },
}

// --- The job ---------------------------------------------------------------------------------

export type AgentState =
  | 'waiting'
  | 'draining'
  | 'restarting'
  | 'updated'
  | 'skipped'
  | 'needs_manual_restart'
  | 'failed'

export interface AgentRun {
  agent: string
  agent_name: string
  state: AgentState
  /** Why it ended where it did (skipped, failed, manual restart), or a note. */
  detail: string | null
  /** The commit it ran when Rudel reached it, and the one it runs now (when known). */
  from_commit: string | null
  to_commit: string | null
  started_at: number | null
  ended_at: number | null
}

export type InstallStatus =
  | 'waiting'
  | 'updating'
  | 'refused'
  | 'rolled_back'
  | 'failed'
  | 'draining'
  | 'done'
  | 'stopped'
  | 'cancelled'

export interface LogLine {
  at: number
  text: string
}

export interface InstallRun {
  name: string
  /** ssh destination, or "local". */
  host: string
  path: string
  ref: string
  status: InstallStatus
  detail: string | null
  old_commit: string | null
  new_commit: string | null
  log: LogLine[]
  agents: AgentRun[]
  started_at: number | null
  ended_at: number | null
}

/**
 * succeeded: every agent asked for runs the new code. partial: the run went through every
 * install but something didn't update (refused, rolled back, skipped, manual restart).
 * stopped: an agent never came back, and the run stopped there. cancelled: by the lead.
 */
export type JobStatus = 'running' | 'succeeded' | 'partial' | 'stopped' | 'cancelled'

export interface UpdateJob {
  id: string
  status: JobStatus
  by: string
  started_at: number
  ended_at: number | null
  /** Set when the run stopped early or was cancelled: what happened, in a sentence. */
  stopped_reason: string | null
  cancel_requested: boolean
  installs: InstallRun[]
  wald: { start: LogResult | null; end: LogResult | null }
}

export interface UpdateDeps {
  run?: CommandRunner
  client?: AgentClient
  heads?: InstallHeads
  pollMs?: number
  graceMs?: number
}

/** Every secret in the config, longest first, for scrubbing job output. */
function secretsOf(config: RudelConfig): string[] {
  const all = [
    config.auth.password,
    config.auth.sessionSecret,
    config.wald?.token ?? null,
    ...Object.values(config.agents).map((a) => a.token ?? null),
  ]
  return [...new Set(all.filter((s): s is string => !!s && s.length >= 4))].sort(
    (a, b) => b.length - a.length,
  )
}

/** Scrub job text: configured secrets, URL credentials, and bearer/basic headers. */
export function redactor(secrets: string[]): (s: string) => string {
  return (s) => {
    let out = s
    for (const x of secrets) out = out.split(x).join('***')
    return out
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
      .replace(/\b(bearer|basic|token)(\s+|=|:\s*)[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2***')
  }
}

export function parseUpdateBody(raw: unknown, config: RudelConfig): InstallConfig[] | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return `expected a JSON object with confirm: "${UPDATE_CONFIRM}"`
  }
  const o = raw as Record<string, unknown>
  if (o.confirm !== UPDATE_CONFIRM) return `confirm must be "${UPDATE_CONFIRM}"`
  if (config.installs.length === 0) return 'no [[installs]] are configured in rudel.toml'
  if (o.installs === undefined || o.installs === null) return config.installs
  if (!Array.isArray(o.installs) || o.installs.some((n) => typeof n !== 'string')) {
    return 'installs must be a list of install names'
  }
  if (o.installs.length === 0) return 'installs is empty; omit it to update every install'
  const wanted = new Set(o.installs as string[])
  const known = new Set(config.installs.map((i) => i.name))
  const unknown = [...wanted].filter((n) => !known.has(n))
  if (unknown.length) return `unknown install: ${unknown.slice(0, 5).join(', ')}`.slice(0, 300)
  // Config order, whatever order the request listed them in.
  return config.installs.filter((i) => wanted.has(i.name))
}

const AGENT_STATE_TEXT: Record<AgentState, string> = {
  waiting: 'not reached (untouched)',
  draining: 'draining',
  restarting: 'restarting',
  updated: 'updated',
  skipped: 'skipped',
  needs_manual_restart: 'needs a manual restart',
  failed: 'failed',
}

export function outcomeText(job: UpdateJob): string {
  const lines: string[] = []
  if (job.stopped_reason) lines.push(job.stopped_reason, '')
  for (const i of job.installs) {
    const move =
      i.old_commit && i.new_commit
        ? i.old_commit === i.new_commit
          ? ` at ${short(i.new_commit)}`
          : ` ${short(i.old_commit)} → ${short(i.new_commit)}`
        : ''
    lines.push(
      `Install ${i.name} (${i.host}:${i.path}, ${i.ref})${move}: ${i.status}${i.detail ? ` — ${i.detail}` : ''}`,
    )
    for (const a of i.agents) {
      lines.push(
        `- ${a.agent_name} (${a.agent}): ${AGENT_STATE_TEXT[a.state]}${a.detail ? ` — ${a.detail}` : ''}`,
      )
    }
  }
  return lines.join('\n')
}

function endTitle(job: UpdateJob, lead: string): string {
  const commits = [
    ...new Set(job.installs.map((i) => i.new_commit).filter((c): c is string => !!c)),
  ]
  const to = commits.length === 1 ? ` to ${short(commits[0] as string)}` : ''
  switch (job.status) {
    case 'succeeded':
      return `Fleet updated${to} by ${lead}`
    case 'partial':
      return `Fleet updated${to} by ${lead}, with problems`
    case 'stopped':
      return `Fleet update${to} stopped: an agent didn't come back (by ${lead})`
    case 'cancelled':
      return `Fleet update${to} cancelled by ${lead}`
    default:
      return `Fleet update${to} by ${lead}`
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
}

type AgentResult = 'continue' | 'stop' | 'cancelled'

export class UpdateService {
  private job: UpdateJob | null = null
  private abort: AbortController | null = null
  /** The current run's promise, for tests and shutdown. */
  done: Promise<void> | null = null
  readonly heads: InstallHeads
  private run: CommandRunner
  private client: AgentClient
  private pollMs: number
  private graceMs: number
  private redact: (s: string) => string

  constructor(
    private config: RudelConfig,
    private directory: DirectoryService,
    deps: UpdateDeps = {},
  ) {
    this.run = deps.run ?? spawnRunner
    this.client = deps.client ?? httpAgentClient
    this.heads = deps.heads ?? new InstallHeads(config.installs, this.run)
    this.pollMs = deps.pollMs ?? DEFAULT_POLL_MS
    this.graceMs = deps.graceMs ?? DEFAULT_GRACE_MS
    this.redact = redactor(secretsOf(config))
  }

  /** The current or last job, as JSON-safe data (a copy). */
  current(): UpdateJob | null {
    return this.job ? (structuredClone(this.job) as UpdateJob) : null
  }

  running(): boolean {
    return this.job?.status === 'running'
  }

  /** Start a run over `installs` (already validated). Returns null if one is running. */
  start(installs: InstallConfig[]): UpdateJob | null {
    if (this.running()) return null
    const now = Date.now()
    const job: UpdateJob = {
      id: crypto.randomUUID(),
      status: 'running',
      by: this.config.lead.name,
      started_at: now,
      ended_at: null,
      stopped_reason: null,
      cancel_requested: false,
      installs: installs.map((i) => ({
        name: i.name,
        host: i.host ?? 'local',
        path: i.path,
        ref: i.ref,
        status: 'waiting',
        detail: null,
        old_commit: null,
        new_commit: null,
        log: [],
        agents: i.agents.map((slug) => ({
          agent: slug,
          agent_name: slug,
          state: 'waiting',
          detail: null,
          from_commit: null,
          to_commit: null,
          started_at: null,
          ended_at: null,
        })),
        started_at: null,
        ended_at: null,
      })),
      wald: { start: null, end: null },
    }
    this.job = job
    this.abort = new AbortController()
    this.done = this.execute(job, installs, this.abort.signal).catch((err) => {
      console.error('[rudel] update run crashed', err)
      job.status = 'stopped'
      job.stopped_reason = this.redact(`Rudel hit an internal error: ${errorText(err)}`)
      job.ended_at = Date.now()
    })
    return this.current()
  }

  /** Stop starting drains and withdraw the one in progress. False when nothing is running. */
  cancel(): boolean {
    if (!this.running() || !this.job || !this.abort) return false
    this.job.cancel_requested = true
    this.abort.abort()
    return true
  }

  private log(run: InstallRun, text: string): void {
    for (const line of this.redact(text).split('\n')) {
      run.log.push({ at: Date.now(), text: line })
    }
    if (run.log.length > MAX_LOG_LINES) {
      run.log.splice(0, run.log.length - MAX_LOG_LINES, {
        at: Date.now(),
        text: '… (earlier lines dropped)',
      })
    }
  }

  private async execute(job: UpdateJob, installs: InstallConfig[], signal: AbortSignal) {
    const lead = this.config.lead.name
    const decidedBy = this.config.lead.waldSlug ? { decided_by: this.config.lead.waldSlug } : {}
    job.wald.start = await logDecision(this.config, {
      title: `Fleet update started by ${lead}`,
      decision: installs
        .map(
          (i) =>
            `- ${i.name} (${i.host ?? 'local'}:${i.path}): pull ${i.ref}, typecheck, then drain ${i.agents.join(', ')} one at a time`,
        )
        .join('\n'),
      tags: ['rudel', 'update', 'fleet'],
      ...decidedBy,
    })

    let stoppedBy: string | null = null
    for (const [n, install] of installs.entries()) {
      const run = job.installs[n] as InstallRun
      if (signal.aborted) {
        run.status = 'cancelled'
        continue
      }
      if (stoppedBy) {
        run.status = 'stopped'
        run.detail = 'not started: the run stopped earlier'
        continue
      }
      const r = await this.updateOne(install, run, signal)
      if (r === 'stop') {
        const failed = run.agents.find((a) => a.state === 'failed' && a.ended_at)
        stoppedBy = `Stopped: ${failed?.agent_name ?? 'an agent'} ${failed?.detail ?? NEVER_CAME_BACK}. Agents after it were not touched.`
      }
    }

    if (signal.aborted) {
      job.status = 'cancelled'
      job.stopped_reason ??= `Cancelled by ${lead}. Agents not yet reached were not touched.`
    } else if (stoppedBy) {
      job.status = 'stopped'
      job.stopped_reason = this.redact(stoppedBy)
    } else {
      const clean = job.installs.every(
        (i) => i.status === 'done' && i.agents.every((a) => a.state === 'updated'),
      )
      job.status = clean ? 'succeeded' : 'partial'
    }
    job.ended_at = Date.now()
    this.heads.invalidate()

    job.wald.end = await logDecision(this.config, {
      title: endTitle(job, lead),
      decision: outcomeText(job),
      tags: ['rudel', 'update', 'fleet', job.status],
      ...decidedBy,
    })
  }

  private async updateOne(
    install: InstallConfig,
    run: InstallRun,
    signal: AbortSignal,
  ): Promise<AgentResult> {
    run.status = 'updating'
    run.started_at = Date.now()
    let code: CodeOutcome
    try {
      code = await updateCode(install, {
        run: this.run,
        log: (line) => this.log(run, line),
        cancelled: () => signal.aborted,
      })
    } catch (err) {
      code = {
        ok: false,
        status: 'failed',
        reason: errorText(err),
        oldHead: null,
        newHead: null,
      }
    } finally {
      this.heads.invalidate(install.name)
    }
    run.old_commit = code.oldHead
    run.new_commit = code.ok ? code.newHead : (code.oldHead ?? null)
    if (!code.ok) {
      run.status = code.status
      run.detail = this.redact(
        code.status === 'cancelled' ? 'cancelled' : `${code.reason}. Its agents were not drained.`,
      )
      if (code.status !== 'cancelled') {
        for (const a of run.agents) a.detail = 'not drained: the code step failed'
      }
      run.ended_at = Date.now()
      return 'continue'
    }

    run.status = 'draining'
    const newHead = code.newHead
    for (const a of run.agents) {
      if (signal.aborted) break
      const r = await this.drainAgent(install, a, newHead, signal)
      if (r === 'stop') {
        run.status = 'stopped'
        run.detail = `${a.agent_name} didn't come back; the run stopped`
        run.ended_at = Date.now()
        return 'stop'
      }
      if (r === 'cancelled') break
    }
    if (signal.aborted) {
      run.status = 'cancelled'
      run.detail = 'code updated; cancelled during the restarts'
    } else {
      run.status = 'done'
    }
    run.ended_at = Date.now()
    return 'continue'
  }

  /** Restart one agent onto `newHead`. Never throws. */
  private async drainAgent(
    install: InstallConfig,
    a: AgentRun,
    newHead: string,
    signal: AbortSignal,
  ): Promise<AgentResult> {
    a.started_at = Date.now()
    const end = (state: AgentState, detail: string | null): void => {
      a.state = state
      a.detail = detail === null ? null : this.redact(detail)
      a.ended_at = Date.now()
    }

    const target = await this.directory.find(a.agent).catch(() => null)
    if (!target) {
      end('failed', 'not in the agent directory (Wald or [agents.<slug>])')
      return 'continue'
    }
    a.agent_name = target.agent.name
    if (!target.agent.reachable) {
      end('failed', `not reachable: ${target.agent.unreachable_reason ?? 'no endpoint'}`)
      return 'continue'
    }

    try {
      a.from_commit = await this.client.commit(target)
    } catch (err) {
      end('failed', `unreachable before the drain, so it was left alone: ${errorText(err)}`)
      return 'continue'
    }
    if (sameCommit(a.from_commit, newHead)) {
      a.to_commit = a.from_commit
      end('updated', `already running ${short(newHead)}; no restart needed`)
      return 'continue'
    }

    let drain: DrainState
    try {
      drain = await this.client.drain(target, {
        reason: `Rudel update to ${short(newHead)}`,
        timeout_s: install.drainTimeoutS,
      })
    } catch (err) {
      if (err instanceof UpstreamError && err.status === 404) {
        end('needs_manual_restart', 'its egirl predates drain (404): restart it by hand')
        return 'continue'
      }
      if (err instanceof UpstreamError && err.status === 403) {
        end('failed', "rudel's token for this agent lacks admin scope (403): not drained")
        return 'continue'
      }
      end('failed', `the drain request failed, so it was left alone: ${errorText(err)}`)
      return 'continue'
    }
    a.state = 'draining'
    const generation = drain.generation
    const deadline = Date.now() + install.drainTimeoutS * 1000 + this.graceMs
    let lastSeen: string | null = a.from_commit
    let restartedOnce = false

    for (;;) {
      if (signal.aborted) return this.withdraw(target, end)
      await pause(this.pollMs, signal)
      if (signal.aborted) return this.withdraw(target, end)

      let commit: string | null | undefined
      try {
        commit = await this.client.commit(target)
      } catch {
        commit = undefined // down: it is restarting, which is the point
      }
      if (commit !== undefined) {
        lastSeen = commit
        if (sameCommit(commit, newHead)) {
          a.to_commit = commit
          end('updated', null)
          return 'continue'
        }
        // Up, still on the old commit: either not idle yet, or the drain ended without it.
        let st: DrainState | null = null
        try {
          st = await this.client.drainState(target)
        } catch {
          st = null
        }
        const ours = st && (generation === null || st.generation === generation)
        if (st && ours && st.outcome === 'timed_out') {
          a.to_commit = commit
          end(
            'skipped',
            `the drain gave up after ${install.drainTimeoutS} s without the agent going idle; still on ${short(commit)}`,
          )
          return 'continue'
        }
        if (st && ours && st.outcome === 'cancelled') {
          a.to_commit = commit
          end('skipped', `the drain was cancelled on the agent; still on ${short(commit)}`)
          return 'continue'
        }
        if (st && ours && st.outcome === 'restarted') {
          // Restarted, but not onto the new code. Look once more in case /info answered from
          // the old process just before it exited.
          if (restartedOnce) {
            a.to_commit = commit
            end(
              'failed',
              `restarted but runs ${short(commit)}, not ${short(newHead)}: does it really run from ${install.path}?`,
            )
            return 'stop'
          }
          restartedOnce = true
        }
        a.state = 'draining'
      } else {
        a.state = 'restarting'
      }

      if (Date.now() > deadline) {
        a.to_commit = lastSeen
        end('failed', `${NEVER_CAME_BACK}${commit ? ` (still answering on ${short(commit)})` : ''}`)
        return 'stop'
      }
    }
  }

  /** Cancel: withdraw the drain in progress on this agent. */
  private async withdraw(
    target: AgentTarget,
    end: (state: AgentState, detail: string | null) => void,
  ): Promise<AgentResult> {
    try {
      await this.client.cancelDrain(target)
      end('skipped', 'update cancelled; the drain was withdrawn')
    } catch (err) {
      end(
        'skipped',
        `update cancelled, but withdrawing the drain failed (${errorText(err)}); it may still restart`,
      )
    }
    return 'cancelled'
  }
}

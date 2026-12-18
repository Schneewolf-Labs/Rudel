/**
 * Update all, step one: put the new code on disk for one `[[installs]]` checkout.
 *
 *   git -C <path> fetch origin
 *   git -C <path> status --porcelain --untracked-files=no      refuse if anything is listed
 *   git -C <path> symbolic-ref -q --short HEAD                  refuse a detached HEAD
 *   git -C <path> rev-parse HEAD                                the old commit (rollback point)
 *   git -C <path> rev-parse --verify --quiet <ref>^{commit}     the commit to move to
 *   git -C <path> merge-base --is-ancestor HEAD <ref>           refuse if it can't fast-forward
 *   git -C <path> merge --ff-only <ref>                         (skipped when already there)
 *   git -C <path> rev-parse HEAD                                the new commit
 *   git -C <path> diff --name-only <old> <new> -- bun.lock package.json
 *   <bun> install --cwd <path> --frozen-lockfile                only if that diff lists a file
 *   <bun> run --cwd <path> typecheck
 *
 * If install or typecheck fails after the merge: `git -C <path> reset --hard <old>` (and
 * `bun install` again if the lockfile had changed, so node_modules matches the old tree). The
 * install then stops and its agents are never drained.
 *
 * Remote installs run each argv through ssh (shell.ts). Also here: reading each checkout's
 * HEAD for the Pack screen's stale badge, cached for a minute.
 */
import type { InstallConfig } from './config'
import { type CommandResult, type CommandRunner, displayCommand, hostArgv } from './shell'

export const STEP_TIMEOUT_MS = {
  git: 60_000,
  fetch: 180_000,
  install: 600_000,
  typecheck: 900_000,
  head: 15_000,
} as const

/** Files whose change between old and new HEAD means `bun install` must run. */
export const DEPENDENCY_FILES = ['bun.lock', 'package.json'] as const

/** How many lines of a failing command's output go into the job log. */
const TAIL_LINES = 15

export type CodeOutcome =
  /** The checkout is at `newHead` and typechecks; its agents can be drained. */
  | { ok: true; oldHead: string; newHead: string; changed: boolean }
  | {
      ok: false
      /** refused: nothing was changed. rolled_back: merged, failed, reset to oldHead.
       *  failed: a step failed outside that (fetch, or the rollback itself). cancelled. */
      status: 'refused' | 'rolled_back' | 'failed' | 'cancelled'
      reason: string
      oldHead: string | null
      newHead: string | null
    }

export interface CodeStepDeps {
  run: CommandRunner
  /** Appends a line to the install's job log (already redacted by the caller). */
  log: (line: string) => void
  /** True once the run was cancelled. Checked before the merge, never after it. */
  cancelled?: () => boolean
}

/** The argv of every step, for one install. Exposed so tests can pin it exactly. */
export function steps(i: InstallConfig) {
  const git = (...args: string[]) => ['git', '-C', i.path, ...args]
  return {
    fetch: git('fetch', 'origin'),
    status: git('status', '--porcelain', '--untracked-files=no'),
    branch: git('symbolic-ref', '-q', '--short', 'HEAD'),
    head: git('rev-parse', 'HEAD'),
    target: git('rev-parse', '--verify', '--quiet', `${i.ref}^{commit}`),
    canFastForward: git('merge-base', '--is-ancestor', 'HEAD', i.ref),
    merge: git('merge', '--ff-only', i.ref),
    depsChanged: (oldHead: string, newHead: string) =>
      git('diff', '--name-only', oldHead, newHead, '--', ...DEPENDENCY_FILES),
    install: [i.bun, 'install', '--cwd', i.path, '--frozen-lockfile'],
    typecheck: [i.bun, 'run', '--cwd', i.path, 'typecheck'],
    rollback: (oldHead: string) => git('reset', '--hard', oldHead),
    shortHead: git('rev-parse', '--short', 'HEAD'),
  }
}

function tail(r: CommandResult): string {
  const text = `${r.stderr}\n${r.stdout}`.trim()
  if (!text) return ''
  return text.split('\n').slice(-TAIL_LINES).join('\n')
}

function failure(r: CommandResult): string {
  if (r.timedOut) return 'timed out'
  if (r.code === null) return `could not run${r.stderr ? `: ${r.stderr.trim()}` : ''}`
  return `exit ${r.code}`
}

/** A 40-hex commit id, as `git rev-parse` prints it. */
const SHA_RE = /^[0-9a-f]{40}$/

/** Run step one for an install. Never throws for a failing command; returns the outcome. */
export async function updateCode(i: InstallConfig, deps: CodeStepDeps): Promise<CodeOutcome> {
  const s = steps(i)
  const { log } = deps

  async function exec(argv: string[], timeoutMs: number): Promise<CommandResult> {
    log(displayCommand(i.host, argv))
    const r = await deps.run(hostArgv(i.host, argv), { timeoutMs })
    if (r.code !== 0) {
      const t = tail(r)
      log(`  → ${failure(r)}${t ? `\n${indent(t)}` : ''}`)
    }
    return r
  }

  const refuse = (reason: string, oldHead: string | null = null): CodeOutcome => {
    log(`Refused: ${reason}`)
    return { ok: false, status: 'refused', reason, oldHead, newHead: null }
  }
  const cancelled = (oldHead: string | null): CodeOutcome => {
    log('Cancelled before anything changed.')
    return { ok: false, status: 'cancelled', reason: 'cancelled', oldHead, newHead: null }
  }

  const fetched = await exec(s.fetch, STEP_TIMEOUT_MS.fetch)
  if (fetched.code !== 0) {
    const reason = `git fetch failed (${failure(fetched)})`
    return { ok: false, status: 'failed', reason, oldHead: null, newHead: null }
  }
  if (deps.cancelled?.()) return cancelled(null)

  const status = await exec(s.status, STEP_TIMEOUT_MS.git)
  if (status.code !== 0) return refuse(`git status failed (${failure(status)})`)
  const dirty = status.stdout.split('\n').filter((l) => l.trim())
  if (dirty.length) {
    log(indent(dirty.slice(0, TAIL_LINES).join('\n')))
    return refuse(
      `the checkout has uncommitted changes (${dirty.length} file${dirty.length === 1 ? '' : 's'}); commit or discard them first`,
    )
  }

  const branch = await exec(s.branch, STEP_TIMEOUT_MS.git)
  if (branch.code !== 0) return refuse('the checkout is not on a branch (detached HEAD)')
  const branchName = branch.stdout.trim()

  const head = await exec(s.head, STEP_TIMEOUT_MS.git)
  const oldHead = head.stdout.trim()
  if (head.code !== 0 || !SHA_RE.test(oldHead)) return refuse("couldn't read HEAD")

  const target = await exec(s.target, STEP_TIMEOUT_MS.git)
  const targetHead = target.stdout.trim()
  if (target.code !== 0 || !SHA_RE.test(targetHead)) {
    return refuse(`${i.ref} doesn't name a commit in this checkout`, oldHead)
  }

  const ff = await exec(s.canFastForward, STEP_TIMEOUT_MS.git)
  if (ff.code !== 0) {
    return refuse(
      ff.code === 1
        ? `branch ${branchName} can't fast-forward to ${i.ref} (it has commits ${i.ref} doesn't)`
        : `couldn't compare ${branchName} with ${i.ref} (${failure(ff)})`,
      oldHead,
    )
  }
  if (deps.cancelled?.()) return cancelled(oldHead)

  let newHead = oldHead
  if (targetHead === oldHead) {
    log(`Already at ${i.ref} (${short(oldHead)}).`)
  } else {
    const merged = await exec(s.merge, STEP_TIMEOUT_MS.git)
    if (merged.code !== 0) {
      // --ff-only either moves HEAD or changes nothing; check which before touching anything.
      const now = await exec(s.head, STEP_TIMEOUT_MS.git)
      if (now.stdout.trim() === oldHead) {
        return refuse(`git merge --ff-only failed (${failure(merged)})`, oldHead)
      }
      return rollback(`git merge --ff-only failed (${failure(merged)})`, false)
    }
    const after = await exec(s.head, STEP_TIMEOUT_MS.git)
    newHead = after.stdout.trim()
    if (after.code !== 0 || !SHA_RE.test(newHead)) {
      return rollback("couldn't read HEAD after the merge", false)
    }
    log(`Moved ${branchName} ${short(oldHead)} → ${short(newHead)}.`)
  }

  let installed = false
  if (newHead !== oldHead) {
    const diff = await exec(s.depsChanged(oldHead, newHead), STEP_TIMEOUT_MS.git)
    if (diff.code !== 0) return rollback(`git diff failed (${failure(diff)})`, false)
    const changed = diff.stdout.split('\n').filter((l) => l.trim())
    if (changed.length) {
      log(`Dependencies changed (${changed.join(', ')}).`)
      installed = true
      const inst = await exec(s.install, STEP_TIMEOUT_MS.install)
      if (inst.code !== 0) return rollback(`bun install failed (${failure(inst)})`, true)
    } else {
      log('bun.lock and package.json unchanged; skipping bun install.')
    }
  }

  const tc = await exec(s.typecheck, STEP_TIMEOUT_MS.typecheck)
  if (tc.code !== 0) {
    if (newHead === oldHead) {
      const reason = `typecheck failed (${failure(tc)}) on ${short(oldHead)}; nothing to roll back`
      log(reason)
      return { ok: false, status: 'failed', reason, oldHead, newHead }
    }
    return rollback(`typecheck failed (${failure(tc)})`, installed)
  }
  log(`Typecheck passed on ${short(newHead)}.`)
  return { ok: true, oldHead, newHead, changed: newHead !== oldHead }

  async function rollback(why: string, reinstall: boolean): Promise<CodeOutcome> {
    log(`${why}; rolling back to ${short(oldHead)}.`)
    const reset = await exec(s.rollback(oldHead), STEP_TIMEOUT_MS.git)
    if (reset.code !== 0) {
      const reason = `${why}, and the rollback failed (${failure(reset)}): the checkout needs fixing by hand`
      log(reason)
      return { ok: false, status: 'failed', reason, oldHead, newHead }
    }
    if (reinstall) {
      const back = await exec(s.install, STEP_TIMEOUT_MS.install)
      if (back.code !== 0) {
        const reason = `${why}; rolled back to ${short(oldHead)}, but bun install for it failed (${failure(back)}): run it by hand`
        log(reason)
        return { ok: false, status: 'failed', reason, oldHead, newHead }
      }
    }
    log(`Rolled back to ${short(oldHead)}.`)
    return { ok: false, status: 'rolled_back', reason: why, oldHead, newHead }
  }
}

function indent(s: string): string {
  return s
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n')
}

/** A commit as Rudel shows it: the first 7 hex digits. */
export function short(sha: string | null): string {
  return sha ? sha.slice(0, 7) : '?'
}

/**
 * Do two commit ids name the same commit? egirl reports `git rev-parse --short` (7+ digits,
 * longer in big repos); Rudel may hold the full id. Equal when the shorter is a prefix of the
 * longer and at least 7 digits long.
 */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  const x = a.trim().toLowerCase()
  const y = b.trim().toLowerCase()
  if (x.length < 7 || y.length < 7 || !/^[0-9a-f]+$/.test(x) || !/^[0-9a-f]+$/.test(y)) {
    return false
  }
  return x.length <= y.length ? y.startsWith(x) : x.startsWith(y)
}

/**
 * The stale badge: true when the agent runs a different commit than its checkout has on disk.
 * Null (no badge) when either side is unknown.
 */
export function isStale(running: string | null | undefined, head: string | null | undefined) {
  if (!running || !head) return null
  return !sameCommit(running, head)
}

// --- Checkout HEADs for the Pack screen ------------------------------------------------------

export interface HeadReading {
  head: string | null
  error: string | null
  checked_at: number
}

/**
 * Each install's `git rev-parse --short HEAD`, cached for `ttlMs`. A pack request waits at most
 * `waitMs` for a reading; a slow host shows as unknown and fills in on a later request.
 */
export class InstallHeads {
  private cache = new Map<string, HeadReading>()
  private inflight = new Map<string, Promise<HeadReading>>()

  constructor(
    private installs: InstallConfig[],
    private run: CommandRunner,
    private ttlMs = 60_000,
    private waitMs = 3_000,
  ) {}

  invalidate(name?: string): void {
    if (name === undefined) this.cache.clear()
    else this.cache.delete(name)
  }

  private read(i: InstallConfig): Promise<HeadReading> {
    let p = this.inflight.get(i.name)
    if (p) return p
    p = (async (): Promise<HeadReading> => {
      let reading: HeadReading
      try {
        const r = await this.run(hostArgv(i.host, steps(i).shortHead), {
          timeoutMs: STEP_TIMEOUT_MS.head,
        })
        const head = r.stdout.trim()
        reading =
          r.code === 0 && /^[0-9a-f]{4,40}$/.test(head)
            ? { head, error: null, checked_at: Date.now() }
            : {
                head: null,
                error: i.host ? `couldn't read HEAD on ${i.host}` : "couldn't read HEAD",
                checked_at: Date.now(),
              }
      } catch (err) {
        reading = { head: null, error: (err as Error).message, checked_at: Date.now() }
      }
      this.cache.set(i.name, reading)
      return reading
    })().finally(() => this.inflight.delete(i.name))
    this.inflight.set(i.name, p)
    return p
  }

  async get(): Promise<Map<string, HeadReading>> {
    const now = Date.now()
    const out = new Map<string, HeadReading>()
    await Promise.all(
      this.installs.map(async (i) => {
        const cached = this.cache.get(i.name)
        if (cached && now - cached.checked_at < this.ttlMs) {
          out.set(i.name, cached)
          return
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<null>((r) => {
          timer = setTimeout(() => r(null), this.waitMs)
        })
        const reading = await Promise.race([this.read(i), timeout]).finally(() =>
          clearTimeout(timer),
        )
        out.set(
          i.name,
          reading ?? cached ?? { head: null, error: 'still checking', checked_at: now },
        )
      }),
    )
    return out
  }
}

/** What a pack tile knows about the checkout its agent runs from. */
export interface TileInstall {
  name: string
  /** The checkout's HEAD (short), or null when unknown (host unreachable, still checking). */
  head: string | null
  head_error: string | null
}

/**
 * Add `install` and `stale` to each pack entry. Agents on no install get `install: null` and
 * `stale: null` (the tile shows the commit without a badge).
 */
export function attachInstalls<
  T extends { slug: string; version: { commit: string | null } | null },
>(
  agents: T[],
  installs: InstallConfig[],
  heads: Map<string, HeadReading>,
): Array<T & { install: TileInstall | null; stale: boolean | null }> {
  const byAgent = new Map<string, InstallConfig>()
  for (const i of installs) for (const a of i.agents) byAgent.set(a, i)
  return agents.map((a) => {
    const i = byAgent.get(a.slug)
    if (!i) return { ...a, install: null, stale: null }
    const h = heads.get(i.name)
    const head = h?.head ?? null
    return {
      ...a,
      install: { name: i.name, head, head_error: head ? null : (h?.error ?? 'unknown') },
      stale: isStale(a.version?.commit, head),
    }
  })
}

/**
 * The ripcord: egirl's per-agent halt switch (`GET /halt`, `POST /halt {reason?}`,
 * `POST /resume {reason?}`, admin scope; egirl #354), for one agent or the whole pack.
 *
 * A fleet action goes to every agent in the directory at once, each with its own deadline
 * (fanout.ts), and reports what happened per agent. Every action is then appended to Wald's
 * decision log; if Wald can't be reached the action still stands, and the response says it
 * wasn't logged.
 */
import type { RudelConfig } from './config'
import type { AgentTarget, Directory } from './directory'
import { errorText, fanOut, fetchHalt, type HaltState, parseHaltState } from './fanout'
import { postJson, UpstreamError } from './upstream'
import { type LogResult, logDecision } from './wald'

export type HaltAction = 'halt' | 'resume'

/**
 * Per-agent outcome. `not_supported` is a 404: the agent's egirl predates the ripcord and
 * needs an update. `unreachable` covers no endpoint, network errors and timeouts.
 */
export type HaltOutcome =
  | 'halted'
  | 'already_halted'
  | 'resumed'
  | 'not_halted'
  | 'not_supported'
  | 'unreachable'
  | 'error'

export interface HaltResult {
  agent: string
  agent_name: string
  outcome: HaltOutcome
  /** The switch as the agent reported it afterwards, when it answered. */
  state: HaltState | null
  error: string | null
}

export interface HaltResponse extends LogResult {
  action: HaltAction
  scope: 'fleet' | 'agent'
  reason: string | null
  results: HaltResult[]
  at: number
}

export const MAX_REASON_CHARS = 2000
/** What a fleet request's `confirm` must say, so a stray POST can't pull the ripcord. */
export const FLEET_CONFIRM: Record<HaltAction, string> = {
  halt: 'halt-all',
  resume: 'resume-all',
}

function classify(err: unknown): { outcome: HaltOutcome; error: string } {
  if (err instanceof UpstreamError) {
    if (err.kind === 'unreachable' || err.kind === 'timeout') {
      return { outcome: 'unreachable', error: err.message }
    }
    if (err.status === 404) {
      return { outcome: 'not_supported', error: 'no /halt here: this egirl needs an update' }
    }
    if (err.status === 401) {
      return { outcome: 'error', error: "the agent rejected rudel's token (401)" }
    }
    if (err.status === 403) {
      return {
        outcome: 'error',
        error: "rudel's token for this agent lacks admin scope (403): pair with --scope admin",
      }
    }
  }
  return { outcome: 'error', error: errorText(err) }
}

/** Read the switch, then flip it only if it needs flipping (both under one deadline). */
async function act(t: AgentTarget, action: HaltAction, reason: string | null, signal: AbortSignal) {
  const before = await fetchHalt(t, signal)
  if (action === 'halt' && before.halted) return { outcome: 'already_halted' as const, before }
  if (action === 'resume' && !before.halted) return { outcome: 'not_halted' as const, before }
  const body = reason ? { reason } : {}
  const after = parseHaltState(await postJson<unknown>(t, `/${action}`, body, signal))
  return { outcome: action === 'halt' ? ('halted' as const) : ('resumed' as const), before: after }
}

export async function applyHalt(
  targets: AgentTarget[],
  action: HaltAction,
  reason: string | null,
): Promise<HaltResult[]> {
  const settled = await fanOut(targets, (t, signal) => act(t, action, reason, signal))
  return settled.map((r) => {
    const base = { agent: r.target.agent.slug, agent_name: r.target.agent.name }
    if (r.ok) return { ...base, outcome: r.value.outcome, state: r.value.before, error: null }
    return { ...base, state: null, ...classify(r.error) }
  })
}

const OUTCOME_TEXT: Record<HaltOutcome, string> = {
  halted: 'halted',
  already_halted: 'already halted',
  resumed: 'resumed',
  not_halted: 'was not halted',
  not_supported: 'not supported (needs an egirl update)',
  unreachable: 'unreachable',
  error: 'error',
}

export function decisionText(reason: string | null, results: HaltResult[]): string {
  const lines = [`Reason: ${reason ?? '(none given)'}`, '', 'Per agent:']
  for (const r of results) {
    lines.push(
      `- ${r.agent_name} (${r.agent}): ${OUTCOME_TEXT[r.outcome]}${r.error ? ` — ${r.error}` : ''}`,
    )
  }
  return lines.join('\n')
}

/** Pull (or release) the ripcord on the whole pack, then log it to Wald. */
export async function fleetHalt(
  config: RudelConfig,
  dir: Directory,
  action: HaltAction,
  reason: string | null,
): Promise<HaltResponse> {
  const results = await applyHalt(dir.targets, action, reason)
  const title =
    action === 'halt'
      ? `Fleet halted by ${config.lead.name}`
      : `Fleet resumed by ${config.lead.name}`
  const log = await logDecision(config, {
    title,
    decision: decisionText(reason, results),
    tags: ['rudel', action, 'fleet'],
    ...(config.lead.waldSlug && { decided_by: config.lead.waldSlug }),
  })
  return { action, scope: 'fleet', reason, results, at: Date.now(), ...log }
}

/** One agent's switch, logged to Wald as "<agent> halted" / "<agent> resumed". */
export async function agentHalt(
  config: RudelConfig,
  target: AgentTarget,
  action: HaltAction,
  reason: string | null,
): Promise<HaltResponse> {
  const results = await applyHalt([target], action, reason)
  const verb = action === 'halt' ? 'halted' : 'resumed'
  const log = await logDecision(config, {
    title: `${target.agent.name} ${verb}`,
    decision: `${decisionText(reason, results)}\n\nBy ${config.lead.name}, from Rudel.`,
    tags: ['rudel', action, target.agent.slug],
    ...(config.lead.waldSlug && { decided_by: config.lead.waldSlug }),
  })
  return { action, scope: 'agent', reason, results, at: Date.now(), ...log }
}

export interface HaltBody {
  reason: string | null
  confirm: unknown
}

/** Validate a halt/resume request body. Returns an error message, or the parsed body. */
export function parseHaltBody(raw: unknown): HaltBody | string {
  if (raw === null || raw === undefined) return { reason: null, confirm: undefined }
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'expected a JSON object'
  const o = raw as Record<string, unknown>
  if (o.reason !== undefined && o.reason !== null && typeof o.reason !== 'string') {
    return 'reason must be a string'
  }
  const reason = typeof o.reason === 'string' ? o.reason.trim() : ''
  if (reason.length > MAX_REASON_CHARS)
    return `reason is longer than ${MAX_REASON_CHARS} characters`
  return { reason: reason || null, confirm: o.confirm }
}

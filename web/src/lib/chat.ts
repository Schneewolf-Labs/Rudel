/**
 * The chat transcript as data, and how egirl's stream frames change it. Pure functions so the
 * tests can drive them without a DOM.
 */
import type { Frame } from './sse'

export interface ToolCall {
  name: string
  args: string
  status: 'running' | 'ok' | 'failed'
  output: string | null
}

export interface UserItem {
  kind: 'user'
  text: string
}

export interface AssistantItem {
  kind: 'assistant'
  text: string
  reasoning: string
  tools: ToolCall[]
  /** A tool call the model is still writing (tool_input). */
  pending: { name: string; chars: number; path: string | null } | null
  queued: number | null
  live: boolean
  aborted: boolean
  awaiting: boolean
  turnLimitReached: boolean
  error: string | null
}

export interface NoteItem {
  kind: 'note'
  text: string
}

/** A history message whose content isn't plain text (tool calls, tool results, images). */
export interface RawItem {
  kind: 'raw'
  role: string
  text: string
}

export type ChatItem = UserItem | AssistantItem | NoteItem | RawItem

export function newAssistant(): AssistantItem {
  return {
    kind: 'assistant',
    text: '',
    reasoning: '',
    tools: [],
    pending: null,
    queued: null,
    live: true,
    aborted: false,
    awaiting: false,
    turnLimitReached: false,
    error: null,
  }
}

function openAssistant(items: ChatItem[]): AssistantItem {
  const last = items.at(-1)
  if (last?.kind === 'assistant' && last.live) return last
  const a = newAssistant()
  items.push(a)
  return a
}

function str(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === undefined || v === null) return ''
  return JSON.stringify(v)
}

export type FrameResult = 'continue' | 'end' | 'gap'

/** Apply one frame to the transcript in place. Unknown frame types are ignored. */
export function applyFrame(items: ChatItem[], f: Frame): FrameResult {
  switch (f.t) {
    case 'queued': {
      openAssistant(items).queued = typeof f.v === 'number' ? f.v : null
      return 'continue'
    }
    case 'run_start': {
      const a = openAssistant(items)
      a.queued = null
      return 'continue'
    }
    case 'reasoning':
      openAssistant(items).reasoning += str(f.v)
      return 'continue'
    case 'token':
      openAssistant(items).text += str(f.v)
      return 'continue'
    case 'tool_input': {
      const v = (f.v ?? {}) as { name?: unknown; chars?: unknown; path?: unknown }
      openAssistant(items).pending = {
        name: str(v.name),
        chars: typeof v.chars === 'number' ? v.chars : 0,
        path: typeof v.path === 'string' ? v.path : null,
      }
      return 'continue'
    }
    case 'tool': {
      const a = openAssistant(items)
      a.pending = null
      const calls = Array.isArray(f.v) ? f.v : [f.v]
      for (const c of calls) {
        const o = (c ?? {}) as { name?: unknown; args?: unknown }
        a.tools.push({ name: str(o.name), args: str(o.args), status: 'running', output: null })
      }
      return 'continue'
    }
    case 'tool_done': {
      const a = openAssistant(items)
      const v = (f.v ?? {}) as {
        name?: unknown
        success?: unknown
        args?: unknown
        output?: unknown
      }
      const name = str(v.name)
      const args = str(v.args)
      const t =
        a.tools.find((x) => x.status === 'running' && x.name === name && x.args === args) ??
        a.tools.find((x) => x.status === 'running' && x.name === name)
      const status = v.success === false ? 'failed' : 'ok'
      if (t) {
        t.status = status
        t.output = str(v.output)
      } else {
        a.tools.push({ name, args, status, output: str(v.output) })
      }
      return 'continue'
    }
    case 'inject':
      items.push({ kind: 'note', text: `Injected: ${str(f.v)}` })
      return 'continue'
    case 'run_end': {
      const a = openAssistant(items)
      const v = (f.v ?? {}) as {
        content?: unknown
        aborted?: unknown
        awaiting?: unknown
        turn_limit_reached?: unknown
      }
      if (!a.text && typeof v.content === 'string') a.text = v.content
      a.aborted = v.aborted === true
      a.awaiting = v.awaiting === true
      a.turnLimitReached = v.turn_limit_reached === true
      a.live = false
      a.pending = null
      for (const t of a.tools) if (t.status === 'running') t.status = 'failed'
      return 'end'
    }
    case 'error': {
      const a = openAssistant(items)
      a.error = str(f.v) || 'error'
      a.live = false
      return 'end'
    }
    case 'idle':
      return 'end'
    case 'gap':
      return 'gap'
    default:
      return 'continue'
  }
}

/** Mark any open assistant item finished (the stream dropped). */
export function closeLive(items: ChatItem[], error: string | null = null): void {
  for (const it of items) {
    if (it.kind === 'assistant' && it.live) {
      it.live = false
      if (error) it.error = error
    }
  }
}

/** `GET /sessions/:id` messages → transcript items. */
export function fromHistory(messages: Array<{ role?: unknown; content?: unknown }>): ChatItem[] {
  const items: ChatItem[] = []
  for (const m of messages) {
    const role = typeof m.role === 'string' ? m.role : 'unknown'
    const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
    if (role === 'user') items.push({ kind: 'user', text: content })
    else if (role === 'assistant' && !looksStructured(content)) {
      if (content.trim()) items.push({ ...newAssistant(), text: content, live: false })
    } else if (content.trim()) items.push({ kind: 'raw', role, text: content })
  }
  return items
}

function looksStructured(s: string): boolean {
  const t = s.trimStart()
  if (!t.startsWith('[') && !t.startsWith('{')) return false
  try {
    JSON.parse(t)
    return true
  } catch {
    return false
  }
}

/**
 * Server-Sent Events over fetch (EventSource can't POST). egirl's frames are `data: <json>`
 * blocks, optionally with an `id:` line before; comment lines (`: keepalive`) are ignored.
 * Per docs/api.md: collect a block's data lines, ignore id/event/comment lines.
 */

export interface SseEvent {
  id: string | null
  data: string
}

/** Incremental parser: feed text chunks, get complete events back. */
export class SseParser {
  private buf = ''
  private data: string[] = []
  private id: string | null = null

  push(chunk: string): SseEvent[] {
    this.buf += chunk
    const out: SseEvent[] = []
    for (;;) {
      const nl = this.buf.indexOf('\n')
      if (nl < 0) break
      let line = this.buf.slice(0, nl)
      this.buf = this.buf.slice(nl + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line === '') {
        if (this.data.length) out.push({ id: this.id, data: this.data.join('\n') })
        this.data = []
        this.id = null
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'data') this.data.push(value)
      else if (field === 'id') this.id = value
    }
    return out
  }
}

/** egirl's frame: `{ t, v }`. Unknown types must be ignored by consumers. */
export interface Frame {
  t: string
  v: unknown
  id: string | null
}

export function toFrame(e: SseEvent): Frame | null {
  try {
    const o = JSON.parse(e.data) as { t?: unknown; v?: unknown }
    if (typeof o?.t !== 'string') return null
    return { t: o.t, v: o.v, id: e.id }
  } catch {
    return null
  }
}

/** Read a streaming response body, calling `onFrame` for each frame. Resolves at stream end. */
export async function readFrames(
  body: ReadableStream<Uint8Array>,
  onFrame: (f: Frame) => void,
): Promise<void> {
  const reader = body.getReader()
  const dec = new TextDecoder()
  const parser = new SseParser()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    for (const e of parser.push(dec.decode(value, { stream: true }))) {
      const f = toFrame(e)
      if (f) onFrame(f)
    }
  }
  for (const e of parser.push('\n\n')) {
    const f = toFrame(e)
    if (f) onFrame(f)
  }
}

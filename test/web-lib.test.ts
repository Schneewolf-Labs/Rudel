import { describe, expect, test } from 'bun:test'
import { type AssistantItem, applyFrame, type ChatItem, fromHistory } from '../web/src/lib/chat'
import { escapeHtml, renderMarkdown } from '../web/src/lib/markdown'
import { type Frame, readFrames, SseParser } from '../web/src/lib/sse'

describe('SseParser', () => {
  test('frames, ids, comments, CRLF and split chunks', () => {
    const p = new SseParser()
    const got = [
      ...p.push(': open\n\ndata: {"t":"to'),
      ...p.push('ken","v":"a"}\n\nid: x-1\r\ndata: {"t":"idle","v":null}\r\n\r\n: keepalive\n\n'),
    ]
    expect(got).toEqual([
      { id: null, data: '{"t":"token","v":"a"}' },
      { id: 'x-1', data: '{"t":"idle","v":null}' },
    ])
  })

  test('readFrames skips junk and unknown shapes', async () => {
    const body = new Response(
      'data: {"t":"token","v":"hi"}\n\ndata: not json\n\ndata: {"v":1}\n\nevent: x\ndata: {"t":"run_end","v":{}}\n\n',
    ).body as ReadableStream<Uint8Array>
    const frames: Frame[] = []
    await readFrames(body, (f) => frames.push(f))
    expect(frames.map((f) => f.t)).toEqual(['token', 'run_end'])
  })
})

describe('applyFrame', () => {
  const f = (t: string, v: unknown): Frame => ({ t, v, id: null })

  test('a run with reasoning, a tool and a reply', () => {
    const items: ChatItem[] = [{ kind: 'user', text: 'hi' }]
    const frames = [
      f('queued', 1),
      f('run_start', { message: 'hi' }),
      f('reasoning', 'hmm'),
      f('tool_input', { name: 'read_file', chars: 20, path: 'a.ts' }),
      f('tool', [{ name: 'read_file', args: '{"path":"a.ts"}' }]),
      f('tool_done', { name: 'read_file', success: true, args: '{"path":"a.ts"}', output: 'x' }),
      f('turn', { model: 'm' }),
      f('token', 'Hel'),
      f('token', 'lo'),
      f('some_future_frame', 1),
    ]
    for (const fr of frames) expect(applyFrame(items, fr)).toBe('continue')
    expect(applyFrame(items, f('run_end', { content: 'Hello', aborted: false }))).toBe('end')
    expect(items).toHaveLength(2)
    const a = items[1] as AssistantItem
    expect(a).toMatchObject({
      text: 'Hello',
      reasoning: 'hmm',
      queued: null,
      live: false,
      pending: null,
    })
    expect(a.tools).toEqual([
      { name: 'read_file', args: '{"path":"a.ts"}', status: 'ok', output: 'x' },
    ])
  })

  test('run_end content fills in when no tokens streamed; error ends', () => {
    const items: ChatItem[] = []
    applyFrame(
      items,
      f('run_end', { content: 'done', aborted: true, awaiting: true, turn_limit_reached: true }),
    )
    expect(items[0]).toMatchObject({
      text: 'done',
      aborted: true,
      awaiting: true,
      turnLimitReached: true,
    })
    applyFrame(items, f('token', 'x'))
    expect(applyFrame(items, f('error', 'boom'))).toBe('end')
    expect(items[1]).toMatchObject({ text: 'x', error: 'boom', live: false })
  })

  test('idle ends, gap asks for a refetch', () => {
    expect(applyFrame([], f('idle', null))).toBe('end')
    expect(applyFrame([], f('gap', null))).toBe('gap')
  })

  test('fromHistory', () => {
    const items = fromHistory([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: '   ' },
      { role: 'assistant', content: 'hello' },
      { role: 'assistant', content: '[{"type":"tool_use"}]' },
      { role: 'tool', content: 'output' },
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant', 'raw', 'raw'])
  })
})

describe('renderMarkdown', () => {
  test('escapes raw HTML', () => {
    const html = renderMarkdown('<script>alert(1)</script> <img src=x onerror=alert(1)>')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;script&gt;')
  })

  test('links: only http(s)/mailto, attributes escaped', () => {
    expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('href')
    expect(renderMarkdown('[x](data:text/html,hi)')).not.toContain('href')
    const ok = renderMarkdown('[site](https://example.com/?a=1&b="2")')
    expect(ok).toContain('href="https://example.com/?a=1&amp;b=&quot;2&quot;"')
    expect(ok).toContain('rel="noopener noreferrer nofollow"')
    expect(renderMarkdown('see https://example.com.')).toContain(
      '<a href="https://example.com" target="_blank"',
    )
  })

  test('code is not formatted and stays escaped', () => {
    expect(renderMarkdown('`**a** <b>`')).toBe('<p><code>**a** &lt;b&gt;</code></p>')
    const fenced = renderMarkdown('```ts\nconst a = 1 < 2\n```')
    expect(fenced).toBe('<pre data-lang="ts"><code>const a = 1 &lt; 2</code></pre>')
    // Unclosed fence while streaming.
    expect(renderMarkdown('```\npartial')).toContain('<pre><code>partial</code></pre>')
  })

  test('blocks and inline', () => {
    const html = renderMarkdown(
      '# Title\n\n**bold** and *it* and ~~no~~\n\n- a\n- b\n\n1. one\n2. two\n\n> quoted\n\n---',
    )
    expect(html).toContain('<h3>Title</h3>')
    expect(html).toContain('<strong>bold</strong> and <em>it</em> and <del>no</del>')
    expect(html).toContain('<ul><li>a</li><li>b</li></ul>')
    expect(html).toContain('<ol><li>one</li><li>two</li></ol>')
    expect(html).toContain('<blockquote><p>quoted</p></blockquote>')
    expect(html).toContain('<hr>')
  })

  test('snake_case is not italic; placeholders cannot be forged', () => {
    expect(renderMarkdown('my_var_name')).toBe('<p>my_var_name</p>')
    expect(renderMarkdown('\uE0000\uE000 `x`')).toBe('<p>0 <code>x</code></p>')
  })

  test('inline code and emphasis inside links survive intact; no nested links; deep quotes cap cleanly', async () => {
    const { renderInline } = await import('../web/src/lib/markdown')
    expect(renderMarkdown('[`server/app.ts`](https://example.com/a)')).toBe(
      '<p><a href="https://example.com/a" target="_blank" rel="noopener noreferrer nofollow"><code>server/app.ts</code></a></p>',
    )
    expect(renderMarkdown('[**bold** `code`](https://example.com/b)')).toBe(
      '<p><a href="https://example.com/b" target="_blank" rel="noopener noreferrer nofollow"><strong>bold</strong> <code>code</code></a></p>',
    )
    expect(renderMarkdown('[https://a.example](https://b.example)')).toBe(
      '<p><a href="https://b.example" target="_blank" rel="noopener noreferrer nofollow">https://a.example</a></p>',
    )
    expect(renderInline('\uE0000\uE000 `ok`')).toBe('0 <code>ok</code>')
    const deep = `${'> '.repeat(25)}deep`
    expect(renderMarkdown(deep)).toContain('deep')
  })

  test('escapeHtml', () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&`)).toBe(
      '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;',
    )
  })
})

describe('askPath', () => {
  test('keeps task ask ids matchable by egirl, encodes the rest', async () => {
    // api.ts touches no DOM at import time, so it loads under bun.
    const { askPath } = await import('../web/src/lib/api')
    expect(askPath('emma', 'task:08ec', 'reply')).toBe('/api/agents/emma/asks/task:08ec/reply')
    expect(askPath('emma', 'a/b?c', 'dismiss')).toBe('/api/agents/emma/asks/a%2Fb%3Fc/dismiss')
  })
})

describe('lab and ripcord helpers', () => {
  test('matchesDecision: tag filter and every-term search', async () => {
    const { matchesDecision } = await import('../web/src/lib/api')
    const d = {
      id: 'd',
      title: 'Fleet halted by Nina',
      decision: 'Reason: runaway spend',
      decided_by: 'nina',
      recorded_by: 'rudel',
      tags: ['rudel', 'halt'],
      context_url: null,
      supersedes: null,
      superseded_by: null,
      created_at: null,
    }
    expect(matchesDecision(d, '', null)).toBe(true)
    expect(matchesDecision(d, 'RUNAWAY fleet', null)).toBe(true)
    expect(matchesDecision(d, 'runaway postgres', null)).toBe(false)
    expect(matchesDecision(d, '', 'halt')).toBe(true)
    expect(matchesDecision(d, '', 'infra')).toBe(false)
  })

  test('outcomeTone: did the switch land where asked', async () => {
    const { outcomeTone } = await import('../web/src/lib/api')
    expect(outcomeTone('halted')).toBe('ok')
    expect(outcomeTone('already_halted')).toBe('ok')
    expect(outcomeTone('not_supported')).toBe('warn')
    expect(outcomeTone('unreachable')).toBe('bad')
    expect(outcomeTone('error')).toBe('bad')
  })

  test('dropTitle drops only a repeated leading heading', async () => {
    const { dropTitle } = await import('../web/src/lib/api')
    expect(dropTitle('# Runbook\n\nbody', 'Runbook')).toBe('body')
    expect(dropTitle('# Other\n\nbody', 'Runbook')).toBe('# Other\n\nbody')
    expect(dropTitle('body', 'Runbook')).toBe('body')
  })

  test('a hostile wiki page renders as text through the safe renderer', () => {
    const html = renderMarkdown(
      '# Page\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) <img src=x onerror=alert(1)>',
    )
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('&lt;script&gt;')
  })
})

describe('update helpers', () => {
  test('duration, shortCommit, tones', async () => {
    const { duration, shortCommit, updateStateTone, installTone } = await import(
      '../web/src/lib/api'
    )
    expect(duration(null, null)).toBe('')
    expect(duration(0, 5_000)).toBe('5s')
    expect(duration(0, 65_000)).toBe('1m 05s')
    expect(duration(0, 3_660_000)).toBe('1h 01m')
    expect(shortCommit('abcdef0123456')).toBe('abcdef0')
    expect(shortCommit(null)).toBe('?')
    expect(updateStateTone('updated')).toBe('ok')
    expect(updateStateTone('failed')).toBe('bad')
    expect(updateStateTone('needs_manual_restart')).toBe('warn')
    expect(installTone('rolled_back')).toBe('bad')
  })
})

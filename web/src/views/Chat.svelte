<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte'
  import {
    ApiError,
    type PackAgent,
    type SessionDetail,
    getJson,
    postJson,
    sessionPath,
    agentPath,
    stream,
  } from '../lib/api'
  import { applyFrame, type ChatItem, closeLive, fromHistory } from '../lib/chat'
  import { href } from '../lib/router.svelte'
  import type { Frame } from '../lib/sse'
  import Markdown from './Markdown.svelte'
  import ToolRow from './ToolRow.svelte'

  let { slug, sessionId }: { slug: string; sessionId: string } = $props()

  let agentName = $state<string | null>(null)
  let items = $state<ChatItem[]>([])
  let draft = $state('')
  let running = $state(false)
  let stopping = $state(false)
  let error = $state<string | null>(null)
  let loaded = $state(false)
  let ctrl: AbortController | null = null
  let historyCtrl: AbortController | null = null
  let metaCtrl: AbortController | null = null
  let destroyed = false

  async function loadAgentName() {
    metaCtrl?.abort()
    const c = new AbortController()
    metaCtrl = c
    try {
      const dir = await getJson<{ agents: PackAgent[] }>('/api/agents', c.signal)
      if (destroyed || c.signal.aborted) return
      agentName = dir.agents.find((a) => a.slug === slug)?.name ?? null
    } catch {
      // Slug is an adequate fallback title.
    }
  }

  async function loadHistory(): Promise<boolean> {
    historyCtrl?.abort()
    const c = new AbortController()
    historyCtrl = c
    try {
      const s = await getJson<SessionDetail>(sessionPath(slug, sessionId), c.signal)
      if (destroyed || c.signal.aborted) return false
      items = fromHistory(s.messages ?? [])
      return s.busy === true
    } catch (err) {
      if (destroyed || c.signal.aborted) return false
      // A new session id is 404 until its first message.
      if (err instanceof ApiError && err.status === 404) {
        items = []
        return false
      }
      error = (err as Error).message
      return false
    } finally {
      if (historyCtrl === c && !destroyed) {
        historyCtrl = null
        loaded = true
        scrollDown(true)
      }
    }
  }

  function onFrame(f: Frame) {
    const r = applyFrame(items, f)
    if (r === 'gap' && !destroyed) void loadHistory()
    scrollDown()
  }

  async function run(open: (signal: AbortSignal) => Promise<void>) {
    ctrl?.abort()
    const c = new AbortController()
    ctrl = c
    running = true
    stopping = false
    error = null
    try {
      await open(c.signal)
      closeLive(items)
    } catch (err) {
      if (c.signal.aborted) {
        closeLive(items)
      } else {
        closeLive(items, (err as Error).message)
        error = (err as Error).message
      }
    } finally {
      if (ctrl === c) {
        ctrl = null
        running = false
        stopping = false
      }
    }
  }

  /** Watch a run that someone else started (a task, another device). */
  function watch() {
    void run((signal) => stream('GET', sessionPath(slug, sessionId, '/events'), undefined, onFrame, signal))
  }

  function send() {
    const message = draft.trim()
    if (!message || running) return
    draft = ''
    items.push({ kind: 'user', text: message })
    scrollDown(true)
    void run((signal) =>
      stream(
        'POST',
        agentPath(slug, '/chat'),
        { message, session_id: sessionId, stream: true },
        onFrame,
        signal,
      ),
    )
  }

  async function interrupt() {
    if (stopping) return
    stopping = true
    try {
      await postJson(sessionPath(slug, sessionId, '/interrupt'), { action: 'abort' })
    } catch (err) {
      error = (err as Error).message
      stopping = false
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && window.matchMedia('(hover: hover)').matches) {
      e.preventDefault()
      send()
    }
  }

  async function scrollDown(force = false) {
    await tick()
    const el = document.scrollingElement
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160
    if (force || nearBottom) el.scrollTop = el.scrollHeight
  }

  onMount(async () => {
    void loadAgentName()
    const busy = await loadHistory()
    if (busy && !destroyed) watch()
  })

  onDestroy(() => {
    destroyed = true
    ctrl?.abort()
    historyCtrl?.abort()
    metaCtrl?.abort()
  })
</script>

<section class="chat">
  <div class="row top">
    <a href={href({ name: 'agent', slug })} class="back" aria-label="Back to sessions">‹</a>
    <div class="grow">
      <div class="title">{agentName ?? slug}</div>
      <div class="muted small sid">{sessionId}</div>
    </div>
    {#if running}
      <button class="danger" disabled={stopping} onclick={interrupt}>
        {stopping ? 'Stopping…' : 'Stop'}
      </button>
    {/if}
  </div>

  {#if !loaded}<p class="muted">Loading…</p>{/if}
  {#if loaded && items.length === 0}<p class="muted center">Say something to start.</p>{/if}

  <div class="log">
    {#each items as item, i (i)}
      {#if item.kind === 'user'}
        <div class="bubble user">{item.text}</div>
      {:else if item.kind === 'note'}
        <div class="note small muted">{item.text}</div>
      {:else if item.kind === 'raw'}
        <details class="raw small">
          <summary class="muted">{item.role} message</summary>
          <pre>{item.text.slice(0, 4000)}</pre>
        </details>
      {:else}
        <div class="bubble agent">
          {#if item.queued}<div class="small muted">Queued behind {item.queued}…</div>{/if}
          {#if item.reasoning}
            <details class="reasoning small">
              <summary class="muted">{item.live && !item.text ? 'Thinking…' : 'Thought'}</summary>
              <div class="muted">{item.reasoning}</div>
            </details>
          {/if}
          {#if item.tools.length || item.pending}
            <div class="tools">
              {#each item.tools as t, j (j)}<ToolRow tool={t} />{/each}
              {#if item.pending}
                <div class="small muted pending">
                  ✎ {item.pending.name}{item.pending.path ? ` ${item.pending.path}` : ''} · {item.pending.chars} chars
                </div>
              {/if}
            </div>
          {/if}
          {#if item.text}<Markdown text={item.text} />{:else if item.live}<span class="cursor">▍</span>{/if}
          {#if item.aborted}<div class="small muted">Stopped.</div>{/if}
          {#if item.awaiting}<div class="small muted">Waiting on a decision.</div>{/if}
          {#if item.turnLimitReached}<div class="small muted">Reached turn limit.</div>{/if}
          {#if item.error}<div class="small error-text">{item.error}</div>{/if}
        </div>
      {/if}
    {/each}
  </div>

  {#if error}<p class="error-text small">{error}</p>{/if}

  <div class="composer row">
    <textarea
      class="grow"
      rows="2"
      placeholder={running ? 'Running…' : 'Message'}
      bind:value={draft}
      onkeydown={onKey}
    ></textarea>
    <button class="primary" disabled={running || !draft.trim()} onclick={send}>Send</button>
  </div>
</section>

<style>
  .chat {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding-bottom: 6.5rem;
  }
  .top {
    position: sticky;
    top: calc(var(--safe-top) + 3.2rem);
    background: var(--bg);
    z-index: 5;
    padding: 0.25rem 0;
  }
  .back {
    font-size: 2rem;
    line-height: 1;
    text-decoration: none;
    padding: 0 0.4rem 0.2rem 0;
  }
  .title {
    font-weight: 700;
  }
  .sid {
    font-family: ui-monospace, Menlo, monospace;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .center {
    text-align: center;
    margin-top: 2rem;
  }
  .log {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }
  .bubble {
    border-radius: var(--radius);
    padding: 0.65rem 0.85rem;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .bubble.user {
    align-self: flex-end;
    max-width: 85%;
    background: var(--accent);
    color: var(--accent-ink);
    white-space: pre-wrap;
    border-bottom-right-radius: 4px;
  }
  .bubble.agent {
    align-self: stretch;
    background: var(--surface);
    border: 1px solid var(--border);
    border-bottom-left-radius: 4px;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }
  .note {
    text-align: center;
  }
  .raw pre {
    white-space: pre-wrap;
    font-size: 0.8rem;
    background: var(--surface);
    padding: 0.5rem;
    border-radius: 8px;
  }
  .reasoning div {
    white-space: pre-wrap;
    max-height: 40vh;
    overflow-y: auto;
    padding-top: 0.3rem;
  }
  .tools {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }
  .pending {
    font-family: ui-monospace, Menlo, monospace;
  }
  .cursor {
    animation: blink 1s steps(2) infinite;
    color: var(--accent-strong);
  }
  @keyframes blink {
    50% {
      opacity: 0;
    }
  }
  .composer {
    position: fixed;
    left: 0;
    right: 0;
    bottom: calc(var(--safe-bottom) + 3.2rem);
    max-width: 720px;
    margin: 0 auto;
    padding: 0.5rem 0.9rem;
    background: var(--bg);
    border-top: 1px solid var(--border);
    align-items: stretch;
    z-index: 9;
  }
</style>

<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { agentPath, getJson, newSessionId, type PackAgent, type SessionRow, timeAgo } from '../lib/api'
  import { go, href } from '../lib/router.svelte'

  let { slug }: { slug: string } = $props()

  let agent = $state<PackAgent | null>(null)
  let sessions = $state<SessionRow[]>([])
  let error = $state<string | null>(null)
  let loaded = $state(false)
  let ctrl: AbortController | null = null

  async function load() {
    ctrl?.abort()
    const c = new AbortController()
    ctrl = c
    error = null
    try {
      const dir = await getJson<{ agents: PackAgent[] }>('/api/agents', c.signal)
      if (c.signal.aborted) return
      agent = dir.agents.find((a) => a.slug === slug) ?? null
      const res = await getJson<{ sessions: SessionRow[] }>(
        agentPath(slug, '/sessions?limit=50'),
        c.signal,
      )
      if (c.signal.aborted) return
      sessions = res.sessions
    } catch (err) {
      if (c.signal.aborted) return
      error = (err as Error).message
    } finally {
      if (ctrl === c) {
        ctrl = null
        loaded = true
      }
    }
  }

  onMount(load)
  onDestroy(() => ctrl?.abort())

  function startNew() {
    go({ name: 'chat', slug, session: newSessionId() })
  }
</script>

<section class="stack">
  <div class="row">
    <a href={href({ name: 'pack' })} class="back" aria-label="Back to pack">‹</a>
    <h2 class="grow">{agent?.name ?? slug}</h2>
    <button class="primary" onclick={startNew}>New chat</button>
  </div>
  {#if agent?.description}<p class="muted small desc">{agent.description}</p>{/if}

  {#if error}<div class="card error-text small">{error}</div>{/if}
  {#if !loaded}<p class="muted">Loading sessions…</p>{/if}
  {#if loaded && !error && sessions.length === 0}<p class="muted">No sessions yet.</p>{/if}

  <ul class="sessions">
    {#each sessions as s (s.id)}
      <li>
        <a class="card session" href={href({ name: 'chat', slug, session: s.id })}>
          <div class="row">
            <span class="grow id">{s.id}</span>
            {#if s.busy}<span class="pill warn">running</span>{/if}
          </div>
          <div class="row small muted">
            <span class="pill">{s.channel}</span>
            <span>{s.message_count} messages</span>
            <span class="grow"></span>
            <span>{timeAgo(s.last_active_at)}</span>
          </div>
        </a>
      </li>
    {/each}
  </ul>
</section>

<style>
  h2 {
    margin: 0;
    font-size: 1.3rem;
  }
  .back {
    font-size: 2rem;
    line-height: 1;
    text-decoration: none;
    padding: 0 0.4rem 0.2rem 0;
  }
  .desc {
    margin: -0.4rem 0 0;
  }
  .sessions {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .session {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    color: inherit;
    text-decoration: none;
  }
  .id {
    font-family: ui-monospace, Menlo, monospace;
    font-size: 0.9rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>

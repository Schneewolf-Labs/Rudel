<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { type BoardStatus, getJson, isoMs, timeAgo, type WorkBoard } from '../lib/api'
  import { href } from '../lib/router.svelte'

  let board = $state<WorkBoard | null>(null)
  let error = $state<string | null>(null)
  let loading = $state(false)
  let ctrl: AbortController | null = null

  async function load() {
    ctrl?.abort()
    const c = new AbortController()
    ctrl = c
    loading = true
    try {
      const res = await getJson<WorkBoard>('/api/lab/work', c.signal)
      if (c.signal.aborted) return
      board = res
      error = null
    } catch (err) {
      if (c.signal.aborted) return
      error = (err as Error).message
    } finally {
      if (ctrl === c) {
        ctrl = null
        loading = false
      }
    }
  }

  onMount(load)
  onDestroy(() => ctrl?.abort())

  const SECTIONS: Array<[BoardStatus, string]> = [
    ['in_progress', 'In progress'],
    ['blocked', 'Blocked'],
    ['review', 'In review'],
    ['backlog', 'Backlog'],
  ]
</script>

<div class="row">
  <p class="grow small muted">Wald's work board: what each agent says it's doing.</p>
  <button class="ghost small" onclick={load} disabled={loading}>Refresh</button>
</div>

{#if error}<div class="card error-text small">Work board unavailable: {error}</div>{/if}
{#if !board && !error}<p class="muted">Reading the board…</p>{/if}

{#if board}
  {#each SECTIONS as [status, label] (status)}
    {@const items = board.groups[status]}
    {#if status !== 'backlog' || board.backlog_supported}
      <h3>{label} <span class="muted small">{items.length}</span></h3>
      {#if items.length === 0}
        <p class="small muted none">Nothing {status === 'backlog' ? 'queued' : label.toLowerCase()}.</p>
      {/if}
      {#each items as w (w.slug)}
        <div class="card item" class:blocked={status === 'blocked'}>
          <div class="row">
            <strong class="grow">
              {#if w.url}
                <a href={w.url} target="_blank" rel="noopener noreferrer">{w.title}</a>
              {:else}
                {w.title}
              {/if}
            </strong>
            {#if w.updated_at}<span class="small muted">{timeAgo(isoMs(w.updated_at))}</span>{/if}
          </div>
          {#if w.blocked_on}<p class="small blocker">Blocked on: {w.blocked_on}</p>{/if}
          {#if w.summary}<p class="small muted summary">{w.summary}</p>{/if}
          <div class="pills">
            {#if w.owner}
              <a class="pill accent" href={href({ name: 'agent', slug: w.owner })}>{w.owner_name}</a>
            {:else}
              <span class="pill">unowned</span>
            {/if}
            {#if w.project}<span class="pill">{w.project}</span>{/if}
            <span class="pill muted mono">{w.slug}</span>
          </div>
        </div>
      {/each}
    {/if}
  {/each}

  {#if board.other.length}
    <h3>Other</h3>
    {#each board.other as w (w.slug)}
      <div class="card item small">
        <strong>{w.title}</strong> <span class="pill">{w.status}</span>
        {#if w.owner_name}<span class="muted"> · {w.owner_name}</span>{/if}
      </div>
    {/each}
  {/if}

  {#if !board.backlog_supported}
    <p class="small muted">This Wald has no backlog yet (Wald #20), so unowned work isn't shown.</p>
  {:else if board.backlog_error}
    <p class="small error-text">Backlog unavailable: {board.backlog_error}</p>
  {/if}
{/if}

<style>
  h3 {
    margin: 0.4rem 0 0;
    font-size: 1rem;
  }
  p {
    margin: 0;
  }
  .none {
    padding-left: 0.2rem;
  }
  .item {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .item.blocked {
    border-color: color-mix(in srgb, var(--warn) 45%, var(--border));
  }
  .blocker {
    color: var(--warn);
    overflow-wrap: anywhere;
  }
  .summary {
    overflow-wrap: anywhere;
    white-space: pre-line;
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  a.pill {
    text-decoration: none;
  }
  .mono {
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
  }
</style>

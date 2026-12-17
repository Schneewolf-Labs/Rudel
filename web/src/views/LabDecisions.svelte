<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte'
  import {
    type Decision,
    type DecisionLog,
    getJson,
    isoMs,
    matchesDecision,
    timeAgo,
  } from '../lib/api'
  import Markdown from './Markdown.svelte'

  let { focus }: { focus: string | null } = $props()

  let log = $state<DecisionLog | null>(null)
  let error = $state<string | null>(null)
  let loading = $state(false)
  let query = $state('')
  let tag = $state<string | null>(null)
  let open = $state<Record<string, boolean>>({})
  let ctrl: AbortController | null = null

  const shown = $derived(log ? log.decisions.filter((d) => matchesDecision(d, query, tag)) : [])

  async function load() {
    ctrl?.abort()
    const c = new AbortController()
    ctrl = c
    loading = true
    try {
      const res = await getJson<DecisionLog>('/api/lab/decisions', c.signal)
      if (c.signal.aborted) return
      log = res
      error = null
      if (focus) jump(focus)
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

  /** Open a decision and scroll to it, clearing filters that would hide it. */
  async function jump(id: string) {
    if (!log?.decisions.some((d) => d.id === id)) return
    const d = log.decisions.find((x) => x.id === id) as Decision
    if (!matchesDecision(d, query, tag)) {
      query = ''
      tag = null
    }
    open[id] = true
    await tick()
    document.getElementById(`decision-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function preview(text: string): string {
    const first = text.split('\n').find((l) => l.trim()) ?? ''
    return first.length > 160 ? `${first.slice(0, 159).trimEnd()}…` : first
  }

  // A new #/lab/decisions/<id> while this panel is open (load() handles the first one).
  $effect(() => {
    const f = focus
    if (f) untrack(() => log && jump(f))
  })

  onMount(load)
  onDestroy(() => ctrl?.abort())
</script>

<div class="row">
  <input class="grow" type="search" placeholder="Search decisions" aria-label="Search decisions" bind:value={query} />
  <button class="ghost small" onclick={load} disabled={loading}>Refresh</button>
</div>

{#if log && log.tags.length}
  <div class="chips" aria-label="Filter by tag">
    <button class="chip" class:on={tag === null} onclick={() => (tag = null)}>all</button>
    {#each log.tags as t (t)}
      <button class="chip" class:on={tag === t} onclick={() => (tag = tag === t ? null : t)}>#{t}</button>
    {/each}
  </div>
{/if}

{#if error}<div class="card error-text small">Decision log unavailable: {error}</div>{/if}
{#if !log && !error}<p class="muted">Reading the log…</p>{/if}
{#if log && shown.length === 0}
  <p class="muted small">{log.decisions.length ? 'No decision matches.' : 'No decisions recorded yet.'}</p>
{/if}

{#each shown as d (d.id)}
  <article id="decision-{d.id}" class="card decision" class:superseded={d.superseded_by}>
    <button class="head" aria-expanded={!!open[d.id]} onclick={() => (open[d.id] = !open[d.id])}>
      <span class="row">
        <strong class="grow title">{d.title}</strong>
        <span class="small muted">{timeAgo(isoMs(d.created_at))}</span>
      </span>
      {#if !open[d.id]}<span class="small muted preview">{preview(d.decision)}</span>{/if}
    </button>
    {#if d.superseded_by}
      <p class="small note">
        Superseded by <button class="link" onclick={() => jump(d.superseded_by?.id ?? '')}>{d.superseded_by.title}</button>
      </p>
    {/if}
    {#if d.supersedes}
      <p class="small muted note">
        Supersedes
        {#if d.supersedes.title}
          <button class="link" onclick={() => jump(d.supersedes?.id ?? '')}>{d.supersedes.title}</button>
        {:else}
          an older decision
        {/if}
      </p>
    {/if}
    {#if open[d.id]}
      <div class="body"><Markdown text={d.decision} /></div>
      {#if d.context_url}
        <a class="small" href={d.context_url} target="_blank" rel="noopener noreferrer">Context ↗</a>
      {/if}
    {/if}
    <div class="pills">
      <span class="pill accent">{d.decided_by}</span>
      {#if d.recorded_by && d.recorded_by !== d.decided_by}<span class="pill">via {d.recorded_by}</span>{/if}
      {#each d.tags as t (t)}<span class="pill">#{t}</span>{/each}
    </div>
  </article>
{/each}

{#if log && log.decisions.length >= log.window}
  <p class="small muted">Showing the newest {log.window}; Wald doesn't page further back yet.</p>
{/if}

<style>
  .chips {
    display: flex;
    gap: 0.35rem;
    overflow-x: auto;
    padding-bottom: 0.15rem;
  }
  .chip {
    min-height: 32px;
    padding: 0.2rem 0.7rem;
    font-size: 0.8rem;
    border-radius: 999px;
    color: var(--muted);
    white-space: nowrap;
  }
  .chip.on {
    color: var(--accent-strong);
    border-color: var(--accent);
  }
  .decision {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    scroll-margin-top: 4.5rem;
  }
  .decision.superseded {
    opacity: 0.75;
  }
  .head {
    all: unset;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .title,
  .preview,
  .note {
    overflow-wrap: anywhere;
  }
  .note {
    margin: 0;
  }
  .link {
    all: unset;
    cursor: pointer;
    color: var(--accent-strong);
    text-decoration: underline;
  }
  .body {
    border-top: 1px solid var(--border);
    padding-top: 0.5rem;
    overflow-wrap: anywhere;
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
</style>

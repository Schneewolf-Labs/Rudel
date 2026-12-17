<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { getJson, type HitTarget, type SearchResponse } from '../lib/api'
  import { go, href } from '../lib/router.svelte'

  /** The query from the URL (`#/lab/search/<q>`), so Back from a page returns to the hits. */
  let { query }: { query: string } = $props()

  let text = $state('')
  let res = $state<SearchResponse | null>(null)
  let error = $state<string | null>(null)
  let loading = $state(false)
  let ctrl: AbortController | null = null

  async function run(q: string) {
    ctrl?.abort()
    const c = new AbortController()
    ctrl = c
    loading = true
    error = null
    try {
      const r = await getJson<SearchResponse>(`/api/lab/search?q=${encodeURIComponent(q)}`, c.signal)
      if (!c.signal.aborted) res = r
    } catch (err) {
      if (!c.signal.aborted) error = (err as Error).message
    } finally {
      if (ctrl === c) {
        ctrl = null
        loading = false
      }
    }
  }

  function submit(e: SubmitEvent) {
    e.preventDefault()
    const q = text.trim()
    if (!q) return
    // Same query: the hash won't change, so search again in place.
    if (q === query) run(q)
    else go({ name: 'lab', tab: 'search', arg: q })
  }

  function link(t: HitTarget | null): string | null {
    if (!t) return null
    switch (t.kind) {
      case 'wiki':
        return href({ name: 'wiki', slug: t.slug })
      case 'resource':
        return href({ name: 'resource', slug: t.slug })
      case 'agent':
        return href({ name: 'agent', slug: t.slug })
      case 'decision':
        return href({ name: 'lab', tab: 'decisions', arg: t.id })
    }
  }

  onMount(() => {
    text = query
    if (query) run(query)
  })
  onDestroy(() => ctrl?.abort())
</script>

<form class="row" onsubmit={submit}>
  <input
    class="grow"
    type="search"
    placeholder="Search the wiki, resources and agents"
    aria-label="Search Wald"
    maxlength="300"
    bind:value={text}
  />
  <button class="primary" type="submit" disabled={!text.trim() || loading}>Search</button>
</form>

{#if error}<div class="card error-text small">Search unavailable: {error}</div>{/if}
{#if loading}<p class="muted small">Searching…</p>{/if}

{#if res && !loading}
  {#if res.hits.length === 0}<p class="muted small">Nothing found for “{res.query}”.</p>{/if}
  {#if res.link_error}<p class="small muted">Some results can't be opened: {res.link_error}</p>{/if}
  {#each res.hits as h (`${h.source_type}/${h.source_id}`)}
    {@const to = link(h.target)}
    <svelte:element this={to ? 'a' : 'div'} href={to ?? undefined} class="card hit">
      <div class="row">
        <strong class="grow title">{h.title || '(untitled)'}</strong>
        <span class="pill">{h.source_type}</span>
      </div>
      {#if h.snippet}<p class="small muted snippet">{h.snippet}</p>{/if}
    </svelte:element>
  {/each}
{/if}

<style>
  .hit {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    color: inherit;
    text-decoration: none;
  }
  a.hit:active {
    border-color: var(--accent);
  }
  .title,
  .snippet {
    overflow-wrap: anywhere;
  }
  .snippet {
    margin: 0;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
</style>

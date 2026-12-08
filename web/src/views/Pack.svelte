<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { getJson, type PackEntry } from '../lib/api'
  import { href } from '../lib/router.svelte'

  let agents = $state<PackEntry[]>([])
  let waldError = $state<string | null>(null)
  let loadError = $state<string | null>(null)
  let loaded = $state(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  async function refresh() {
    clearTimeout(timer)
    try {
      const res = await getJson<{ agents: PackEntry[]; wald_error: string | null }>('/api/pack')
      agents = res.agents
      waldError = res.wald_error
      loadError = null
    } catch (err) {
      loadError = (err as Error).message
    } finally {
      loaded = true
      if (!stopped) timer = setTimeout(refresh, 20_000)
    }
  }

  onMount(refresh)
  onDestroy(() => {
    stopped = true
    clearTimeout(timer)
  })

  function truncate(s: string, n = 110): string {
    return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s
  }
</script>

<section class="stack">
  <div class="row">
    <h2 class="grow">Pack</h2>
    <button class="ghost small" onclick={refresh}>Refresh</button>
  </div>

  {#if loadError}<div class="card error-text small">Couldn't load: {loadError}</div>{/if}
  {#if waldError}<div class="card small muted">{waldError}</div>{/if}
  {#if !loaded}<p class="muted">Calling the pack…</p>{/if}

  <div class="grid">
    {#each agents as a (a.slug)}
      {@const linkable = a.reachable}
      <svelte:element
        this={linkable ? 'a' : 'div'}
        href={linkable ? href({ name: 'agent', slug: a.slug }) : undefined}
        class="card tile"
        class:off={!a.online}
      >
        <div class="row">
          <span class="dot" class:on={a.online} class:busy={a.busy}></span>
          <strong class="grow name">{a.name}</strong>
          {#if a.pending_asks}<span class="pill accent">{a.pending_asks} ask{a.pending_asks === 1 ? '' : 's'}</span>{/if}
        </div>
        {#if a.description}<p class="desc small muted">{truncate(a.description)}</p>{/if}
        <div class="pills">
          {#if a.status !== 'active'}<span class="pill bad">{a.status}</span>{/if}
          {#if !a.reachable}
            <span class="pill bad">unreachable</span>
          {:else if !a.online}
            <span class="pill bad">offline</span>
          {:else if a.busy}
            <span class="pill warn">busy</span>
          {:else if a.busy === false}
            <span class="pill ok">idle</span>
          {/if}
          {#if a.info?.model}<span class="pill">{a.info.model}</span>{/if}
        </div>
        {#if a.error}<p class="small muted err">{a.error}</p>{/if}
      </svelte:element>
    {/each}
  </div>
</section>

<style>
  h2 {
    margin: 0;
    font-size: 1.3rem;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr));
    gap: 0.75rem;
  }
  .tile {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    color: inherit;
    text-decoration: none;
  }
  a.tile:active {
    border-color: var(--accent);
  }
  .tile.off {
    opacity: 0.7;
  }
  .name {
    font-size: 1.05rem;
  }
  .desc {
    margin: 0;
  }
  .err {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  .dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--muted);
    opacity: 0.5;
    flex: none;
  }
  .dot.on {
    background: var(--ok);
    opacity: 1;
  }
  .dot.on.busy {
    background: var(--warn);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--warn) 25%, transparent);
  }
</style>

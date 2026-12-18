<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { getJson, type PackEntry, type PackResponse } from '../lib/api'
  import { href } from '../lib/router.svelte'
  import AgentHalt from './AgentHalt.svelte'
  import FleetHalt from './FleetHalt.svelte'
  import FleetUpdate from './FleetUpdate.svelte'

  const POLL_MS = 20_000

  let agents = $state<PackEntry[]>([])
  let waldError = $state<string | null>(null)
  let workError = $state<string | null>(null)
  let loadError = $state<string | null>(null)
  let loaded = $state(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  let ctrl: AbortController | null = null
  let seq = 0
  let stopped = false

  async function refresh() {
    clearTimeout(timer)
    ctrl?.abort()
    const c = new AbortController()
    ctrl = c
    const id = ++seq
    try {
      const res = await getJson<PackResponse>('/api/pack', c.signal)
      if (id !== seq || c.signal.aborted) return
      agents = res.agents
      waldError = res.wald_error
      workError = res.work_error ?? null
      loadError = null
    } catch (err) {
      if (id !== seq || c.signal.aborted) return
      loadError = (err as Error).message
    } finally {
      if (id === seq) {
        ctrl = null
        loaded = true
        if (!stopped && document.visibilityState === 'visible') {
          clearTimeout(timer)
          timer = setTimeout(refresh, POLL_MS)
        }
      }
    }
  }

  function onVisibility() {
    if (document.visibilityState === 'visible') refresh()
    else {
      clearTimeout(timer)
      ctrl?.abort()
      ctrl = null
    }
  }

  onMount(() => {
    refresh()
    document.addEventListener('visibilitychange', onVisibility)
  })
  onDestroy(() => {
    stopped = true
    clearTimeout(timer)
    ctrl?.abort()
    document.removeEventListener('visibilitychange', onVisibility)
  })

  function truncate(s: string, n = 110): string {
    return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s
  }

  function runtimeLabel(a: PackEntry): string | null {
    if (a.info?.operator && a.info.model) return `${a.info.operator} · ${a.info.model}`
    return a.info?.operator ?? a.info?.model ?? null
  }
</script>

<section class="stack">
  <div class="row">
    <h2 class="grow">Pack</h2>
    <button class="ghost small" onclick={refresh}>Refresh</button>
  </div>

  {#if loadError}<div class="card error-text small">Couldn't load: {loadError}</div>{/if}
  {#if waldError}<div class="card small muted">{waldError}</div>{/if}
  {#if workError}<div class="card small muted">Work board unavailable: {workError}</div>{/if}
  {#if !loaded}<p class="muted">Calling the pack…</p>{/if}

  {#if loaded && agents.length}<FleetHalt {agents} onDone={refresh} />{/if}
  {#if loaded}<FleetUpdate onDone={refresh} />{/if}

  <div class="grid">
    {#each agents as a (a.slug)}
      {@const linkable = a.reachable}
      {@const runtime = runtimeLabel(a)}
      {@const current = a.work?.[0]}
      <div class="card tile" class:off={!a.online} class:halted={a.halt?.halted}>
        <svelte:element
          this={linkable ? 'a' : 'div'}
          href={linkable ? href({ name: 'agent', slug: a.slug }) : undefined}
          class="tilelink"
        >
          <div class="row">
            <span class="dot" class:on={a.online} class:busy={a.busy}></span>
            <strong class="grow name">{a.name}</strong>
            {#if a.pending_asks}<span class="pill accent">{a.pending_asks} ask{a.pending_asks === 1 ? '' : 's'}</span>{/if}
          </div>
          {#if a.description}<p class="desc small muted">{truncate(a.description)}</p>{/if}
          <div class="pills">
            {#if a.halt?.halted}<span class="pill bad">halted</span>{/if}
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
            {#if runtime}<span class="pill">{runtime}</span>{/if}
            {#if a.version?.commit}
              <span class="pill mono" title={a.version.release ? `egirl ${a.version.release}` : undefined}>
                {a.version.commit.slice(0, 7)}
              </span>
            {/if}
            {#if a.stale}
              <span class="pill warn" title={`checkout ${a.install?.name} is at ${a.install?.head}`}>
                stale → {a.install?.head?.slice(0, 7)}
              </span>
            {:else if a.install && !a.install.head && a.version?.commit}
              <span class="pill" title={a.install.head_error ?? undefined}>checkout unknown</span>
            {/if}
          </div>
          {#if a.halt?.halted && a.halt.reason}
            <p class="small err halt-reason">Halted: {a.halt.reason}</p>
          {/if}
          {#if a.error}<p class="small muted err">{a.error}</p>{/if}
        </svelte:element>
        {#if current}
          <p class="small work">
            <span class="pill" class:warn={current.status === 'blocked'}>
              {current.status === 'blocked' ? 'blocked' : 'working on'}
            </span>
            {#if current.url}
              <a href={current.url} target="_blank" rel="noopener noreferrer">{current.title}</a>
            {:else}
              {current.title}
            {/if}
            {#if current.blocked_on}<span class="muted"> — on {current.blocked_on}</span>{/if}
            {#if (a.work?.length ?? 0) > 1}
              <a class="muted" href={href({ name: 'lab', tab: 'work' })}>+{(a.work?.length ?? 1) - 1} more</a>
            {/if}
          </p>
        {/if}
        {#if a.reachable && a.online}
          <div class="actions"><AgentHalt agent={a} onDone={refresh} /></div>
        {/if}
      </div>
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
    gap: 0.5rem;
  }
  .tilelink {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    color: inherit;
    text-decoration: none;
  }
  .tile:has(a.tilelink:active) {
    border-color: var(--accent);
  }
  .tile.halted {
    border-color: color-mix(in srgb, var(--danger) 55%, var(--border));
  }
  .halt-reason {
    color: var(--danger);
  }
  .work {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    justify-content: flex-end;
  }
  .tile.off {
    opacity: 0.7;
  }
  .name {
    font-size: 1.05rem;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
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

<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { type AgentError, type Ask, getJson } from '../lib/api'
  import AskCard from './AskCard.svelte'

  const POLL_MS = 10_000

  let asks = $state<Ask[]>([])
  let errors = $state<AgentError[]>([])
  let waldError = $state<string | null>(null)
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
      const res = await getJson<{ asks: Ask[]; errors: AgentError[]; wald_error: string | null }>(
        '/api/asks',
        c.signal,
      )
      if (id !== seq || c.signal.aborted) return
      asks = res.asks
      errors = res.errors
      waldError = res.wald_error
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

  function settled(ask: Ask) {
    asks = asks.filter((a) => !(a.agent === ask.agent && a.id === ask.id))
    refresh()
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
</script>

<section class="stack">
  <div class="row">
    <h2 class="grow">Decisions</h2>
    {#if asks.length}<span class="pill accent">{asks.length} waiting</span>{/if}
  </div>

  {#if loadError}
    <div class="card error-text small">Couldn't load: {loadError}</div>
  {/if}
  {#if waldError}
    <div class="card small muted">{waldError}</div>
  {/if}
  {#each errors as e (e.agent)}
    <div class="card small"><strong>{e.agent_name}</strong> <span class="muted">— {e.error}</span></div>
  {/each}

  {#if !loaded}
    <p class="muted">Gathering the pack…</p>
  {:else if asks.length === 0 && !loadError}
    <div class="empty">
      <img src="/icons/icon-192.png" alt="" width="96" height="96" />
      <p class="muted">Nobody's waiting on you.</p>
    </div>
  {/if}

  {#each asks as ask (`${ask.agent}/${ask.id}`)}
    <AskCard {ask} onSettled={() => settled(ask)} />
  {/each}
</section>

<style>
  h2 {
    margin: 0;
    font-size: 1.3rem;
  }
  .empty {
    text-align: center;
    padding: 3rem 0;
    opacity: 0.85;
  }
</style>

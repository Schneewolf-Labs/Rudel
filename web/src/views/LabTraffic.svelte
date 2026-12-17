<script lang="ts">
  import { onMount } from 'svelte'
  import { getJson } from '../lib/api'

  // Wald can't list mail across agents for an operator yet (docs/wald-gaps.md), so the
  // server answers { available: false, reason }. When Wald grows the route, this panel
  // becomes the feed.
  let reason = $state<string | null>(null)
  let error = $state<string | null>(null)

  onMount(async () => {
    try {
      const r = await getJson<{ available: boolean; reason?: string }>('/api/lab/traffic')
      reason = r.reason ?? null
    } catch (err) {
      error = (err as Error).message
    }
  })
</script>

<div class="card stack placeholder">
  <strong>Agent-to-agent traffic</strong>
  <p class="small">
    This will be a feed of the mail agents send each other through Wald, newest first (who
    to whom, the role, the first lines, and the whole thread on tap), so you can see things
    like Emma's round-robin status checks.
  </p>
  <p class="small muted">
    {#if error}Couldn't ask the server: {error}{:else}{reason ?? 'Checking…'}{/if}
  </p>
</div>

<style>
  .placeholder {
    border-style: dashed;
    gap: 0.5rem;
  }
  p {
    margin: 0;
  }
</style>

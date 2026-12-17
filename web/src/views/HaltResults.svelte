<script lang="ts">
  import { type HaltResponse, OUTCOME_LABEL, outcomeTone } from '../lib/api'

  let { res, onDismiss }: { res: HaltResponse; onDismiss?: () => void } = $props()

  const title = $derived(
    res.scope === 'fleet'
      ? res.action === 'halt'
        ? 'Fleet halt'
        : 'Fleet resume'
      : `${res.results[0]?.agent_name ?? 'Agent'}: ${res.action}`,
  )
</script>

<div class="card stack results" role="status">
  <div class="row">
    <strong class="grow">{title}</strong>
    {#if onDismiss}<button class="ghost small" onclick={onDismiss}>Dismiss</button>{/if}
  </div>
  {#if res.reason}<p class="small muted reason">Reason: {res.reason}</p>{/if}
  <ul>
    {#each res.results as r (r.agent)}
      <li>
        <span class="name">{r.agent_name}</span>
        <span class="pill {outcomeTone(r.outcome)}">{OUTCOME_LABEL[r.outcome]}</span>
        {#if r.error && r.outcome !== 'not_supported'}
          <span class="small muted err">{r.error}</span>
        {/if}
      </li>
    {/each}
  </ul>
  {#if res.logged}
    <p class="small muted">Logged to Wald's decision log.</p>
  {:else}
    <p class="small error-text">Not logged to Wald: {res.log_error}</p>
  {/if}
</div>

<style>
  .results {
    gap: 0.5rem;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
  }
  .name {
    font-weight: 600;
  }
  .err,
  .reason {
    overflow-wrap: anywhere;
    margin: 0;
  }
  p {
    margin: 0;
  }
</style>

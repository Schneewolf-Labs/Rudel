<script lang="ts">
  import { href, type LabTab } from '../lib/router.svelte'
  import LabDecisions from './LabDecisions.svelte'
  import LabSearch from './LabSearch.svelte'
  import LabTraffic from './LabTraffic.svelte'
  import LabWork from './LabWork.svelte'

  let { tab, arg }: { tab: LabTab; arg: string | null } = $props()

  const TABS: Array<[LabTab, string]> = [
    ['work', 'Work'],
    ['decisions', 'Decisions'],
    ['search', 'Search'],
    ['traffic', 'Traffic'],
  ]
</script>

<section class="stack">
  <h2>Lab</h2>
  <div class="tabs" role="tablist">
    {#each TABS as [t, label] (t)}
      <a role="tab" aria-selected={tab === t} class:active={tab === t} href={href({ name: 'lab', tab: t })}>
        {label}
      </a>
    {/each}
  </div>

  <!-- Each panel loads on its own, so one failing never blanks the others. -->
  {#if tab === 'work'}
    <LabWork />
  {:else if tab === 'decisions'}
    <LabDecisions focus={arg} />
  {:else if tab === 'search'}
    {#key arg}<LabSearch query={arg ?? ''} />{/key}
  {:else}
    <LabTraffic />
  {/if}
</section>

<style>
  h2 {
    margin: 0;
    font-size: 1.3rem;
  }
  .tabs {
    display: flex;
    gap: 0.25rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 0.25rem;
    overflow-x: auto;
  }
  .tabs a {
    flex: 1;
    text-align: center;
    padding: 0.5rem 0.6rem;
    border-radius: 9px;
    color: var(--muted);
    text-decoration: none;
    font-weight: 600;
    font-size: 0.9rem;
    white-space: nowrap;
  }
  .tabs a.active {
    background: var(--surface-2);
    color: var(--accent-strong);
  }
</style>

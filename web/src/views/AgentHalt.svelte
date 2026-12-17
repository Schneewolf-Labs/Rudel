<script lang="ts">
  import { agentHalt, type HaltResponse, type PackEntry } from '../lib/api'
  import HaltResults from './HaltResults.svelte'

  let { agent, onDone }: { agent: PackEntry; onDone: () => void } = $props()

  let open = $state(false)
  let busy = $state(false)
  let reason = $state('')
  let error = $state<string | null>(null)
  let result = $state<HaltResponse | null>(null)

  const halted = $derived(agent.halt?.halted === true)
  const action = $derived(halted ? 'resume' : 'halt')

  async function send() {
    busy = true
    error = null
    try {
      result = await agentHalt(agent.slug, action, reason)
      open = false
      reason = ''
      onDone()
    } catch (err) {
      error = (err as Error).message
    } finally {
      busy = false
    }
  }
</script>

{#if agent.halt_supported === false}
  <span class="pill" title="GET /halt was a 404 on this agent">no halt switch: update egirl</span>
{:else if agent.halt_supported && !open}
  <button class="small" class:danger={!halted} onclick={() => (open = true)}>
    {halted ? 'Resume' : 'Halt'}
  </button>
{/if}

{#if open}
  <div class="confirm stack">
    <input
      type="text"
      maxlength="2000"
      placeholder={halted ? 'Note (optional)' : 'Why? (optional)'}
      aria-label="Reason"
      bind:value={reason}
    />
    <div class="row">
      <button class="grow" class:danger={!halted} class:primary={halted} disabled={busy} onclick={send}>
        {busy ? '…' : halted ? `Resume ${agent.name}` : `Halt ${agent.name}`}
      </button>
      <button class="ghost" disabled={busy} onclick={() => (open = false)}>Cancel</button>
    </div>
  </div>
{/if}
{#if error}<p class="small error-text">{error}</p>{/if}
{#if result}<HaltResults res={result} onDismiss={() => (result = null)} />{/if}

<style>
  .confirm {
    width: 100%;
    gap: 0.5rem;
  }
  p {
    margin: 0;
  }
  button.small {
    min-height: 36px;
    padding: 0.3rem 0.8rem;
    font-size: 0.85rem;
  }
</style>

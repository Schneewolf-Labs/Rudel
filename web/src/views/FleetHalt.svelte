<script lang="ts">
  import { fleetHalt, type HaltAction, type HaltResponse, type PackEntry } from '../lib/api'
  import HaltResults from './HaltResults.svelte'

  let { agents, onDone }: { agents: PackEntry[]; onDone: () => void } = $props()

  /** Stop all: idle → reason → confirm. Resume all: idle → resume. */
  type Step = 'idle' | 'reason' | 'confirm' | 'resume'
  let step = $state<Step>('idle')
  let busy = $state(false)
  let reason = $state('')
  let error = $state<string | null>(null)
  let result = $state<HaltResponse | null>(null)

  const halted = $derived(agents.filter((a) => a.halt?.halted))
  const count = $derived(agents.length)

  function reset() {
    step = 'idle'
    reason = ''
    error = null
  }

  async function send(action: HaltAction) {
    busy = true
    error = null
    try {
      result = await fleetHalt(action, action === 'halt' ? reason : '')
      reset()
      onDone()
    } catch (err) {
      error = (err as Error).message
    } finally {
      busy = false
    }
  }
</script>

{#if halted.length}
  <div class="card banner stack" role="alert">
    <div class="row">
      <strong class="grow">⏸ {halted.length} of {count} halted</strong>
      {#if step === 'idle'}
        <button class="primary" onclick={() => (step = 'resume')}>Resume all</button>
      {/if}
    </div>
    <ul class="small">
      {#each halted as a (a.slug)}
        <li><strong>{a.name}</strong>{#if a.halt?.reason}<span class="muted">{` — ${a.halt.reason}`}</span>{/if}</li>
      {/each}
    </ul>
    {#if step === 'resume'}
      <p class="small">Resume every agent? Halted agents start their due tasks and read their mail again.</p>
      <div class="row">
        <button class="primary grow" disabled={busy} onclick={() => send('resume')}>
          {busy ? 'Resuming…' : 'Yes, resume all'}
        </button>
        <button class="ghost" disabled={busy} onclick={reset}>Cancel</button>
      </div>
    {/if}
  </div>
{/if}

{#if step === 'idle' || step === 'resume'}
  <button class="stop" onclick={() => (step = 'reason')} disabled={step === 'resume'}>
    Stop all
  </button>
{:else if step === 'reason'}
  <div class="card stack stopcard">
    <label for="halt-reason"><strong>Stop all {count} agents</strong></label>
    <textarea
      id="halt-reason"
      rows="2"
      maxlength="2000"
      placeholder="Why? (required, goes to Wald's decision log)"
      bind:value={reason}
    ></textarea>
    <div class="row">
      <button class="danger grow" disabled={!reason.trim()} onclick={() => (step = 'confirm')}>
        Next
      </button>
      <button class="ghost" onclick={reset}>Cancel</button>
    </div>
  </div>
{:else if step === 'confirm'}
  <div class="card stack stopcard">
    <strong>Really stop the whole pack?</strong>
    <p class="small">
      Every run in flight is interrupted on all {count} agents and nothing new starts until
      you resume. Agents on an older egirl can't be halted and will say so.
    </p>
    <p class="small muted reason">Reason: {reason}</p>
    <div class="row">
      <button class="stop grow" disabled={busy} onclick={() => send('halt')}>
        {busy ? 'Stopping…' : 'Stop all now'}
      </button>
      <button class="ghost" disabled={busy} onclick={() => (step = 'reason')}>
        Back
      </button>
    </div>
  </div>
{/if}

{#if error}<div class="card error-text small">Couldn't send: {error}</div>{/if}
{#if result}<HaltResults res={result} onDismiss={() => (result = null)} />{/if}

<style>
  .stop {
    width: 100%;
    background: var(--danger);
    border-color: var(--danger);
    color: #fff;
    font-weight: 700;
    letter-spacing: 0.02em;
    min-height: 52px;
  }
  .stopcard {
    border-color: color-mix(in srgb, var(--danger) 55%, var(--border));
    gap: 0.6rem;
  }
  .banner {
    border-color: color-mix(in srgb, var(--danger) 55%, var(--border));
    background: color-mix(in srgb, var(--danger) 10%, var(--surface));
    gap: 0.5rem;
  }
  ul {
    margin: 0;
    padding-left: 1.1rem;
  }
  p {
    margin: 0;
  }
  .reason {
    overflow-wrap: anywhere;
  }
</style>

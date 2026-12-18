<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import {
    cancelUpdate,
    duration,
    getUpdate,
    type InstallSummary,
    installTone,
    shortCommit,
    startUpdate,
    UPDATE_STATE_LABEL,
    type UpdateJob,
    updateStateTone,
  } from '../lib/api'

  let { onDone }: { onDone: () => void } = $props()

  const POLL_MS = 3000

  let installs = $state<InstallSummary[]>([])
  let job = $state<UpdateJob | null>(null)
  let confirming = $state(false)
  let busy = $state(false)
  let error = $state<string | null>(null)
  let dismissed = $state<string | null>(null)
  let now = $state(Date.now())
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  const running = $derived(job?.status === 'running')
  const refs = $derived([...new Set(installs.map((i) => i.ref))])
  const agentCount = $derived(installs.reduce((n, i) => n + i.agents.length, 0))
  const showJob = $derived(job !== null && (running || dismissed !== job.id))

  async function load() {
    clearTimeout(timer)
    try {
      const view = await getUpdate()
      const wasRunning = job?.status === 'running'
      installs = view.installs
      job = view.job
      now = Date.now()
      error = null
      // Refresh the tiles as agents come back, and once more when the run ends.
      if (wasRunning) onDone()
    } catch (err) {
      error = (err as Error).message
    } finally {
      if (!stopped && job?.status === 'running' && document.visibilityState === 'visible') {
        timer = setTimeout(load, POLL_MS)
      }
    }
  }

  function onVisibility() {
    if (document.visibilityState === 'visible') load()
    else clearTimeout(timer)
  }

  onMount(() => {
    load()
    document.addEventListener('visibilitychange', onVisibility)
  })
  onDestroy(() => {
    stopped = true
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', onVisibility)
  })

  async function start() {
    busy = true
    error = null
    try {
      job = (await startUpdate()).job
      confirming = false
      load()
    } catch (err) {
      error = (err as Error).message
      load()
    } finally {
      busy = false
    }
  }

  async function cancel() {
    busy = true
    error = null
    try {
      job = (await cancelUpdate()).job
    } catch (err) {
      error = (err as Error).message
    } finally {
      busy = false
      load()
    }
  }

  const STATUS_TEXT: Record<UpdateJob['status'], string> = {
    running: 'Updating…',
    succeeded: 'Update finished',
    partial: 'Update finished, with problems',
    stopped: 'Update stopped',
    cancelled: 'Update cancelled',
  }
</script>

{#if installs.length}
  {#if !confirming}
    <button class="update" onclick={() => (confirming = true)} disabled={running || busy}>
      {running ? 'Update running…' : 'Update all'}
    </button>
  {:else}
    <div class="card stack confirm">
      <strong>Update {agentCount} agent{agentCount === 1 ? '' : 's'}?</strong>
      <p class="small">
        Pull {refs.join(', ')}, typecheck, then restart each agent once it's idle, one at a time.
        Nothing running is interrupted. If the typecheck fails, that checkout is rolled back and
        its agents are left alone. If an agent doesn't come back, the update stops there.
      </p>
      <ul class="small muted">
        {#each installs as i (i.name)}
          <li>
            <strong>{i.name}</strong> ({i.host}) → {i.ref}: {i.agents.join(', ')}
          </li>
        {/each}
      </ul>
      <div class="row">
        <button class="primary grow" disabled={busy} onclick={start}>
          {busy ? 'Starting…' : 'Yes, update'}
        </button>
        <button class="ghost" disabled={busy} onclick={() => (confirming = false)}>Cancel</button>
      </div>
    </div>
  {/if}
{/if}

{#if error}<div class="card error-text small">Update: {error}</div>{/if}

{#if job && showJob}
  <div class="card stack progress" role="status" aria-live="polite">
    <div class="row">
      <strong class="grow">{STATUS_TEXT[job.status]}</strong>
      <span class="small muted">{duration(job.started_at, job.ended_at, now)}</span>
      {#if running}
        <button class="ghost small" disabled={busy || job.cancel_requested} onclick={cancel}>
          {job.cancel_requested ? 'Cancelling…' : 'Cancel'}
        </button>
      {:else}
        <button class="ghost small" onclick={() => (dismissed = job?.id ?? null)}>Dismiss</button>
      {/if}
    </div>
    {#if job.stopped_reason}<p class="small reason" class:error-text={job.status === 'stopped'}>{job.stopped_reason}</p>{/if}

    {#each job.installs as i (i.name)}
      <div class="install stack">
        <div class="row wrap">
          <strong class="grow">{i.name}</strong>
          <span class="small muted">{i.host}</span>
          <span class="pill {installTone(i.status)}">{i.status.replace('_', ' ')}</span>
        </div>
        {#if i.old_commit}
          <p class="small mono">
            {shortCommit(i.old_commit)}{#if i.new_commit && i.new_commit !== i.old_commit} → {shortCommit(i.new_commit)}{/if}
            <span class="muted">({i.ref})</span>
          </p>
        {/if}
        {#if i.detail}<p class="small reason">{i.detail}</p>{/if}
        <ul>
          {#each i.agents as a (a.agent)}
            <li>
              <span class="name">{a.agent_name}</span>
              <span class="pill {updateStateTone(a.state)}">
                {a.state === 'waiting' && job.status !== 'running' ? 'untouched' : UPDATE_STATE_LABEL[a.state]}
              </span>
              {#if a.started_at}<span class="small muted">{duration(a.started_at, a.ended_at, now)}</span>{/if}
              {#if a.detail}<span class="small muted reason">{a.detail}</span>{/if}
            </li>
          {/each}
        </ul>
        {#if i.log.length}
          <details>
            <summary class="small muted">Log ({i.log.length} lines)</summary>
            <pre class="log">{i.log.map((l) => l.text).join('\n')}</pre>
          </details>
        {/if}
      </div>
    {/each}

    {#if !running}
      {#if job.wald.end?.logged}
        <p class="small muted">Logged to Wald's decision log.</p>
      {:else if job.wald.end}
        <p class="small error-text">Not logged to Wald: {job.wald.end.log_error}</p>
      {/if}
    {/if}
    {#if running}
      <p class="small muted">
        Rudel keeps this run in memory: if Rudel restarts, the progress view is lost (agents
        already draining still restart on their own).
      </p>
    {/if}
  </div>
{/if}

<style>
  .update {
    width: 100%;
    min-height: 48px;
    font-weight: 600;
    border-color: color-mix(in srgb, var(--accent) 60%, var(--border));
    color: var(--accent-strong);
  }
  .confirm,
  .progress {
    border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
    gap: 0.6rem;
  }
  .install {
    border-top: 1px solid var(--border);
    padding-top: 0.6rem;
    gap: 0.35rem;
  }
  .wrap {
    flex-wrap: wrap;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .confirm ul {
    list-style: disc;
    padding-left: 1.1rem;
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
  p {
    margin: 0;
  }
  .reason {
    overflow-wrap: anywhere;
  }
  .mono,
  .log {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .log {
    margin: 0.4rem 0 0;
    font-size: 0.75rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 16rem;
    overflow: auto;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.5rem;
  }
</style>

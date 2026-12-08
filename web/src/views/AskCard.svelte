<script lang="ts">
  import { type Ask, askPath, postJson, timeAgo } from '../lib/api'
  import { href } from '../lib/router.svelte'
  import Markdown from './Markdown.svelte'

  let { ask, onSettled }: { ask: Ask; onSettled: () => void } = $props()

  let reply = $state('')
  let busy = $state(false)
  let error = $state<string | null>(null)

  const kind = $derived(ask.kind ?? 'ask')
  const isPermission = $derived(kind === 'permission')
  // Permission requests only take allow/deny; notices only dismiss.
  const freeText = $derived(kind !== 'permission' && kind !== 'notice')
  const canDismiss = $derived(kind !== 'task_input')
  const answers = $derived(
    Array.isArray(ask.answers) ? ask.answers.filter((a) => typeof a === 'string') : [],
  )
  const kindLabel: Record<string, string> = {
    ask: 'question',
    permission: 'approval',
    task_input: 'task waiting',
    notice: 'notice',
    suggestion: 'suggestion',
  }

  async function send(text: string) {
    if (!text.trim()) return
    busy = true
    error = null
    try {
      await postJson(askPath(ask.agent, ask.id, 'reply'), { reply: text })
      onSettled()
    } catch (err) {
      error = (err as Error).message
    } finally {
      busy = false
    }
  }

  async function dismiss() {
    busy = true
    error = null
    try {
      const res = await postJson<{ ok?: boolean }>(askPath(ask.agent, ask.id, 'dismiss'), {})
      if (res.ok === false) error = 'Already gone.'
      onSettled()
    } catch (err) {
      error = (err as Error).message
    } finally {
      busy = false
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(reply)
  }
</script>

<article class="card stack ask" class:permission={isPermission}>
  <div class="row head">
    <strong class="who">{ask.agent_name}</strong>
    <span class="pill" class:warn={isPermission} class:accent={!isPermission}>
      {kindLabel[kind] ?? kind}
    </span>
    <span class="grow"></span>
    <span class="muted small">{timeAgo(ask.asked_at)}</span>
  </div>

  {#if ask.question}
    <div class="question"><Markdown text={ask.question} /></div>
  {/if}

  <div class="context small muted">
    {#if ask.asker}<span>by {ask.asker}</span>{/if}
    {#if ask.task}<span>task {ask.task.name}</span>{/if}
    {#if ask.session_id}
      <a href={href({ name: 'chat', slug: ask.agent, session: ask.session_id })}>open session</a>
    {/if}
  </div>

  {#if ask.permission}
    <dl class="perm small">
      {#if ask.permission.tool}<dt>Tool</dt><dd>{ask.permission.backend ?? ''} {ask.permission.tool}</dd>{/if}
      {#if ask.permission.command}<dt>Command</dt><dd><code>{ask.permission.command}</code></dd>{/if}
      {#if ask.permission.reason}<dt>Why</dt><dd>{ask.permission.reason}</dd>{/if}
      {#if ask.permission.supervisor_reason}
        <dt>Escalated</dt><dd>{ask.permission.supervisor_reason}</dd>
      {/if}
      {#if ask.permission.working_dir}<dt>In</dt><dd><code>{ask.permission.working_dir}</code></dd>{/if}
    </dl>
  {/if}

  {#if answers.length}
    <div class="answers">
      {#each answers as a (a)}
        <button
          class:primary={a === 'allow' || !isPermission}
          class:danger={a === 'deny'}
          disabled={busy}
          onclick={() => send(a)}>{a}</button
        >
      {/each}
    </div>
  {/if}

  {#if freeText}
    <div class="reply row">
      <textarea
        class="grow"
        rows="1"
        placeholder="Reply…"
        bind:value={reply}
        onkeydown={onKey}
        disabled={busy}
      ></textarea>
      <button class="primary" disabled={busy || !reply.trim()} onclick={() => send(reply)}>Send</button>
    </div>
  {/if}

  <div class="row foot">
    {#if error}<span class="error-text small grow">{error}</span>{:else}<span class="grow"></span>{/if}
    {#if canDismiss}
      <button class="ghost small" disabled={busy} onclick={dismiss}>Dismiss</button>
    {/if}
  </div>
</article>

<style>
  .ask.permission {
    border-color: color-mix(in srgb, var(--warn) 35%, var(--border));
  }
  .head {
    gap: 0.5rem;
  }
  .who {
    font-size: 1.05rem;
  }
  .question {
    font-size: 1.02rem;
  }
  .context {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
  }
  .perm {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.2rem 0.75rem;
    margin: 0;
  }
  .perm dt {
    color: var(--muted);
  }
  .perm dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .answers {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .answers button {
    flex: 1;
    text-transform: capitalize;
  }
  .reply {
    align-items: stretch;
  }
  .foot {
    margin-top: -0.25rem;
  }
</style>

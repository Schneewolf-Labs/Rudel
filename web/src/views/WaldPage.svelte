<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { dropTitle, getJson, isoMs, type ResourceView, timeAgo, type WikiPage } from '../lib/api'
  import { href } from '../lib/router.svelte'
  import Markdown from './Markdown.svelte'

  let { kind, slug }: { kind: 'wiki' | 'resource'; slug: string } = $props()

  let page = $state<WikiPage | null>(null)
  let resource = $state<ResourceView | null>(null)
  let error = $state<string | null>(null)
  const ctrl = new AbortController()

  onMount(async () => {
    const path = kind === 'wiki' ? 'wiki' : 'resources'
    try {
      const res = await getJson<WikiPage | ResourceView>(
        `/api/lab/${path}/${encodeURIComponent(slug)}`,
        ctrl.signal,
      )
      if (kind === 'wiki') page = res as WikiPage
      else resource = res as ResourceView
    } catch (err) {
      if (!ctrl.signal.aborted) error = (err as Error).message
    }
  })
  onDestroy(() => ctrl.abort())

  function back(e: MouseEvent) {
    // Back to the search results this came from, when there is one.
    if (history.length > 1) {
      e.preventDefault()
      history.back()
    }
  }
</script>

<section class="stack">
  <div class="row">
    <a href={href({ name: 'lab', tab: 'search' })} class="back" aria-label="Back" onclick={back}>‹</a>
    <h2 class="grow">{page?.title ?? resource?.name ?? slug}</h2>
  </div>

  {#if error}<div class="card error-text small">{error}</div>{/if}
  {#if !page && !resource && !error}<p class="muted">Loading…</p>{/if}

  {#if page}
    <div class="pills">
      {#if page.space}<span class="pill accent">{page.space}</span>{/if}
      {#each page.tags as t (t)}<span class="pill">#{t}</span>{/each}
      {#if page.version}<span class="pill">v{page.version}</span>{/if}
      {#if page.updated_at}<span class="pill">{timeAgo(isoMs(page.updated_at))}</span>{/if}
    </div>
    <article class="card body"><Markdown text={dropTitle(page.content, page.title)} /></article>
  {/if}

  {#if resource}
    <div class="pills">
      {#if resource.kind}<span class="pill accent">{resource.kind}</span>{/if}
      {#if resource.status}<span class="pill" class:bad={resource.status !== 'active'}>{resource.status}</span>{/if}
      {#if resource.owner}<span class="pill">owner {resource.owner}</span>{/if}
      {#each resource.tags as t (t)}<span class="pill">#{t}</span>{/each}
    </div>
    <article class="card body">
      {#if resource.description}
        <Markdown text={resource.description} />
      {:else}
        <p class="muted">No description.</p>
      {/if}
    </article>
    {#if resource.docs_url}
      <a href={resource.docs_url} target="_blank" rel="noopener noreferrer">Docs ↗</a>
    {/if}
    <p class="small muted">Connection and credential details stay in Wald.</p>
  {/if}
</section>

<style>
  h2 {
    margin: 0;
    font-size: 1.2rem;
    overflow-wrap: anywhere;
  }
  .back {
    font-size: 1.8rem;
    line-height: 1;
    text-decoration: none;
    padding: 0 0.4rem 0.2rem 0;
    color: var(--muted);
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  .body {
    overflow-wrap: anywhere;
  }
  p {
    margin: 0;
  }
</style>

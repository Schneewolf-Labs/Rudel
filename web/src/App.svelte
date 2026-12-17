<script lang="ts">
  import { onMount } from 'svelte'
  import { checkSession, logout, setUnauthorizedHandler } from './lib/api'
  import { href, router } from './lib/router.svelte'
  import AgentView from './views/Agent.svelte'
  import Chat from './views/Chat.svelte'
  import Decisions from './views/Decisions.svelte'
  import Lab from './views/Lab.svelte'
  import Login from './views/Login.svelte'
  import Pack from './views/Pack.svelte'
  import WaldPage from './views/WaldPage.svelte'

  let authed = $state<boolean | null>(null)

  setUnauthorizedHandler(() => {
    authed = false
  })

  onMount(async () => {
    try {
      authed = await checkSession()
    } catch {
      authed = false
    }
  })

  async function signOut() {
    await logout()
    authed = false
  }

  const tab = $derived.by(() => {
    const n = router.route.name
    if (n === 'decisions') return 'decisions'
    if (n === 'lab' || n === 'wiki' || n === 'resource') return 'lab'
    return 'pack'
  })
</script>

{#if authed === null}
  <div class="splash"><img src="/icons/icon-192.png" alt="" width="96" height="96" /></div>
{:else if !authed}
  <Login onLogin={() => (authed = true)} />
{:else}
  <div class="shell">
    <header>
      <a class="brand" href="#/">
        <img src="/icons/favicon-48.png" alt="" width="28" height="28" />
        <span>Rudel</span>
      </a>
      <button class="ghost small" onclick={signOut}>Sign out</button>
    </header>

    <main>
      {#if router.route.name === 'decisions'}
        <Decisions />
      {:else if router.route.name === 'pack'}
        <Pack />
      {:else if router.route.name === 'agent'}
        {#key router.route.slug}
          <AgentView slug={router.route.slug} />
        {/key}
      {:else if router.route.name === 'chat'}
        {#key `${router.route.slug}/${router.route.session}`}
          <Chat slug={router.route.slug} sessionId={router.route.session} />
        {/key}
      {:else if router.route.name === 'lab'}
        <Lab tab={router.route.tab} arg={router.route.arg ?? null} />
      {:else if router.route.name === 'wiki' || router.route.name === 'resource'}
        {#key `${router.route.name}/${router.route.slug}`}
          <WaldPage kind={router.route.name} slug={router.route.slug} />
        {/key}
      {/if}
    </main>

    <nav>
      <a href={href({ name: 'decisions' })} class:active={tab === 'decisions'}>Decisions</a>
      <a href={href({ name: 'pack' })} class:active={tab === 'pack'}>Pack</a>
      <a href={href({ name: 'lab', tab: 'work' })} class:active={tab === 'lab'}>Lab</a>
    </nav>
  </div>
{/if}

<style>
  .splash {
    min-height: 100dvh;
    display: grid;
    place-items: center;
  }
  .shell {
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 10;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: calc(var(--safe-top) + 0.4rem) 0.9rem 0.4rem;
    background: color-mix(in srgb, var(--bg) 88%, transparent);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--text);
    text-decoration: none;
    font-weight: 700;
    letter-spacing: 0.02em;
  }
  main {
    flex: 1;
    width: 100%;
    max-width: 720px;
    margin: 0 auto;
    padding: 0.9rem 0.9rem calc(var(--safe-bottom) + 5rem);
  }
  nav {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    display: flex;
    background: color-mix(in srgb, var(--surface) 94%, transparent);
    backdrop-filter: blur(10px);
    border-top: 1px solid var(--border);
    padding-bottom: var(--safe-bottom);
    z-index: 10;
  }
  nav a {
    flex: 1;
    text-align: center;
    padding: 0.9rem 0;
    color: var(--muted);
    text-decoration: none;
    font-weight: 600;
  }
  nav a.active {
    color: var(--accent-strong);
    box-shadow: inset 0 2px 0 var(--accent);
  }
</style>

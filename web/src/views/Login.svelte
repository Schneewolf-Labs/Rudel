<script lang="ts">
  import { login } from '../lib/api'

  let { onLogin }: { onLogin: () => void } = $props()

  let password = $state('')
  let error = $state<string | null>(null)
  let busy = $state(false)

  async function submit(e: SubmitEvent) {
    e.preventDefault()
    if (!password) return
    busy = true
    error = null
    try {
      await login(password)
      password = ''
      onLogin()
    } catch (err) {
      error = (err as Error).message
    } finally {
      busy = false
    }
  }
</script>

<div class="login">
  <img src="/icons/icon-192.png" alt="Rudel" width="128" height="128" />
  <h1>Rudel</h1>
  <p class="muted">Run the pack.</p>
  <form onsubmit={submit} class="stack">
    <input
      type="password"
      autocomplete="current-password"
      placeholder="Lead password"
      bind:value={password}
      aria-label="Password"
    />
    <button class="primary" type="submit" disabled={busy || !password}>
      {busy ? 'Signing in…' : 'Sign in'}
    </button>
    {#if error}<p class="error-text small">{error}</p>{/if}
  </form>
</div>

<style>
  .login {
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 1.5rem;
    text-align: center;
  }
  h1 {
    margin: 0.5rem 0 0;
  }
  p {
    margin: 0.2rem 0 1.2rem;
  }
  form {
    width: 100%;
    max-width: 320px;
  }
</style>

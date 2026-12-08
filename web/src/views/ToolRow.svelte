<script lang="ts">
  import type { ToolCall } from '../lib/chat'

  let { tool }: { tool: ToolCall } = $props()

  /** One line that says what the call touches: a path, a command, or the start of the args. */
  function summary(args: string): string {
    try {
      const o = JSON.parse(args) as Record<string, unknown>
      for (const k of ['path', 'command', 'cmd', 'url', 'query', 'pattern', 'name']) {
        if (typeof o[k] === 'string') return o[k] as string
      }
    } catch {
      // not JSON
    }
    return args
  }

  const icon = $derived(tool.status === 'running' ? '◌' : tool.status === 'ok' ? '✓' : '✗')
</script>

<details class="tool small" class:failed={tool.status === 'failed'}>
  <summary>
    <span class="icon" class:spin={tool.status === 'running'}>{icon}</span>
    <span class="name">{tool.name}</span>
    <span class="arg muted">{summary(tool.args).slice(0, 120)}</span>
  </summary>
  {#if tool.args}<pre>{tool.args.slice(0, 4000)}</pre>{/if}
  {#if tool.output}<pre class="out">{tool.output.slice(0, 4000)}{tool.output.length > 4000 ? '\n…' : ''}</pre>{/if}
</details>

<style>
  .tool summary {
    display: flex;
    gap: 0.4rem;
    align-items: baseline;
    list-style: none;
    cursor: pointer;
    font-family: ui-monospace, Menlo, monospace;
    min-width: 0;
  }
  .tool summary::-webkit-details-marker {
    display: none;
  }
  .icon {
    color: var(--ok);
    flex: none;
  }
  .failed .icon {
    color: var(--danger);
  }
  .spin {
    color: var(--warn);
    display: inline-block;
    animation: spin 1.2s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .name {
    color: var(--accent-strong);
    flex: none;
  }
  .arg {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.5rem;
    margin: 0.3rem 0;
    max-height: 40vh;
    overflow-y: auto;
  }
</style>

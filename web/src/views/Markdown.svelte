<script lang="ts">
  import { renderMarkdown } from '../lib/markdown'

  let { text }: { text: string } = $props()

  // renderMarkdown escapes all input; only the tags it writes itself reach the DOM.
  const html = $derived(renderMarkdown(text))
</script>

<div class="md">{@html html}</div>

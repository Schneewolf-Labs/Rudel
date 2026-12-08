/**
 * A small, safe Markdown renderer for agent replies. Everything is HTML-escaped first and only
 * tags this file writes reach the page; raw HTML in the input is shown as text. Links keep
 * http(s) and mailto only, and open in a new tab without a referrer.
 *
 * Supports: fenced code, headings, bullet and numbered lists, blockquotes, horizontal rules,
 * paragraphs, and inline code, bold, italic, strikethrough and links.
 */

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const SAFE_URL = /^(https?:\/\/|mailto:)/i

/** Inline formatting on raw (unescaped) text. Returns HTML. */
export function renderInline(raw: string): string {
  // Pull code spans out first so nothing inside them is formatted.
  const codes: string[] = []
  let s = raw.replace(/`([^`\n]+)`/g, (_, code: string) => {
    codes.push(`<code>${escapeHtml(code)}</code>`)
    return `\uE000${codes.length - 1}\uE000`
  })
  // Links: [text](url). The URL is checked before escaping; the text is formatted recursively.
  const links: string[] = []
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, text: string, url: string) => {
    if (!SAFE_URL.test(url)) return m
    links.push(
      `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${renderInline(text)}</a>`,
    )
    return `\uE001${links.length - 1}\uE001`
  })
  s = escapeHtml(s)
  s = s
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  // Bare URLs become links too.
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)'"&])/g, (_, pre: string, url: string) => {
    return `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`
  })
  s = s.replace(/\uE001(\d+)\uE001/g, (_, i: string) => links[Number(i)] ?? '')
  s = s.replace(/\uE000(\d+)\uE000/g, (_, i: string) => codes[Number(i)] ?? '')
  return s
}

export function renderMarkdown(src: string): string {
  // Strip the placeholder characters renderInline uses, so input can't forge one.
  const lines = src
    .replace(/[\uE000\uE001]/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  const out: string[] = []
  let para: string[] = []

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(renderInline).join('<br>')}</p>`)
    para = []
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string

    const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line)
    if (fence) {
      flushPara()
      const close = fence[1] as string
      const body: string[] = []
      i++
      while (i < lines.length && !(lines[i] as string).trim().startsWith(close)) {
        body.push(lines[i] as string)
        i++
      }
      i++ // closing fence (or end of input while streaming)
      const lang = fence[2] ? ` data-lang="${escapeHtml(fence[2])}"` : ''
      out.push(`<pre${lang}><code>${escapeHtml(body.join('\n'))}</code></pre>`)
      continue
    }

    if (!line.trim()) {
      flushPara()
      i++
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      flushPara()
      // Headings in a chat bubble render small: h1–h6 map to h3–h6.
      const level = Math.min(6, (heading[1] as string).length + 2)
      out.push(
        `<h${level}>${renderInline((heading[2] as string).replace(/\s#+\s*$/, ''))}</h${level}>`,
      )
      i++
      continue
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara()
      out.push('<hr>')
      i++
      continue
    }

    if (/^\s*>/.test(line)) {
      flushPara()
      const quoted: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i] as string)) {
        quoted.push((lines[i] as string).replace(/^\s*>\s?/, ''))
        i++
      }
      out.push(`<blockquote>${renderMarkdown(quoted.join('\n'))}</blockquote>`)
      continue
    }

    const bullet = /^\s*[-*+]\s+/
    const numbered = /^\s*\d+[.)]\s+/
    if (bullet.test(line) || numbered.test(line)) {
      flushPara()
      const ordered = numbered.test(line)
      const marker = ordered ? numbered : bullet
      const itemsHtml: string[] = []
      while (i < lines.length && marker.test(lines[i] as string)) {
        let item = (lines[i] as string).replace(marker, '')
        i++
        // Indented continuation lines belong to the item.
        while (
          i < lines.length &&
          /^\s{2,}\S/.test(lines[i] as string) &&
          !bullet.test(lines[i] as string) &&
          !numbered.test(lines[i] as string)
        ) {
          item += ` ${(lines[i] as string).trim()}`
          i++
        }
        itemsHtml.push(`<li>${renderInline(item)}</li>`)
      }
      const tag = ordered ? 'ol' : 'ul'
      out.push(`<${tag}>${itemsHtml.join('')}</${tag}>`)
      continue
    }

    para.push(line)
    i++
  }
  flushPara()
  return out.join('\n')
}

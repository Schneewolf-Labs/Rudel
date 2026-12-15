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

function formatEmphasis(raw: string): string {
  return escapeHtml(raw)
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
}

/** Inline formatting on raw (unescaped) text. Returns HTML. */
export function renderInline(raw: string): string {
  // Strip private-use placeholders so callers passing raw text directly can't forge one.
  const codes: string[] = []
  let s = raw.replace(/[\uE000\uE001]/g, '').replace(/`([^`\n]+)`/g, (_, code: string) => {
    codes.push(`<code>${escapeHtml(code)}</code>`)
    return `\uE000${codes.length - 1}\uE000`
  })
  // Links: [text](url). URL is checked before escaping; label keeps code placeholders intact
  // and formats emphasis without allowing nested links.
  const links: string[] = []
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, text: string, url: string) => {
    if (!SAFE_URL.test(url) || /[\uE000\uE001]/.test(url)) return m
    links.push(
      `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${formatEmphasis(text)}</a>`,
    )
    return `\uE001${links.length - 1}\uE001`
  })
  s = formatEmphasis(s)
  // Bare URLs become links too.
  s = s.replace(
    /(^|[\s(])(https?:\/\/[^\s<\uE000\uE001]+[^\s<\uE000\uE001.,;:!?)'"&])/g,
    (_, pre: string, url: string) => {
      return `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`
    },
  )
  // Restore links before code spans so inline code inside link labels resolves cleanly.
  s = s.replace(/\uE001(\d+)\uE001/g, (_, i: string) => links[Number(i)] ?? '')
  s = s.replace(/\uE000(\d+)\uE000/g, (_, i: string) => codes[Number(i)] ?? '')
  return s
}

const MAX_QUOTE_DEPTH = 16

export function renderMarkdown(src: string, depth = 0): string {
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
      const inner =
        depth < MAX_QUOTE_DEPTH
          ? renderMarkdown(quoted.join('\n'), depth + 1)
          : `<p>${quoted.map(renderInline).join('<br>')}</p>`
      out.push(`<blockquote>${inner}</blockquote>`)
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

/**
 * Hash routes: `#/` decisions, `#/pack`, `#/agent/<slug>`, `#/agent/<slug>/<session id>`,
 * `#/lab[/work|decisions[/<id>]|search[/<query>]|traffic]`, `#/lab/wiki/<slug>`,
 * `#/lab/resource/<slug>`.
 * Hash routing keeps every URL the server sees as `/`, which the service worker caches.
 */

export type Route =
  | { name: 'decisions' }
  | { name: 'pack' }
  | { name: 'agent'; slug: string }
  | { name: 'chat'; slug: string; session: string }
  | { name: 'lab'; tab: LabTab; arg?: string }
  | { name: 'wiki'; slug: string }
  | { name: 'resource'; slug: string }

export const LAB_TABS = ['work', 'decisions', 'search', 'traffic'] as const
export type LabTab = (typeof LAB_TABS)[number]

export function parseHash(hash: string): Route {
  const parts = hash
    .replace(/^#\/?/, '')
    .split('/')
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p)
      } catch {
        return p
      }
    })
  if (parts[0] === 'pack') return { name: 'pack' }
  if (parts[0] === 'lab') {
    if (parts[1] === 'wiki' && parts[2]) return { name: 'wiki', slug: parts[2] }
    if (parts[1] === 'resource' && parts[2]) return { name: 'resource', slug: parts[2] }
    const tab = (LAB_TABS as readonly string[]).includes(parts[1] ?? '')
      ? (parts[1] as LabTab)
      : 'work'
    return parts[2] ? { name: 'lab', tab, arg: parts[2] } : { name: 'lab', tab }
  }
  if (parts[0] === 'agent' && parts[1]) {
    if (parts[2]) return { name: 'chat', slug: parts[1], session: parts[2] }
    return { name: 'agent', slug: parts[1] }
  }
  return { name: 'decisions' }
}

export function href(route: Route): string {
  switch (route.name) {
    case 'decisions':
      return '#/'
    case 'pack':
      return '#/pack'
    case 'agent':
      return `#/agent/${encodeURIComponent(route.slug)}`
    case 'chat':
      return `#/agent/${encodeURIComponent(route.slug)}/${encodeURIComponent(route.session)}`
    case 'lab':
      return `#/lab/${route.tab}${route.arg ? `/${encodeURIComponent(route.arg)}` : ''}`
    case 'wiki':
      return `#/lab/wiki/${encodeURIComponent(route.slug)}`
    case 'resource':
      return `#/lab/resource/${encodeURIComponent(route.slug)}`
  }
}

export const router = $state({ route: parseHash(location.hash) })

window.addEventListener('hashchange', () => {
  router.route = parseHash(location.hash)
})

export function go(route: Route): void {
  location.hash = href(route)
}

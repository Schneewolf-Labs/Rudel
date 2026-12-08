/**
 * Hash routes: `#/` decisions, `#/pack`, `#/agent/<slug>`, `#/agent/<slug>/<session id>`.
 * Hash routing keeps every URL the server sees as `/`, which the service worker caches.
 */

export type Route =
  | { name: 'decisions' }
  | { name: 'pack' }
  | { name: 'agent'; slug: string }
  | { name: 'chat'; slug: string; session: string }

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
  }
}

export const router = $state({ route: parseHash(location.hash) })

window.addEventListener('hashchange', () => {
  router.route = parseHash(location.hash)
})

export function go(route: Route): void {
  location.hash = href(route)
}

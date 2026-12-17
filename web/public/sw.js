// Rudel service worker: caches the app shell so the PWA opens offline and installs.
// It never caches /api or /auth: decisions, chats and agent state always come live.
const VERSION = 'rudel-shell-v1'
const SHELL = [
  '/',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

function isLive(url) {
  return (
    url.pathname === '/api' ||
    url.pathname.startsWith('/api/') ||
    url.pathname === '/auth' ||
    url.pathname.startsWith('/auth/')
  )
}

function cachePut(event, key, response) {
  event.waitUntil(caches.open(VERSION).then((c) => c.put(key, response)))
}

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)
  if (req.method !== 'GET' || url.origin !== self.location.origin || isLive(url)) return

  // Pages: network first, so a new build shows up; the cached shell when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) cachePut(event, '/', res.clone())
          return res
        })
        .catch(() => caches.match('/').then((hit) => hit || new Response('Offline', { status: 503 }))),
    )
    return
  }

  // Hashed build assets never change: cache first.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) cachePut(event, req, res.clone())
            return res
          }),
      ),
    )
    return
  }

  // Icons, manifest: stale while revalidate.
  event.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req)
        .then((res) => {
          if (res.ok) cachePut(event, req, res.clone())
          return res
        })
        .catch(() => hit || new Response('', { status: 504 }))
      return hit || net
    }),
  )
})

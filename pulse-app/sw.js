// SkillsAir Pulse service worker: offline shell and enrolment notifications.
const CACHE = 'pulse-v5'
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/badge-96.png', 'fonts/space-grotesk-latin-400-normal.woff2', 'fonts/space-grotesk-latin-500-normal.woff2', 'fonts/space-grotesk-latin-700-normal.woff2']

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

// The app shell: network first (so releases arrive straight away), cache when offline.
// API calls are never cached: the numbers must be live.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !url.pathname.startsWith('/pulse/')) return
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone()
          caches.open(CACHE).then((cache) => cache.put(event.request, copy))
        }
        return response
      })
      .catch(() => caches.match(event.request).then((hit) => hit || caches.match('index.html'))),
  )
})

self.addEventListener('push', (event) => {
  let data = {}
  try { data = event.data ? event.data.json() : {} } catch { data = { title: 'SkillsAir Pulse', body: event.data?.text() } }
  event.waitUntil(
    self.registration.showNotification(data.title || 'SkillsAir Pulse', {
      body: data.body || 'A new payment on SkillsAir.',
      icon: 'icons/icon-192.png',
      badge: 'icons/badge-96.png',
      // One notification per payment (a shared tag would replace the previous one on Android).
      tag: data.tag || `pulse-${Date.now()}`,
      renotify: true,
      timestamp: Date.now(),
      data: { url: data.url || '/pulse/' },
      vibrate: [80, 40, 80],
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = event.notification.data?.url || '/pulse/'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).pathname.startsWith('/pulse/'))
      return open ? open.focus() : self.clients.openWindow(target)
    }),
  )
})

// Android can replace a push registration. Register again with the same keys and tell any open
// Pulse window, which updates the server; otherwise Pulse fixes it the next time it opens.
self.addEventListener('pushsubscriptionchange', (event) => {
  const key = event.oldSubscription?.options?.applicationServerKey
  if (!key) return
  event.waitUntil(
    self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .then((windows) => windows.forEach((w) => w.postMessage({ type: 'pulse-resubscribed' })))
      .catch(() => {}),
  )
})

// Offline app shell: answer from cache at once, refresh the cache in the
// background, so the app opens instantly even with no signal in the shop.
// When the refresh brings a changed file, open pages are told ('update') and offer
// to reload; otherwise the new version shows up on the next launch. API calls are never cached.
const CACHE = 'grocery-duo';
const SHELL = ['/', '/app.js', '/style.css', '/manifest.json', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const old = hit?.clone(); // hit itself goes to the page
    const net = fetch(e.request).then(async res => {
      if (!res.ok) return res;
      const changed = old && !url.pathname.endsWith('.png') && await old.text() !== await res.clone().text();
      await c.put(e.request, res.clone());
      if (changed) for (const client of await self.clients.matchAll()) client.postMessage('update');
      return res;
    });
    return hit ? (net.catch(() => {}), hit) : net;
  }));
});

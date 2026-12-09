// Service worker of the packaged game. Two jobs: add the two headers SharedArrayBuffer needs (so any plain static host
// works), and keep the program files so the game also starts without a connection. Game data is not cached here: the page
// stores it itself (index.html, "packaged game").
'use strict';
const CACHE = 'dkrt-app';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function isolated(res) {
  if (!res || res.status === 0) return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  const data = url.pathname.includes('/data/') && url.pathname.endsWith('.pak');
  e.respondWith((async () => {
    // newest copy when there is a connection, the stored one when there is none
    try {
      const res = await fetch(req);
      if (res.ok && !data) (await caches.open(CACHE)).put(req, res.clone());
      return isolated(res);
    } catch (err) {
      const hit = await caches.match(req, { ignoreSearch: true });
      if (hit) return isolated(hit);
      throw err;
    }
  })());
});

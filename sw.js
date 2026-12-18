// CFB Hub service worker 0d2a15906a
const KEEP = "cfb-static-0d2a15906a";
self.addEventListener("install", e => { self.skipWaiting(); e.waitUntil(caches.open(KEEP).then(c => c.addAll(["./", "index.html", "manifest.webmanifest", "icons/icon-192.png"]))); });
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== KEEP).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (u.hostname === "raw.githubusercontent.com") return;
  const fresh = u.origin === location.origin && (u.pathname.endsWith("/") || u.pathname.endsWith(".html") || u.pathname.includes("/data/"));
  if (fresh) {
    e.respondWith(fetch(e.request, { cache: "no-cache" }).then(r => { if (r.ok && !u.pathname.includes("/data/")) { const c = r.clone(); caches.open(KEEP).then(k => k.put(e.request, c)); } return r; }).catch(() => caches.match(e.request, { ignoreSearch: true })));
    return;
  }
  e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => { if (r.ok && (u.origin === location.origin || u.hostname.endsWith("gstatic.com") || u.hostname.endsWith("googleapis.com"))) { const c = r.clone(); caches.open(KEEP).then(k => k.put(e.request, c)); } return r; })));
});

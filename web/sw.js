// Caches only the app shell so it opens instantly / offline. Financial data (/api) is never cached.
const VERSION = "__BUILD__";
const SHELL = ["/", "/app.js", "/app.css", "/manifest.webmanifest", "/icons/icon.svg"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/") || url.pathname.startsWith("/v1/")) return; // network only
  // Network first (so updates appear), cached shell as offline fallback.
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok && SHELL.includes(url.pathname)) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request).then((r) => r || caches.match("/"))));
});

// iPhone / browser notifications. Every push must show a notification (iOS revokes silent pushers).
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "Paisa Watch", {
    body: d.body || "", tag: d.tag || undefined, data: { url: typeof d.url === "string" && d.url.startsWith("#/") ? d.url : "#/" },
    icon: "/icons/icon-192.png", badge: "/icons/icon-192.png", silent: !d.loud, renotify: !!d.tag,
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const hash = e.notification.data?.url || "#/";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) => {
    const c = cs.find((x) => new URL(x.url).origin === self.location.origin);
    if (c) { c.postMessage({ type: "open", url: hash }); return c.focus(); }
    return self.clients.openWindow(`/${hash}`);
  }));
});

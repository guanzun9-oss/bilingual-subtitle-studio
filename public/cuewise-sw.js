// The offline shell includes only public, versioned assets and locale pages.
// Never intercept API, media, translation or cross-origin requests.
const shell = "cuewise-shell-v1";
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  const asset = url.pathname.startsWith("/_next/static/") ||
    ["/app192.png","/app512.png","/manifest.webmanifest","/favicon.svg"].includes(url.pathname);
  const page = request.mode === "navigate" && /^\/(?:[a-z]{2}(?:-[A-Z]{2})?)?$/.test(url.pathname);
  if (!asset && !page) return;
  event.respondWith((async()=>{
    const cache = await caches.open(shell);
    const hit = await cache.match(page ? url.pathname : request);
    if (asset && hit) return hit;
    try { return await fetch(request); }
    catch { return hit || Response.error(); }
  })());
});

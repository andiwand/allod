// The web app's service worker: makes it installable and lets its own files (code, styles,
// fonts, icons) load from the device, also offline. Your data never goes into its cache: every
// /api/ request goes to the server. Built with each release (see vite.config.ts), which fills
// in VERSION and SHELL; a new release replaces the old cache.

const VERSION = "__VERSION__";
const SHELL = __SHELL__;
const CACHE = `allod-${VERSION}`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith("allod-") && k !== CACHE).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  // The server's answers, files and thumbnails: always from the server, never kept here.
  if (url.pathname.startsWith("/api/") || url.pathname === "/healthz") return;
  if (request.mode === "navigate") {
    // The page itself: the server's newest, or (offline) the one kept here.
    event.respondWith(fetch(request).catch(() => caches.match("/", { cacheName: CACHE })));
    return;
  }
  event.respondWith(
    caches.match(request, { cacheName: CACHE }).then((hit) => hit ?? fetch(request)),
  );
});

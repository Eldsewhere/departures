// Service worker: makes the page installable and lets it open offline.
// - Live STCP times (api/departures): network only, never cached. Old times would mislead; offline, bus popovers
//   show STCP's planned timetable (data/stcp.json) instead. (Metro times come from data/metro.json the same way.)
// - The page's files and its data (data/*.json): network first, so changes show at once; the last copy is used
//   when offline.
// - Leaflet (unpkg.com): cache first, its version is pinned in the URL.
// - Map tiles and everything else: straight to the network.
const CACHE = "porto-departures-v3";
const SHELL = [
  "./", "index.html", "app.js", "timetable.js", "roads.js", "manifest.webmanifest", "data/stops.json", "data/metro.json", "data/stcp.json",
  "icon.svg", "icon-192.png", "icon-512.png", "apple-touch-icon.png",
];
const LEAFLET = [
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js",
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll([...SHELL, ...LEAFLET]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (url.pathname.includes("/api/departures")) return; // never from a cache
    // cache: "no-cache" asks the server every time, so the browser's own cache can't hand back an old file
    event.respondWith(
      fetch(req, { cache: "no-cache" })
        .then(res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then(c => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true })
          .then(hit => hit || (req.mode === "navigate" ? caches.match("index.html") : Response.error()))),
    );
    return;
  }

  if (url.hostname === "unpkg.com") {
    event.respondWith(caches.match(req).then(hit => hit || fetch(req)));
  }
});

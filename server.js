// Porto Departures: serves the map page (public/) and a small API.
//   GET /api/departures?stops=bus:AAL1,metro:5726>5713   next departures at many stops (lib/departures.js)
//   GET /api/departures?stop=bus:AAL1                    ...or at one
//   GET /api/stops                                       the stop list (public/data/stops.json)
// The same API runs on Vercel as api/departures.js.
// Run: npm start   (then open http://localhost:8787)
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, extname, dirname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { departures, corsHeaders } from "./lib/departures.js";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, "public");
const PORT = Number(process.env.PORT) || 8787;
const STOPS = join(PUBLIC, "data", "stops.json");
if (!existsSync(STOPS)) console.warn("public/data/stops.json missing: run npm run build");

// ---------- http ----------
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".webmanifest": "application/manifest+json" };

function send(res, status, body, type = "application/json; charset=utf-8", extra = {}, req = null) {
  let data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const headers = { "Content-Type": type, "Cache-Control": "no-store", ...extra };
  // gzip anything sizeable (the stop list is over 1 MB) when the browser accepts it
  if (req && /\bgzip\b/.test(req.headers["accept-encoding"] || "") && Buffer.byteLength(data) > 2048 && /json|html|javascript|css|svg/.test(type)) {
    data = gzipSync(data);
    headers["Content-Encoding"] = "gzip";
    headers.Vary = [res.getHeader("Vary"), "Accept-Encoding"].filter(Boolean).join(", ");
  }
  res.writeHead(status, headers);
  res.end(data);
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) {
    for (const [k, v] of Object.entries(corsHeaders(req.headers.origin))) res.setHeader(k, v);
    if (req.method === "OPTIONS") { res.writeHead(204, { "Access-Control-Allow-Methods": "GET" }); return res.end(); }
  }
  try {
    // the built stop list (the page itself loads data/stops.json)
    if (url.pathname === "/api/stops") {
      const stops = existsSync(STOPS) ? JSON.parse(readFileSync(STOPS, "utf8")).stops : [];
      return send(res, 200, stops || [], undefined, { "Cache-Control": "no-cache" }, req);
    }
    if (url.pathname === "/api/departures") {
      const { status, body } = await departures(url.searchParams);
      return send(res, status, body, undefined, {}, req);
    }
    // static files
    const path = normalize(join(PUBLIC, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname)));
    if (!path.startsWith(PUBLIC) || !existsSync(path) || !statSync(path).isFile()) return send(res, 404, "Not found", "text/plain");
    send(res, 200, readFileSync(path), TYPES[extname(path)] || "application/octet-stream", { "Cache-Control": "no-cache" }, req);
  } catch (e) {
    console.warn(req.url, e.message);
    send(res, e.status === 404 || e.status === 400 ? e.status : 502, { error: e.message });
  }
}).listen(PORT, () => console.log(`Porto Departures on http://localhost:${PORT}`));

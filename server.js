// Porto Departures: serves the map page (public/) and a small API.
//   GET /api/departures?stops=bus:AAL1,metro:5726>5713   next departures at many stops
//   GET /api/departures?stop=bus:AAL1                    ...or at one
//   GET /api/stops                                       the stop list (public/data/stops.json)
// The page needs this server only for STCP's live times: stcp.pt allows no other web page to read them (no CORS).
// Metro, CP and UNIR it works out itself from public/data with public/timetable.js, the same code used here.
// Run: npm start   (then open http://localhost:8787)
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, extname, dirname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import "./public/timetable.js"; // sets globalThis.Timetable
const T = globalThis.Timetable;

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, "public");
const PORT = Number(process.env.PORT) || 8787;
const UA = { "User-Agent": "porto-departures/1.0", Accept: "application/json" };
const STCP = "https://stcp.pt/api/stops";

const DATA = join(PUBLIC, "data");
const readJson = f => (existsSync(join(DATA, f)) ? JSON.parse(readFileSync(join(DATA, f), "utf8")) : null);
const metro = readJson("metro.json");
const cp = readJson("cp.json");
const unir = readJson("unir.json");
for (const [f, d] of [["metro.json", metro], ["cp.json", cp], ["unir.json", unir], ["stops.json", existsSync(join(DATA, "stops.json"))]])
  if (!d) console.warn(`public/data/${f} missing: run npm run build`);

// ---------- small helpers ----------
const cache = new Map();
async function cached(key, ttlMs, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}

// at most 4 requests to stcp.pt at a time
let active = 0;
const queue = [];
async function limited(fn) {
  if (active >= 4) await new Promise(r => queue.push(r));
  active++;
  try { return await fn(); } finally { active--; queue.shift()?.(); }
}

async function getJson(url) {
  const r = await limited(() => fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) }));
  if (!r.ok) throw Object.assign(new Error(`${new URL(url).host} answered ${r.status}`), { status: r.status });
  return r.json();
}

// ---------- departures (the timetable work is in public/timetable.js) ----------
async function busDepartures(code) {
  const j = await cached("rt:" + code, 20e3, () => getJson(`${STCP}/${encodeURIComponent(code)}/realtime`));
  return T.busDepartures(j);
}

// one stop's departures, "mode:id"
async function departuresFor(stop) {
  const [mode, id] = stop.split(/:(.*)/s);
  if (!id) throw Object.assign(new Error("stop=mode:id is required"), { status: 400 });
  const body = mode === "bus" ? await busDepartures(id)
    : mode === "metro" ? T.metroDepartures(metro, id)
    : mode === "train" ? T.trainDepartures(cp, id)
    : mode === "unir" ? T.unirDepartures(unir, id) : null;
  if (!body) throw Object.assign(new Error("Unknown mode"), { status: 400 });
  return { stop, fetched: new Date().toISOString(), ...body };
}

// ---------- http ----------
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".webmanifest": "application/manifest+json" };

function send(res, status, body, type = "application/json; charset=utf-8", extra = {}, req = null) {
  let data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const headers = { "Content-Type": type, "Cache-Control": "no-store", ...extra };
  // gzip anything sizeable (the stop list is over 1 MB) when the browser accepts it
  if (req && /\bgzip\b/.test(req.headers["accept-encoding"] || "") && Buffer.byteLength(data) > 2048 && /json|html|javascript|css|svg/.test(type)) {
    data = gzipSync(data);
    headers["Content-Encoding"] = "gzip";
    headers.Vary = "Accept-Encoding";
  }
  res.writeHead(status, headers);
  res.end(data);
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    // the built stop list (the page itself loads data/stops.json)
    if (url.pathname === "/api/stops") return send(res, 200, readJson("stops.json")?.stops || [], undefined, { "Cache-Control": "no-cache" }, req);
    if (url.pathname === "/api/departures") {
      // many stops in one request: ?stops=bus:AAL1,metro:5726>5699 -> { results: { "bus:AAL1": {...} | { error } } }
      const many = url.searchParams.get("stops");
      if (many != null) {
        const ids = [...new Set(many.split(",").map(s => s.trim()).filter(Boolean))].slice(0, 60);
        const results = {};
        await Promise.all(ids.map(async stop => {
          try { results[stop] = await departuresFor(stop); }
          catch (e) { results[stop] = { error: e.message, status: e.status === 404 ? 404 : 502 }; }
        }));
        return send(res, 200, { results }, undefined, {}, req);
      }
      return send(res, 200, await departuresFor(url.searchParams.get("stop") || ""));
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

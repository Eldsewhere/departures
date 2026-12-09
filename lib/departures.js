// The departures API, shared by server.js (local) and api/departures.js (Vercel):
//   GET /api/departures?stops=bus:AAL1,metro:5726>5713   next departures at many stops
//   GET /api/departures?stop=bus:AAL1                    ...or at one
// The page needs it only for STCP's live times: stcp.pt allows no other web page to read them (no CORS).
// Metro, CP and UNIR the page works out itself (public/timetable.js); they're answered here too, from public/data.
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import "../public/timetable.js"; // sets globalThis.Timetable
const T = globalThis.Timetable;

const DATA = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "data");
const UA = { "User-Agent": "porto-departures/1.0", Accept: "application/json" };
const STCP = "https://stcp.pt/api/stops";

// Other sites whose pages may read the API (CORS), e.g. the copy on GitHub Pages. Comma-separated; "*" for any.
const ORIGINS = (process.env.ALLOWED_ORIGINS ?? "https://eldsewhere.github.io").split(",").map(s => s.trim()).filter(Boolean);
export function corsHeaders(origin) {
  if (!origin) return {};
  if (ORIGINS.includes("*")) return { "Access-Control-Allow-Origin": "*" };
  return ORIGINS.includes(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {};
}

// timetable files, read the first time a mode is asked for (a Vercel function then needs only the ones it uses)
const files = { metro: "metro.json", train: "cp.json", unir: "unir.json" };
const loaded = {};
export function data(mode) {
  if (!(mode in loaded)) {
    const f = join(DATA, files[mode]);
    loaded[mode] = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
    if (!loaded[mode]) console.warn(`public/data/${files[mode]} missing: run npm run build`);
  }
  return loaded[mode];
}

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
    : mode === "metro" ? T.metroDepartures(data("metro"), id)
    : mode === "train" ? T.trainDepartures(data("train"), id)
    : mode === "unir" ? T.unirDepartures(data("unir"), id) : null;
  if (!body) throw Object.assign(new Error("Unknown mode"), { status: 400 });
  return { stop, fetched: new Date().toISOString(), ...body };
}

/** The answer to /api/departures for these query parameters: { status, body }. */
export async function departures(searchParams) {
  try {
    // many stops in one request: ?stops=bus:AAL1,metro:5726>5699 -> { results: { "bus:AAL1": {...} | { error } } }
    const many = searchParams.get("stops");
    if (many != null) {
      const ids = [...new Set(many.split(",").map(s => s.trim()).filter(Boolean))].slice(0, 60);
      const results = {};
      await Promise.all(ids.map(async stop => {
        try { results[stop] = await departuresFor(stop); }
        catch (e) { results[stop] = { error: e.message, status: e.status === 404 ? 404 : 502 }; }
      }));
      return { status: 200, body: { results } };
    }
    return { status: 200, body: await departuresFor(searchParams.get("stop") || "") };
  } catch (e) {
    console.warn("departures:", e.message);
    return { status: e.status === 404 || e.status === 400 ? e.status : 502, body: { error: e.message } };
  }
}

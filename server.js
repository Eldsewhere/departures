// Porto Departures: serves the map page and a small API.
//   GET /api/stops                    every bus, metro and train stop
//   GET /api/departures?stop=bus:AAL1 next departures at one stop
// STCP (bus) times are live, from stcp.pt, which a browser page cannot call itself (no CORS).
// Metro times and CP urban train times are planned timetables (GTFS): neither publishes open live data.
// Run: npm start   (then open http://localhost:8787)
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, extname, dirname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, "public");
const PORT = Number(process.env.PORT) || 8787;
const UA = { "User-Agent": "porto-departures/1.0", Accept: "application/json" };
const STCP = "https://stcp.pt/api/stops";
const TZ = "Europe/Lisbon";

const readJson = f => (existsSync(join(ROOT, "data", f)) ? JSON.parse(readFileSync(join(ROOT, "data", f), "utf8")) : null);
const metro = readJson("metro.json");
const cp = readJson("cp.json");
const unir = readJson("unir.json");
if (!metro) console.warn("data/metro.json missing: run npm run build");
if (!cp) console.warn("data/cp.json missing: run npm run build");
if (!unir) console.warn("data/unir.json missing: run npm run build");
const unirById = new Map((unir?.stops || []).map(s => [s.id, s]));
// UNIR's six territorial lots (UT1-UT6): one colour each, chosen here
const UT_COLORS = { UT1: "#0d9488", UT2: "#7c3aed", UT3: "#2563eb", UT4: "#db2777", UT5: "#ca8a04", UT6: "#ea580c" };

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

const hhmm = d => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);

// Lisbon wall clock: date, weekday (0 = Monday) and seconds since midnight
function lisbonNow(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
    .formatToParts(d).map(x => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, dow: (new Date(date + "T12:00:00Z").getUTCDay() + 6) % 7, secs: +p.hour * 3600 + +p.minute * 60 + +p.second };
}

// Portuguese public holidays, plus São João (Porto's municipal holiday): the Metro runs its Sunday timetable
function isHoliday(date) {
  const [y, m, d] = date.split("-").map(Number);
  const md = `${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  if (["01-01", "04-25", "05-01", "06-10", "06-24", "08-15", "10-05", "11-01", "12-01", "12-08", "12-25"].includes(md)) return true;
  // Easter (Gregorian computus): Good Friday and Corpus Christi
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, dd = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - dd - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, mm = Math.floor((a + 11 * h + 22 * l) / 451);
  const easter = Date.UTC(y, Math.floor((h + l - 7 * mm + 114) / 31) - 1, ((h + l - 7 * mm + 114) % 31) + 1);
  const t = Date.UTC(y, m - 1, d), day = 86400000;
  return t === easter - 2 * day || t === easter + 60 * day;
}

const dayIndex = (date, dow) => (isHoliday(date) ? 6 : dow);
const prevDate = date => new Date(Date.parse(date + "T12:00:00Z") - 86400000).toISOString().slice(0, 10);

// ---------- stops ----------
async function allStops() {
  return cached("stops", 24 * 3600e3, async () => {
    let bus = [];
    try {
      const j = await getJson(`${STCP}?limit=5000`);
      bus = j.results
        .filter(s => s.stop_id && s.stop_id !== "." && Number.isFinite(s.stop_lat) && Number.isFinite(s.stop_lon))
        .map(s => ({ id: "bus:" + s.stop_id, mode: "bus", code: s.stop_code || s.stop_id, name: s.stop_name, lat: s.stop_lat, lon: s.stop_lon }));
    } catch (e) {
      console.warn("STCP stop list failed:", e.message);
      cache.delete("stops");
    }
    // Metro: one stop per station and direction ("metro:5726>5725"), each with its own popover
    const m = (metro?.stops || []).flatMap(s => (METRO_DIRS.get(s.id) || []).map(d =>
      ({ id: `metro:${s.id}>${d.next}`, mode: "metro", station: "metro:" + s.id, name: s.name, compass: d.compass, dirShort: d.short, dir: d.label, lat: s.lat, lon: s.lon })));
    const t = (cp?.stops || []).map(s => ({ id: "train:" + s.id, mode: "train", name: s.name, lat: s.lat, lon: s.lon }));
    const u = (unir?.stops || []).map(s => ({ id: "unir:" + s.id, mode: "unir", name: s.name, lat: s.lat, lon: s.lon }));
    return [...bus, ...m, ...t, ...u];
  });
}

// ---------- departures ----------
async function busDepartures(code) {
  const j = await cached("rt:" + code, 20e3, () => getJson(`${STCP}/${encodeURIComponent(code)}/realtime`));
  if (j.error) throw Object.assign(new Error(j.error), { status: 404 });
  const now = Date.now();
  return {
    live: true,
    updated: j.last_updated,
    departures: (j.arrivals || []).map(a => {
      const est = new Date(a.estimated_arrival_time);
      const delay = Number(a.delay_minutes) || 0;
      // STCP gives the estimate and the delay; the timetable time is the difference.
      // A delay of exactly 0 is a timetable entry with no bus being tracked.
      const sched = a.scheduled_arrival_time ? new Date(a.scheduled_arrival_time) : new Date(est - delay * 60e3);
      return {
        line: a.route_short_name, color: a.route_color || "#555", text: a.route_text_color || "#fff",
        headsign: a.trip_headsign, scheduled: hhmm(sched), realtime: delay !== 0 ? hhmm(est) : null,
        delay: delay !== 0 ? Math.round(delay) : null, status: a.status,
        minutes: Math.max(0, Math.round((est - now) / 60e3)),
      };
    }),
  };
}

// Metro: split by direction, i.e. the station the train goes to next (one per platform),
// so at Trindade the westbound trunk, the eastbound trunk and line D's two platforms are apart
// a station's directions: the next stations its trains go to, each named after its destinations, most frequent first
const metroStop = id => (metro?.stops || []).find(s => s.id === id);
const metroByName = new Map((metro?.stops || []).map(s => [s.name, s]));
const dist = (a, b) => Math.hypot(a.lat - b.lat, (a.lon - b.lon) * Math.cos(a.lat * Math.PI / 180));
// "North", "East"... from a to b; with 8 points also "North-East" and the like
function compass(a, b, points) {
  const deg = (Math.atan2((b.lon - a.lon) * Math.cos(a.lat * Math.PI / 180), b.lat - a.lat) * 180 / Math.PI + 360) % 360;
  const names = points === 8 ? ["North", "North-East", "East", "South-East", "South", "South-West", "West", "North-West"] : ["North", "East", "South", "West"];
  return names[Math.round(deg / (360 / points)) % points];
}
const METRO_DIRS = new Map();
for (const [station, list] of Object.entries(metro?.deps || {})) {
  const byNext = new Map(), routesByNext = new Map();
  for (const [, route, hs, , next] of list) {
    if (!byNext.has(next)) { byNext.set(next, new Map()); routesByNext.set(next, new Set()); }
    const counts = byNext.get(next);
    counts.set(hs, (counts.get(hs) || 0) + 1);
    routesByNext.get(next).add(route);
  }
  const here = metroStop(station);
  const dirs = [...byNext.keys()].sort().map(next => {
    const dests = [...byNext.get(next)].sort((a, b) => b[1] - a[1]).map(([hs]) => metro.headsigns[hs]);
    // named after the nearest destination ("Senhora da Hora and others"); the compass point is towards it
    const known = dests.map(name => ({ name, s: metroByName.get(name) })).filter(d => d.s && here);
    known.sort((a, b) => dist(here, a.s) - dist(here, b.s));
    const lead = known[0]?.name || dests[0];
    const toward = known[0]?.s || metroStop(next);
    return {
      next,
      label: dests.join(" · "),
      short: dests.length > 1 ? `${lead} and others` : lead,
      compass: here && toward ? compass(here, toward, 4) : "",
      toward,
      routes: [...routesByNext.get(next)].sort().join(","),
    };
  });
  // The two opposite directions of the same lines (trunk line both ways, line D both ways) are named along their
  // own axis: East/West when the line runs mostly east-west through the station, else North/South. So Trindade
  // has West/East for the trunk line and North/South for line D.
  const paired = new Set();
  for (const a of dirs) {
    if (paired.has(a)) continue;
    const b = dirs.find(o => o !== a && !paired.has(o) && o.routes === a.routes);
    if (!b || !a.toward || !b.toward) continue;
    const dx = (b.toward.lon - a.toward.lon) * Math.cos(here.lat * Math.PI / 180), dy = b.toward.lat - a.toward.lat;
    if (Math.abs(dx) >= Math.abs(dy)) [a.compass, b.compass] = dx > 0 ? ["West", "East"] : ["East", "West"];
    else [a.compass, b.compass] = dy > 0 ? ["South", "North"] : ["North", "South"];
    paired.add(a); paired.add(b);
  }
  // Directions that go the same way are one platform (the line B express skips the next station, so it has its
  // own "next"): merge them into one popover, destinations combined, named after the nearest again
  const merged = [];
  for (const d of dirs) {
    const m = merged.find(o => o.compass && o.compass === d.compass);
    if (!m) { merged.push({ ...d, nexts: [d.next], dests: d.label.split(" · ") }); continue; }
    m.nexts.push(d.next);
    for (const x of d.label.split(" · ")) if (!m.dests.includes(x)) m.dests.push(x);
  }
  METRO_DIRS.set(station, merged.map(m => {
    const near = m.dests.map(name => ({ name, s: metroByName.get(name) })).filter(x => x.s && here)
      .sort((a, b) => dist(here, a.s) - dist(here, b.s))[0]?.name || m.dests[0];
    return { next: m.nexts.sort().join("+"), compass: m.compass, label: m.dests.join(" · "), short: m.dests.length > 1 ? `${near} and others` : near };
  }));
}

// one direction of a station ("5726>5725"): its next trains
function metroDirectionDepartures(station, next, n = 10) {
  const nexts = new Set(next.split("+")); // merged directions: "5713+5720"
  const all = metroDepartures(station, 1000);
  return { ...all, groups: undefined, departures: all.departures.filter(d => nexts.has(d.dir)).slice(0, n) };
}

function metroDepartures(id, perDir = 5) {
  const list = metro?.deps[id];
  if (!list) throw Object.assign(new Error("Unknown metro stop"), { status: 404 });
  const { date, dow, secs } = lisbonNow();
  const today = dayIndex(date, dow);
  const yd = prevDate(date);
  const yesterday = dayIndex(yd, (dow + 6) % 7);
  const out = [];
  for (const [t, route, hs, svc, next] of list) {
    const days = metro.services[svc];
    // trips from yesterday's timetable that run past midnight (times like 25:10)
    if (t >= 86400 && days[yesterday] && t - 86400 >= secs - 30) out.push([t - 86400, route, hs, next]);
    if (days[today] && t >= secs - 30) out.push([t, route, hs, next]);
  }
  out.sort((a, b) => a[0] - b[0]);
  const fmt = s => `${String(Math.floor(s / 3600) % 24).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}`;

  // directions in a fixed order (by next station), each named after the destinations of its coming trains
  const byDir = new Map();
  for (const d of out) {
    const key = d[3] || "";
    if (!byDir.has(key)) byDir.set(key, []);
    byDir.get(key).push(d);
  }
  const groups = [...byDir.keys()].sort().map(key => {
    const coming = byDir.get(key).slice(0, 12);
    const dests = [...new Set(coming.map(d => metro.headsigns[d[2]]))];
    return { key, label: dests.join(" · "), next: metro.names?.[key] || "" };
  });
  const departures = [];
  for (const g of groups)
    for (const [t, route, hs] of byDir.get(g.key).slice(0, perDir)) {
      const r = metro.routes[route] || { name: route, color: "#555", text: "#fff" };
      departures.push({ dir: g.key, line: r.name, color: r.color, text: r.text, headsign: metro.headsigns[hs], scheduled: fmt(t), realtime: null, delay: null, minutes: Math.max(0, Math.round((t - secs) / 60)) });
    }
  return {
    live: false,
    note: `Planned timetable (Metro do Porto GTFS, valid to ${metro.validTo.replace(/(\d{4})(\d\d)(\d\d)/, "$3/$2/$1")}). Metro publishes no open live data.`,
    groups,
    departures,
  };
}

// CP urban trains: the official timetable (GTFS), by exact date (CP lists its holiday changes)
function cpRuns(service, ymd, dow) {
  if (service.rem.includes(ymd)) return false;
  if (service.add.includes(ymd)) return true;
  return service.s <= ymd && ymd <= service.e && service.d[dow] === "1";
}
function trainDepartures(id, n = 10) {
  const list = cp?.deps[id];
  if (!list) throw Object.assign(new Error("Unknown train station"), { status: 404 });
  const { date, dow, secs } = lisbonNow();
  const today = date.replaceAll("-", "");
  const yd = prevDate(date).replaceAll("-", ""), ydow = (dow + 6) % 7;
  const out = [];
  for (const [t, li, hs, si, train] of list) {
    const svc = cp.services[si];
    if (t >= 86400 && t - 86400 >= secs - 30 && cpRuns(svc, yd, ydow)) out.push([t - 86400, li, hs, train]);
    if (t >= secs - 30 && cpRuns(svc, today, dow)) out.push([t, li, hs, train]);
  }
  out.sort((a, b) => a[0] - b[0]);
  const fmt = s => `${String(Math.floor(s / 3600) % 24).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}`;
  return {
    live: false,
    note: "CP urban trains: planned timetable (CP's official GTFS). CP publishes no open live data, so delays aren't shown.",
    departures: out.slice(0, n).map(([t, li, hs, train]) => {
      const l = cp.lines[li];
      return { line: l.name, color: l.color, text: l.text, headsign: cp.headsigns[hs], train, scheduled: fmt(t), realtime: null, delay: null, minutes: Math.max(0, Math.round((t - secs) / 60)) };
    }),
  };
}

// UNIR: no timetable is published, so a stop lists the lines that call there
function unirDepartures(id) {
  const s = unirById.get(id);
  if (!s) throw Object.assign(new Error("Unknown UNIR stop"), { status: 404 });
  return {
    live: false,
    place: s.place,
    note: "UNIR (TMP) publishes no open timetable, so only the lines are shown. Stops from AMP's map server.",
    link: "https://www.unirmobilidade.pt/",
    lines: s.lines.map(code => {
      const l = unir.lines[code] || {};
      return { line: code, name: l.name || "", ut: l.ut || "", color: UT_COLORS[l.ut] || "#64748b", text: "#fff" };
    }),
    departures: [],
  };
}

// one stop's departures, "mode:id"
async function departuresFor(stop) {
  const [mode, id] = stop.split(/:(.*)/s);
  if (!id) throw Object.assign(new Error("stop=mode:id is required"), { status: 400 });
  const body = mode === "bus" ? await busDepartures(id)
    : mode === "metro" ? (id.includes(">") ? metroDirectionDepartures(...id.split(">")) : metroDepartures(id))
    : mode === "train" ? trainDepartures(id)
    : mode === "unir" ? unirDepartures(id) : null;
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
    // no-cache: a rebuilt stop list (new modes, new stops) shows on the next visit; gzipped it's small
    if (url.pathname === "/api/stops") return send(res, 200, await allStops(), undefined, { "Cache-Control": "no-cache" }, req);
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

// Builds the static data the server needs:
//   data/metro.json   Metro do Porto stops and planned departures, from the GTFS on Porto's open data portal
//   data/stcp.json    STCP planned bus timetable (the page's fallback when live times aren't reachable)
//   data/trains.json  CP train stations around Porto, from OpenStreetMap (kept as is if Overpass is down)
// Run: npm run build
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import "../public/timetable.js"; // sets globalThis.Timetable

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// the page reads these as static files (it needs no server: GitHub Pages works), and so does server.js
const DATA = join(ROOT, "public", "data");
mkdirSync(DATA, { recursive: true });
const UA = { "User-Agent": "porto-departures/1.0" };

const CKAN = "https://opendata.porto.digital/api/3/action/package_show?id=horarios-paragens-e-rotas-metro-porto";
// Porto area, south-west to north-east
const BBOX = "40.95,-8.80,41.45,-8.40";
const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];

// ---------- zip + csv ----------
function unzip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad zip directory");
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    files[name.split("/").pop()] = method === 8 ? inflateRawSync(raw) : raw;
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function csv(buf) {
  const text = buf.toString("utf8").replace(/^﻿/, "");
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const head = rows.shift().map(h => h.trim());
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? "").trim()])));
}

const secs = t => { const [h, m, s] = t.split(":").map(Number); return h * 3600 + m * 60 + (s || 0); };

// ---------- Metro ----------
async function buildMetro() {
  const pkg = await (await fetch(CKAN, { headers: UA })).json();
  const zips = pkg.result.resources
    .filter(r => /\.zip$/i.test(r.url) && /gtfs/i.test(r.url))
    .sort((a, b) => (b.last_modified || b.created || "").localeCompare(a.last_modified || a.created || ""));
  let files, url;
  for (const z of zips) {
    try {
      files = unzip(Buffer.from(await (await fetch(z.url, { headers: UA })).arrayBuffer()));
      if (!files["stop_times.txt"]) throw new Error("no stop_times.txt");
      url = z.url;
      break;
    } catch (e) {
      console.warn(`skipping ${z.url}: ${e.message}`);
    }
  }
  if (!url) throw new Error("no usable Metro GTFS on the portal");
  console.log("Metro GTFS:", url);

  const routes = {};
  for (const r of csv(files["routes.txt"]))
    routes[r.route_id] = { name: r.route_short_name || r.route_id, color: "#" + (r.route_color || "777777"), text: "#" + (r.route_text_color || "FFFFFF") };

  // weekdays each service runs on, Monday first; holidays use the Sunday services
  const services = {};
  let validTo = "";
  for (const c of csv(files["calendar.txt"])) {
    services[c.service_id] = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map(d => c[d] === "1");
    if (c.end_date > validTo) validTo = c.end_date;
  }

  const trips = {};
  for (const t of csv(files["trips.txt"])) trips[t.trip_id] = t;

  // each trip's calls in order: the last is an arrival, not a departure; the next one tells the direction (platform)
  const byTrip = {};
  for (const st of csv(files["stop_times.txt"])) (byTrip[st.trip_id] ||= []).push(st);

  const headsigns = [], hsIndex = {};
  const hs = h => (h in hsIndex ? hsIndex[h] : (hsIndex[h] = headsigns.push(h) - 1));
  const svcList = Object.keys(services), svcIndex = Object.fromEntries(svcList.map((s, i) => [s, i]));
  const deps = {};
  for (const [tripId, sts] of Object.entries(byTrip)) {
    const trip = trips[tripId];
    if (!trip || !(trip.service_id in svcIndex)) continue;
    sts.sort((a, b) => a.stop_sequence - b.stop_sequence);
    sts.forEach((st, i) => {
      if (i === sts.length - 1 || st.pickup_type === "1") return;
      // [time, line, headsign, service, next station]
      (deps[st.stop_id] ||= []).push([secs(st.departure_time || st.arrival_time), trip.route_id, hs(st.stop_headsign || trip.trip_headsign), svcIndex[trip.service_id], sts[i + 1].stop_id]);
    });
  }
  for (const k in deps) deps[k].sort((a, b) => a[0] - b[0]);

  const allStops = csv(files["stops.txt"]);
  const names = Object.fromEntries(allStops.map(s => [s.stop_id, s.stop_name]));
  const stops = allStops
    .filter(s => deps[s.stop_id])
    .map(s => ({ id: s.stop_id, name: s.stop_name, lat: +s.stop_lat, lon: +s.stop_lon }));

  const out = { source: url, built: new Date().toISOString(), validTo, routes, services: svcList.map(s => services[s]), headsigns, names, stops, deps };
  writeFileSync(join(DATA, "metro.json"), JSON.stringify(out));
  console.log(`metro.json: ${stops.length} stations, ${Object.values(deps).reduce((n, d) => n + d.length, 0)} departures, timetable ends ${validTo}`);
}

// ---------- STCP planned timetable ----------
// The page's fallback for bus stops when there is no server for live times (GitHub Pages, or stcp.pt down).
// STCP's feed lists each day by date for about a month, so it goes out of date: it is kept by day type instead
// (weekday, Saturday, Sunday/holiday), taking for each the version that runs on the latest date in the feed.
// deps[stop] = [[line, headsign, day type, first minute, gap, gap, ...], ...] (minutes since midnight, may pass 1440)
const STCP_CKAN = "https://opendata.porto.digital/api/3/action/package_show?id=horarios-paragens-e-rotas-stcp";
async function buildStcp() {
  const pkg = await (await fetch(STCP_CKAN, { headers: UA })).json();
  const zips = pkg.result.resources
    .filter(r => /\.zip$/i.test(r.url))
    .sort((a, b) => (b.last_modified || b.created || "").localeCompare(a.last_modified || a.created || ""));
  let files, url;
  for (const z of zips) {
    try {
      files = unzip(Buffer.from(await (await fetch(z.url, { headers: UA })).arrayBuffer()));
      if (!files["stop_times.txt"] || !files["trips.txt"]) throw new Error("no stop_times.txt");
      url = z.url;
      break;
    } catch (e) {
      console.warn(`skipping ${z.url}: ${e.message}`);
    }
  }
  if (!url) throw new Error("no usable STCP GTFS on the portal");
  console.log("STCP GTFS:", url);

  // which day type each date is, and for each day type the service on its latest date
  const dayType = ymd => {
    const date = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    if (globalThis.Timetable.isHoliday(date)) return 2;
    const dow = new Date(date + "T12:00:00Z").getUTCDay();
    return dow === 0 ? 2 : dow === 6 ? 1 : 0;
  };
  const pick = [null, null, null], pickDate = ["", "", ""];
  const dated = [
    ...csv(files["calendar_dates.txt"] || Buffer.from("service_id,date,exception_type\n")).filter(c => c.exception_type === "1").map(c => [c.service_id, c.date]),
  ];
  for (const c of files["calendar.txt"] ? csv(files["calendar.txt"]) : []) {
    // a weekly calendar: its last date of each day type
    for (let t = Date.parse(`${c.end_date.slice(0, 4)}-${c.end_date.slice(4, 6)}-${c.end_date.slice(6, 8)}T12:00:00Z`), n = 0; n < 7; n++, t -= 86400000) {
      const d = new Date(t), ymd = d.toISOString().slice(0, 10).replaceAll("-", "");
      if (ymd < c.start_date) break;
      if (c[["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"][d.getUTCDay()]] === "1") dated.push([c.service_id, ymd]);
    }
  }
  for (const [svc, ymd] of dated) {
    const t = dayType(ymd);
    if (ymd > pickDate[t]) { pickDate[t] = ymd; pick[t] = svc; }
  }
  if (pick.some(p => !p)) throw new Error(`STCP feed lacks a day type: ${pick}`);
  const validTo = pickDate.reduce((a, b) => (a > b ? a : b));
  const typeOf = new Map(pick.map((s, i) => [s, i]));

  const lines = [], lineIndex = {};
  for (const r of csv(files["routes.txt"])) {
    lineIndex[r.route_id] = lines.length;
    lines.push({ name: r.route_short_name || r.route_id, color: "#" + (r.route_color || "555555"), text: "#" + (r.route_text_color || "FFFFFF") });
  }
  const trips = {};
  for (const t of csv(files["trips.txt"])) if (typeOf.has(t.service_id)) trips[t.trip_id] = t;

  const byTrip = {};
  for (const st of csv(files["stop_times.txt"])) if (trips[st.trip_id]) (byTrip[st.trip_id] ||= []).push(st);

  const headsigns = [], hsIndex = {};
  const hs = h => (h in hsIndex ? hsIndex[h] : (hsIndex[h] = headsigns.push(h) - 1));
  const times = {}; // stop -> "line|hs|type" -> [minutes]
  for (const [tripId, sts] of Object.entries(byTrip)) {
    const trip = trips[tripId];
    sts.sort((a, b) => a.stop_sequence - b.stop_sequence);
    sts.forEach((st, i) => {
      if (i === sts.length - 1 || st.pickup_type === "1") return; // the last call is an arrival
      const key = `${lineIndex[trip.route_id]}|${hs(st.stop_headsign || trip.trip_headsign)}|${typeOf.get(trip.service_id)}`;
      ((times[st.stop_id] ||= {})[key] ||= []).push(Math.round(secs(st.departure_time || st.arrival_time) / 60));
    });
  }
  const deps = {};
  let count = 0;
  for (const [stop, groups] of Object.entries(times)) {
    deps[stop] = Object.entries(groups).map(([key, ms]) => {
      ms.sort((a, b) => a - b);
      count += ms.length;
      return [...key.split("|").map(Number), ...ms.map((m, i) => (i ? m - ms[i - 1] : m))];
    });
  }
  writeFileSync(join(DATA, "stcp.json"), JSON.stringify({ source: url, built: new Date().toISOString(), validTo, lines, headsigns, deps }));
  console.log(`stcp.json: ${Object.keys(deps).length} stops, ${count} departures (weekday ${pickDate[0]}, Saturday ${pickDate[1]}, Sunday ${pickDate[2]})`);
}

// ---------- CP urban trains (Porto) ----------
const CP_GTFS = "https://publico.cp.pt/gtfs/gtfs.zip";
// Porto's urban network reaches Aveiro, Braga, Guimarães and Marco de Canaveses
const CP_BOX = { s: 40.60, n: 41.60, w: -8.80, e: -8.10 };
// line names in the feed -> label and colour (colours chosen here, not CP's)
const CP_LINES = {
  "Linha de Aveiro": { name: "Aveiro", color: "#1e88e5" },
  "Linha de Braga": { name: "Braga", color: "#e53935" },
  "Linha de Guimaraes": { name: "Guimarães", color: "#8e24aa" },
  "Linha do Marco": { name: "Marco", color: "#43a047" },
  "Linha de Leixoes": { name: "Leixões", color: "#fb8c00" },
};
// "U" trips carry no line name: tell it from the stations they call at
const AVEIRO_LINE = /General Torres|Devesas|Coimbroes|Madalena|Valadares|Espinho|Esmoriz|Ovar|Aveiro/;
const MARCO_LINE = /Valongo|Suzao|Paredes|Penafiel|Caide|Marco de Canaveses/;
const LEIXOES_LINE = /Leca do Balio|Arroteia|Sao Mamede de Infesta|Hospital Sao Joao|Sao Gemil/; // checked first: some run on to Ovar

// CP writes names without accents: put back the ones on the Porto network
const CP_ACCENTS = [[/\bSao\b/g, "São"], [/Campanha/, "Campanhã"], [/Aguas/, "Águas"], [/Coimbroes/, "Coimbrões"], [/Guimaraes/, "Guimarães"],
  [/\bLeca\b/, "Leça"], [/Suzao/, "Suzão"], [/Famalicao/, "Famalicão"], [/Joao/, "João"], [/Romao/, "Romão"], [/Livracao/, "Livração"],
  [/Mazagao/, "Mazagão"], [/Canicos/, "Caniços"], [/Vila Mea/, "Vila Meã"], [/Cortegaca/, "Cortegaça"], [/Leixoes/, "Leixões"]];
const cpName = n => CP_ACCENTS.reduce((s, [re, to]) => s.replace(re, to), n);

async function buildCp() {
  console.log("CP GTFS:", CP_GTFS);
  const files = unzip(Buffer.from(await (await fetch(CP_GTFS, { headers: UA })).arrayBuffer()));
  const routeName = {};
  for (const r of csv(files["routes.txt"])) routeName[r.route_id] = r.route_short_name;
  const stopsAll = {};
  for (const s of csv(files["stops.txt"])) stopsAll[s.stop_id] = s;
  const inBox = id => { const s = stopsAll[id]; return s && +s.stop_lat >= CP_BOX.s && +s.stop_lat <= CP_BOX.n && +s.stop_lon >= CP_BOX.w && +s.stop_lon <= CP_BOX.e; };

  const trips = {};
  for (const t of csv(files["trips.txt"])) {
    const rn = routeName[t.route_id];
    if (rn === "U" || CP_LINES[rn]) trips[t.trip_id] = { ...t, rn };
  }
  const byTrip = {};
  for (const st of csv(files["stop_times.txt"])) if (trips[st.trip_id]) (byTrip[st.trip_id] ||= []).push(st);

  const lines = [], lineIndex = {};
  const line = key => {
    if (!(key in lineIndex)) {
      const l = CP_LINES[key] || { name: "U", color: "#607d8b" };
      lineIndex[key] = lines.push({ name: l.name, color: l.color, text: "#FFFFFF" }) - 1;
    }
    return lineIndex[key];
  };
  const headsigns = [], hsIndex = {};
  const hs = h => (h in hsIndex ? hsIndex[h] : (hsIndex[h] = headsigns.push(h) - 1));
  const svcIds = [], svcIndex = {};
  const svc = id => (id in svcIndex ? svcIndex[id] : (svcIndex[id] = svcIds.push(id) - 1));

  const deps = {};
  for (const [tripId, sts] of Object.entries(byTrip)) {
    if (!sts.some(st => inBox(st.stop_id))) continue; // Lisbon's lines
    sts.sort((a, b) => a.stop_sequence - b.stop_sequence);
    const t = trips[tripId];
    let key = t.rn;
    if (key === "U") {
      const names = sts.map(st => stopsAll[st.stop_id]?.stop_name || "").join("|");
      key = LEIXOES_LINE.test(names) ? "Linha de Leixoes" : AVEIRO_LINE.test(names) ? "Linha de Aveiro" : MARCO_LINE.test(names) ? "Linha do Marco" : "U";
    }
    const li = line(key), hi = hs(t.trip_headsign), si = svc(t.service_id);
    sts.forEach((st, i) => {
      if (i === sts.length - 1 || st.pickup_type === "1" || !inBox(st.stop_id)) return;
      (deps[st.stop_id] ||= []).push([secs(st.departure_time || st.arrival_time), li, hi, si, t.trip_short_name || ""]);
    });
  }
  for (const k in deps) deps[k].sort((a, b) => a[0] - b[0]);

  // when each service runs: weekdays (Monday first) between two dates, plus added and removed dates
  const services = svcIds.map(() => ({ d: "0000000", s: "", e: "", add: [], rem: [] }));
  for (const c of csv(files["calendar.txt"])) {
    if (!(c.service_id in svcIndex)) continue;
    const x = services[svcIndex[c.service_id]];
    x.d = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map(d => c[d]).join("");
    x.s = c.start_date; x.e = c.end_date;
  }
  if (files["calendar_dates.txt"])
    for (const c of csv(files["calendar_dates.txt"])) {
      if (!(c.service_id in svcIndex)) continue;
      services[svcIndex[c.service_id]][c.exception_type === "1" ? "add" : "rem"].push(c.date);
    }

  const stops = Object.keys(deps).map(id => {
    const s = stopsAll[id];
    return { id, name: cpName(s.stop_name), lat: +s.stop_lat, lon: +s.stop_lon };
  });
  headsigns.forEach((h, i) => (headsigns[i] = cpName(h)));
  const validTo = services.reduce((m, x) => (x.e > m ? x.e : m), "");
  writeFileSync(join(DATA, "cp.json"), JSON.stringify({ source: CP_GTFS, built: new Date().toISOString(), validTo, lines, services, headsigns, stops, deps }));
  console.log(`cp.json: ${stops.length} stations, ${Object.values(deps).reduce((n, d) => n + d.length, 0)} departures, lines ${lines.map(l => l.name).join(", ")}, timetable to ${validTo}`);
}

// ---------- UNIR (metropolitan buses): stops and the lines serving them, no times ----------
// From AMP's public map server (the one behind paragens.amp.pt/unirmap). TMP publishes no UNIR timetable.
const AMP_WFS = "https://paragens.amp.pt/geoserver/ows?service=WFS&version=1.0.0&request=GetFeature&outputFormat=application/json";

async function buildUnir() {
  const get = async q => {
    const r = await fetch(`${AMP_WFS}&${q}`, { headers: UA });
    if (!r.ok) throw new Error(`AMP map server answered ${r.status}`);
    return r.json();
  };
  // line names, one per code (a line has several variants and two directions)
  const lj = await get("typeName=paragens:linhas_producao_geoserver_op&propertyName=cod_amp,designacao_amp,ut,tipo");
  const lines = {};
  for (const { properties: p } of lj.features) {
    const code = String(p.cod_amp);
    // prefer the main route's name over variants
    if (!lines[code] || (p.tipo === "base" && lines[code].tipo !== "base")) lines[code] = { name: p.designacao_amp, ut: p.ut, tipo: p.tipo };
  }
  for (const l of Object.values(lines)) delete l.tipo;

  // stops; WFS 1.0.0 with EPSG:4326 gives longitude, latitude
  const sj = await get("typeName=paragens:paragens_geoserver&srsName=EPSG:4326");
  const stops = [];
  for (const { properties: p, geometry: g } of sj.features) {
    // "linhas" looks like " 6001_ 1| 6016_ 2": line code, then direction
    const codes = [...new Set(String(p.linhas || "").split("|").map(x => x.split("_")[0].trim()).filter(c => /^\d{4}$/.test(c)))].sort();
    if (!codes.length || !g?.coordinates) continue;
    const [lon, lat] = g.coordinates;
    stops.push({ id: p.codparagem, name: p.designacao || p.nome_abrev || p.codparagem, place: [p.localizaca, p.concelho].filter(Boolean).join(", "), lat: +lat.toFixed(6), lon: +lon.toFixed(6), lines: codes });
  }
  writeFileSync(join(DATA, "unir.json"), JSON.stringify({ source: "AMP / paragens.amp.pt GeoServer", built: new Date().toISOString(), lines, stops }));
  console.log(`unir.json: ${stops.length} stops with UNIR lines (of ${sj.features.length}), ${Object.keys(lines).length} lines`);
}

// ---------- Roads: highways (motorway, trunk) and the next level (primary), from OpenStreetMap ----------
// Written as public/roads.js and drawn as plain grey lines without labels (as in PMOU).
const ROADS_BBOX = "41.05,-8.76,41.30,-8.47"; // Porto and the neighbouring municipalities
async function buildRoads() {
  // plus the rail lines: Metro (light_rail, subway) and CP trains (rail), main tracks only (no sidings or yards)
  const q = `[out:json][timeout:120];(
    way["highway"~"^(motorway|motorway_link|trunk|trunk_link|primary|primary_link)$"](${ROADS_BBOX});
    way["railway"~"^(rail|light_rail|subway)$"][!"service"](${ROADS_BBOX});
  );out geom;`;
  let osm = null;
  for (const url of OVERPASS) {
    try {
      const r = await fetch(url, { method: "POST", headers: { ...UA, "Content-Type": "application/x-www-form-urlencoded" }, body: "data=" + encodeURIComponent(q), signal: AbortSignal.timeout(180000) });
      const text = await r.text();
      if (!r.ok || text[0] !== "{") throw new Error(`HTTP ${r.status}`);
      osm = JSON.parse(text);
      break;
    } catch (e) {
      console.warn(`Overpass ${url} failed: ${e.message}`);
    }
  }
  if (!osm) { console.warn("Roads not updated (Overpass down): keeping public/roads.js."); return; }
  const r5 = n => Math.round(n * 1e5) / 1e5;
  // one MultiLineString per class: fewer, cheaper map layers
  const byClass = new Map();
  for (const w of osm.elements) {
    if (w.type !== "way" || !w.geometry?.length) continue;
    const cls = w.tags.highway ? w.tags.highway.replace(/_link$/, "") : w.tags.railway === "rail" ? "train" : "metro";
    if (!byClass.has(cls)) byClass.set(cls, []);
    byClass.get(cls).push(w.geometry.map(p => [r5(p.lon), r5(p.lat)]));
  }
  const fc = { type: "FeatureCollection", fetched: new Date().toISOString(),
    features: [...byClass].map(([highway, lines]) => ({ type: "Feature", properties: { highway }, geometry: { type: "MultiLineString", coordinates: lines } })) };
  writeFileSync(join(ROOT, "public", "roads.js"), `// Generated by scripts/build-data.js from OpenStreetMap (© OpenStreetMap contributors, ODbL).\nwindow.ROADS = ${JSON.stringify(fc)};\n`);
  console.log(`roads.js: ${[...byClass].map(([c, l]) => `${l.length} ${c}`).join(", ")}`);
}

// ---------- the stop list the page loads: STCP stops, Metro directions, CP stations, UNIR stops ----------
// public/data/stops.json, made with the same code the page uses (public/timetable.js)
async function buildStopList() {
  const read = f => (existsSync(join(DATA, f)) ? JSON.parse(readFileSync(join(DATA, f), "utf8")) : null);
  let stcp;
  try {
    const r = await fetch("https://stcp.pt/api/stops?limit=5000", { headers: UA, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    stcp = (await r.json()).results;
  } catch (e) {
    // keep the STCP stops of the last stop list rather than lose them
    const old = read("stops.json");
    if (!old) throw new Error(`STCP stop list failed (${e.message}) and there is no earlier stops.json`);
    console.warn(`STCP stop list failed (${e.message}): keeping the STCP stops of the last stops.json`);
    stcp = old.stops.filter(x => x.mode === "bus").map(x => ({ stop_id: x.id.slice(4), stop_code: x.code, stop_name: x.name, stop_lat: x.lat, stop_lon: x.lon }));
  }
  const stops = globalThis.Timetable.buildStops({ stcp, metro: read("metro.json"), cp: read("cp.json"), unir: read("unir.json") });
  writeFileSync(join(DATA, "stops.json"), JSON.stringify({ built: new Date().toISOString(), stops }));
  const n = m => stops.filter(x => x.mode === m).length;
  console.log(`stops.json: ${n("bus")} STCP stops, ${n("metro")} Metro directions, ${n("train")} CP stations, ${n("unir")} UNIR stops`);
}

// ---------- Trains (OpenStreetMap stations; no longer used by the server: CP's GTFS has them) ----------
async function buildTrains() {
  const q = `[out:json][timeout:60];(node["railway"~"^(station|halt)$"]["train"="yes"](${BBOX});node["railway"~"^(station|halt)$"]["operator"~"CP|Comboios"](${BBOX}););out body;`;
  for (const url of OVERPASS) {
    try {
      const r = await fetch(url, { method: "POST", headers: { ...UA, "Content-Type": "application/x-www-form-urlencoded" }, body: "data=" + encodeURIComponent(q) });
      const text = await r.text();
      if (!r.ok || text[0] !== "{") throw new Error(`HTTP ${r.status}`);
      // some Metro stops and the Guindais funicular are tagged train=yes in OSM: leave them out
      const metroPath = join(DATA, "metro.json");
      const metro = existsSync(metroPath) ? JSON.parse(readFileSync(metroPath, "utf8")).stops : [];
      const norm = s => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
      const isMetro = e => metro.some(m => norm(m.name) === norm(e.tags.name) && Math.hypot(m.lat - e.lat, (m.lon - e.lon) * 0.75) < 0.003);
      const els = JSON.parse(text).elements.filter(e => e.tags?.name && e.tags.subway !== "yes" && e.tags.light_rail !== "yes"
        && !["light_rail", "funicular", "subway"].includes(e.tags.station) && !e.tags.funicular && !isMetro(e));
      if (!els.length) throw new Error("no stations returned");
      const trains = els.map(e => ({ id: String(e.id), name: e.tags.name, lat: e.lat, lon: e.lon }));
      writeFileSync(join(DATA, "trains.json"), JSON.stringify({ source: "OpenStreetMap (ODbL)", built: new Date().toISOString(), stations: trains }, null, 1));
      console.log(`trains.json: ${trains.length} stations from ${url}`);
      return;
    } catch (e) {
      console.warn(`Overpass ${url} failed: ${e.message}`);
    }
  }
  console.warn(existsSync(join(DATA, "trains.json")) ? "Keeping the existing trains.json." : "No trains.json: train stations will be missing.");
}

const only = process.argv[2];
if (!only || only === "metro") await buildMetro();
if (!only || only === "stcp") await buildStcp();
if (!only || only === "cp") await buildCp();
if (!only || only === "unir") await buildUnir();
if (!only || only === "roads") await buildRoads();
if (only === "trains") await buildTrains();
if (!only || only === "stops") await buildStopList();

"use strict";

const PORTO = [41.1496, -8.6109];
const MAX_SHOWN = 250;     // stops drawn at most
// No automatic refresh: times are fetched when a stop first shows, and again only with ⟳.

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

// ---------- theme + map ----------
document.documentElement.dataset.theme = localStorage.getItem("theme") || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
const saved = JSON.parse(localStorage.getItem("view") || "null");
const map = L.map("map").setView(saved?.c || PORTO, saved?.z || 16);
const tiles = {
  dark: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
  light: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
};
const base = L.tileLayer(tiles[document.documentElement.dataset.theme], { maxZoom: 20, maxNativeZoom: 16, attribution: "Tiles © Esri · Data © STCP, Metro do Porto, OpenStreetMap" }).addTo(map);
// highways (motorway, trunk) and the next level (primary) as quiet grey lines, no labels (as in PMOU);
// public/roads.js from OpenStreetMap, made by npm run build
const ROAD_COLORS = {
  dark: { casing: "#0f1318", road: "#7d8899", minor: "#566173", metro: "#3b82f6", train: "#22a355" },
  light: { casing: "#fff", road: "#475569", minor: "#7c8aa0", metro: "#1d4ed8", train: "#15803d" },
};
// [colour, width, casing width, dashes]; the Metro and CP train lines are drawn last, over the roads
const ROAD_STYLE = {
  motorway: ["road", 4, 6.5], trunk: ["road", 3.2, 5.5], primary: ["minor", 2.2, 0],
  metro: ["metro", 3, 0], train: ["train", 2.5, 0, "7 5"],
};
const RAILS = new Set(["metro", "train"]);
const roadLayers = [];
if (window.ROADS) {
  map.createPane("roads").style.zIndex = 250; // tiles 200 < roads < everything else
  map.getPane("roads").style.pointerEvents = "none";
  const renderer = L.canvas({ pane: "roads" });
  const draw = kind => L.geoJSON(window.ROADS, {
    pane: "roads", renderer, interactive: false,
    filter: f => {
      const cls = f.properties.highway;
      return kind === "casing" ? !!ROAD_STYLE[cls]?.[2] : kind === "rails" ? RAILS.has(cls) : !RAILS.has(cls);
    },
    style: f => {
      const [c, w, cw, dash] = ROAD_STYLE[f.properties.highway] || ROAD_STYLE.primary;
      const t = ROAD_COLORS[document.documentElement.dataset.theme] || ROAD_COLORS.dark;
      return kind === "casing" ? { color: t.casing, weight: cw, opacity: 1, lineCap: "round" }
        : { color: t[c], weight: w, opacity: RAILS.has(f.properties.highway) ? 0.75 : 0.95, dashArray: dash, lineCap: dash ? "butt" : "round", lineJoin: "round" };
    },
  }).addTo(map);
  // edges under motorways and trunk roads, then the roads, then the rail lines
  roadLayers.push(draw("casing"), draw("roads"), draw("rails"));
  map.attributionControl.addAttribution("Roads and rail lines © OpenStreetMap contributors");
}
const restyleRoads = () => roadLayers.forEach(l => l.setStyle(l.options.style));
map.createPane("me").style.zIndex = 450;
const meRenderer = L.svg({ pane: "me" });
const me = L.layerGroup().addTo(map);
const stopLayer = L.layerGroup().addTo(map);

// ---------- state ----------
let allStops = [];
const shown = new Map();   // stop id -> { stop, mk }
const deps = new Map();    // stop id -> { at, data | error }
let expanded = null;       // id of the expanded popover
let order = [];            // shown stops, most important first
// Which modes are on the map. CP trains ("train") and UNIR ("unir") are still built and served, and all their code
// is here: add them back to show them again. With MODE_FILTERS on, the panel gets a toggle per mode in SHOW_MODES.
const SHOW_MODES = ["bus", "metro"];
const MODE_FILTERS = false;
const MODE_LABELS = { bus: "Bus", metro: "Metro", train: "Train", unir: "UNIR" };
const modes = () => (MODE_FILTERS
  ? new Set([...document.querySelectorAll(".modes input:checked")].map(i => i.value))
  : new Set(SHOW_MODES));
const fmtDist = m => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);

// ---------- top-right panel ----------
const Panel = L.Control.extend({
  options: { position: "topright" },
  onAdd() {
    const box = L.DomUtil.create("div", "panel");
    box.innerHTML = `
      <div class="panel-top"><h1>Porto Departures</h1>
        <button class="theme-btn share-btn" type="button" title="Share your saved stops" aria-label="Share your saved stops"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M8.2 10.8l7.6-4.4M8.2 13.2l7.6 4.4"/></svg></button>
        <button class="theme-btn" type="button" title="Light / dark" aria-label="Toggle light or dark theme">◐</button></div>
      <div class="share-msg" role="status" hidden></div>
      ${MODE_FILTERS ? `<div class="modes">${SHOW_MODES.map(m =>
        `<label class="mode-toggle" style="--c: var(--${m})"><input type="checkbox" value="${m}" checked><span class="dot"></span>${MODE_LABELS[m]}</label>`).join("")}</div>` : ""}
      <button type="button" class="cancel-sel" hidden>✕ Cancel selection</button>
      <div id="hiddenLines"></div>
      <div class="hint" id="hint"></div>`;
    L.DomEvent.disableClickPropagation(box);
    L.DomEvent.disableScrollPropagation(box);
    // Leaflet still reports a click to the map when the clicked element was redrawn meanwhile (a hidden-line chip
    // removed on click): stop clicks here, or the map would move the circle under the panel
    box.addEventListener("click", ev => ev.stopPropagation());
    // remember the modes switched off, so a newly added mode starts switched on
    const off = JSON.parse(localStorage.getItem("modesOff") || "[]");
    box.querySelectorAll(".modes input").forEach(i => {
      i.checked = !off.includes(i.value);
      i.onchange = () => {
        localStorage.setItem("modesOff", JSON.stringify([...box.querySelectorAll(".modes input:not(:checked)")].map(x => x.value)));
        sync();
      };
    });
    // removes the circle, like Esc and the ✕ by the size picker; shown while there is one
    box.querySelector(".cancel-sel").onclick = () => clearCenter();
    box.querySelector(".share-btn").onclick = () => shareLink();
    box.querySelector(".theme-btn:not(.share-btn)").onclick = () => {
      const t = document.documentElement.dataset.theme === "light" ? "dark" : "light";
      document.documentElement.dataset.theme = t;
      localStorage.setItem("theme", t);
      base.setUrl(tiles[t]);
      restyleRoads();
      shown.forEach(({ stop, mk }) => mk.setStyle(markerStyle(stop)));
    };
    return box;
  },
});
new Panel().addTo(map);
const setHint = t => { $("#hint").textContent = t; };

// ---------- the circle: click the map (or the "you are here" dot) to set its centre ----------
const SIZES = [[200, "200 m"], [300, "300 m"], [400, "400 m"], [600, "600 m"], [1000, "1 km"], [1500, "1.5 km"]];
const savedRadius = +localStorage.getItem("radius");
const CENTER = { ll: null, mine: false, r: SIZES.some(([v]) => v === savedRadius) ? savedRadius : 300, circle: null, pin: null };
function setCenter(ll, { fit = false, mine = false } = {}) {
  CENTER.ll = L.latLng(ll);
  CENTER.mine = mine;
  if (!CENTER.pin) {
    // its own pane above the popovers (tooltip pane is 650), so it can always be grabbed
    if (!map.getPane("pin")) map.createPane("pin").style.zIndex = 700;
    CENTER.pin = L.marker(CENTER.ll, { pane: "pin", icon: L.divIcon({ className: "", html: '<div class="here-pin"></div>', iconSize: [18, 18] }), draggable: true,
      title: "Drag to move the circle" }).addTo(map);
    CENTER.pin.on("dragend", () => setCenter(CENTER.pin.getLatLng()));
    CENTER.circle = L.circle(CENTER.ll, { pane: "me", renderer: meRenderer, radius: CENTER.r, color: "#2563eb", weight: 2, dashArray: "6 6", fillColor: "#3b82f6", fillOpacity: 0.05, interactive: false }).addTo(map);
  }
  CENTER.pin.setLatLng(CENTER.ll);
  CENTER.circle.setLatLng(CENTER.ll).setRadius(CENTER.r);
  if (fit) map.flyToBounds(CENTER.circle.getBounds(), { padding: [40, 40], duration: 0.8 });
  CENTER.sizeBox?.classList.add("has-circle");
  $(".cancel-sel").hidden = false;
  sync();
}
// remove the circle and its point (✕ button or Esc); saved stops stay
function clearCenter() {
  if (!CENTER.ll) return;
  CENTER.pin?.remove(); CENTER.circle?.remove();
  Object.assign(CENTER, { ll: null, mine: false, pin: null, circle: null });
  CENTER.sizeBox?.classList.remove("has-circle");
  $(".cancel-sel").hidden = true;
  sync();
}
const SizeControl = L.Control.extend({
  options: { position: "bottomright" }, // added after the location button: sits above it
  onAdd() {
    const box = L.DomUtil.create("div", "near on");
    // the select, and to its left a button that removes the circle (also Esc), shown while there is one
    box.innerHTML = `<select title="Circle size" aria-label="Circle size">${SIZES.map(([v, t]) =>
      `<option value="${v}"${v === CENTER.r ? " selected" : ""}>${t}</option>`).join("")}</select>
      <div class="leaflet-bar clear-circle"><a href="#" role="button" title="Remove the circle (Esc)" aria-label="Remove the circle">✕</a></div>`;
    L.DomEvent.disableClickPropagation(box);
    L.DomEvent.disableScrollPropagation(box);
    CENTER.sizeBox = box;
    box.querySelector(".clear-circle a").addEventListener("click", ev => { ev.preventDefault(); clearCenter(); });
    box.querySelector("select").addEventListener("change", ev => {
      CENTER.r = +ev.target.value;
      localStorage.setItem("radius", CENTER.r);
      if (CENTER.ll) setCenter(CENTER.ll, { fit: true, mine: CENTER.mine });
    });
    return box;
  },
});
const LOCATE_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">'
  + '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M12 1v3M12 20v3M1 12h3M20 12h3"/></svg>';
const LocateControl = L.Control.extend({
  options: { position: "bottomright" },
  onAdd() {
    const box = L.DomUtil.create("div", "locate");
    box.innerHTML = `<div class="leaflet-bar"><a href="#" role="button" title="Show my location" aria-label="Show my location">${LOCATE_SVG}</a></div>
      <div class="locate-msg" role="status"></div>`;
    L.DomEvent.disableClickPropagation(box);
    L.DomEvent.disableScrollPropagation(box);
    const btn = box.querySelector("a"), msg = box.querySelector(".locate-msg");
    let msgTimer;
    const say = text => {
      msg.textContent = text; msg.classList.add("show");
      clearTimeout(msgTimer); msgTimer = setTimeout(() => msg.classList.remove("show"), 6000);
    };
    btn.addEventListener("click", ev => {
      ev.preventDefault();
      if (btn.classList.contains("busy")) return;
      if (!navigator.geolocation) { say("This browser cannot share its location."); return; }
      btn.classList.add("busy"); msg.classList.remove("show");
      navigator.geolocation.getCurrentPosition(pos => {
        btn.classList.remove("busy"); btn.classList.add("on");
        const ll = L.latLng(pos.coords.latitude, pos.coords.longitude), acc = Math.round(pos.coords.accuracy || 0);
        me.clearLayers();
        if (acc) L.circle(ll, { pane: "me", renderer: meRenderer, radius: acc, color: "#2563eb", weight: 1, opacity: 0.5, fillColor: "#3b82f6", fillOpacity: 0.12, interactive: false }).addTo(me);
        // a click on the dot puts the circle on you (the button itself only shows where you are)
        L.circleMarker(ll, { pane: "me", renderer: meRenderer, radius: 7, color: "#fff", weight: 2.5, fillColor: "#2563eb", fillOpacity: 1, bubblingMouseEvents: false })
          .bindTooltip(`You are here${acc ? ` (± ${acc.toLocaleString()} m)` : ""}. Click for stops around you`, { direction: "top", offset: [0, -6] })
          .on("click", () => { if (expanded) collapse(); setCenter(ll, { fit: true, mine: true }); }).addTo(me);
        // go there; with a rough position, show the whole accuracy area
        if (acc > CENTER.r) map.flyToBounds(ll.toBounds(acc * 2), { padding: [30, 30], duration: 1 });
        else map.flyTo(ll, Math.max(map.getZoom(), 16), { duration: 0.8 });
      }, err => {
        btn.classList.remove("busy");
        say(err.code === 1 ? "Location access is blocked. Allow it for this page in the browser's site settings, then try again."
          : err.code === 3 ? "Finding your location took too long. Try again."
          : "Your location is not available right now.");
      }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
    });
    return box;
  },
});
new LocateControl().addTo(map);
new SizeControl().addTo(map);

// ⟳ bottom left, level with the location button: refresh the departures on screen (the only refresh: nothing refreshes by itself)
const RefreshControl = L.Control.extend({
  options: { position: "bottomleft" },
  onAdd() {
    const box = L.DomUtil.create("div", "leaflet-bar refresh-ctl");
    box.innerHTML = `<a href="#" role="button" title="Refresh departures" aria-label="Refresh departures"><span>⟳</span></a>`;
    L.DomEvent.disableClickPropagation(box);
    L.DomEvent.disableScrollPropagation(box);
    const a = box.querySelector("a");
    a.addEventListener("click", ev => { ev.preventDefault(); refreshAll(a); });
    return box;
  },
});
const refreshCtl = new RefreshControl().addTo(map);
// ⟳ sits level with the location button (bottom right), above the attribution: on a phone the attribution wraps
// across the whole width and would cover ⟳. It moves when the attribution's height changes (resize, rotate).
const alignRefresh = () => {
  const box = refreshCtl.getContainer(), locate = document.querySelector(".locate .leaflet-bar");
  if (!locate) return;
  box.style.marginBottom = "0px";
  box.style.marginBottom = `${Math.max(0, box.getBoundingClientRect().bottom - locate.getBoundingClientRect().bottom)}px`;
};
new ResizeObserver(alignRefresh).observe(map._controlCorners.bottomright);
alignRefresh();

// ---------- data ----------
// Departures asked for within ~30 ms go in one request (api/departures?stops=a,b,c), up to 40 stops each:
// opening the page, the saved stops and the circle's stops come in one or two requests, not one each.
const BATCH_MS = 30, BATCH_MAX = 40;
const batch = new Map(); // stop id -> { stop, done }
let batchTimer = null;
function fetchDeps(stop, force = false) {
  const have = deps.get(stop.id);
  if (have?.loading || (!force && have && Date.now() - have.at < 20e3)) return Promise.resolve();
  deps.set(stop.id, { ...have, loading: true });
  return new Promise(done => {
    batch.set(stop.id, { stop, done });
    batchTimer ||= setTimeout(flushBatch, BATCH_MS);
  });
}
// Live STCP times come from a server: stcp.pt lets no other web page read them. server.js does it (the default,
// "api/departures"; window.BUS_API may point elsewhere, or be null to never ask). Without it (GitHub Pages), or
// when it fails, bus stops show STCP's planned timetable (data/stcp.json) instead.
let busApi = window.BUS_API === undefined ? "api/departures" : window.BUS_API;
// Metro, CP and UNIR are worked out here from public/data (public/timetable.js), loaded when first needed
const DATA_FILES = { metro: "data/metro.json", train: "data/cp.json", unir: "data/unir.json", bus: "data/stcp.json" };
const dataFiles = {};
const loadData = mode => (dataFiles[mode] ||= fetch(DATA_FILES[mode]).then(r => { if (!r.ok) throw new Error(); return r.json(); })
  .catch(e => { delete dataFiles[mode]; throw e; }));
async function localDepartures(stop) {
  const [mode, id] = stop.id.split(/:(.*)/s);
  const data = await loadData(mode);
  const body = mode === "metro" ? Timetable.metroDepartures(data, id) : mode === "train" ? Timetable.trainDepartures(data, id)
    : mode === "bus" ? Timetable.stcpDepartures(data, id) : Timetable.unirDepartures(data, id);
  return { stop: stop.id, fetched: new Date().toISOString(), ...body };
}
// a bus stop's planned times, saying why they aren't live; the reason alone if there's no timetable either
async function plannedBus(stop, why) {
  try {
    const data = await localDepartures(stop);
    return { data: { ...data, note: `${data.note} ${why}.` } };
  } catch {
    return { error: why };
  }
}

async function flushBatch() {
  batchTimer = null;
  const items = [...batch.values()];
  batch.clear();
  const finish = ({ stop, done }, entry) => { deps.set(stop.id, { at: Date.now(), ...entry }); updatePop(stop); done(); };
  // Metro, CP, UNIR: here, no request (but the timetable file the first time)
  for (const item of items.filter(x => x.stop.mode !== "bus")) {
    localDepartures(item.stop).then(data => finish(item, { data }), e => finish(item, { error: e.status === 404 ? e.message : "Timetable not available" }));
  }
  // STCP: one request for up to 40 stops
  const bus = items.filter(x => x.stop.mode === "bus");
  for (let i = 0; i < bus.length; i += BATCH_MAX) {
    const part = bus.slice(i, i + BATCH_MAX);
    let results = null, why = "No live times: the server isn't answering";
    if (!busApi) why = "Live times need the server";
    else try {
      const r = await fetch(`${busApi}?stops=` + part.map(x => encodeURIComponent(x.stop.id)).join(","));
      if (r.ok) results = (await r.json()).results;
      // no such API here (a static host like GitHub Pages): stop asking, use the timetable from now on
      else if (r.status === 404 || r.status === 405) { busApi = null; why = "Live times need the server"; }
      else why = `No live times: server error ${r.status}`;
    } catch { /* no connection, or not JSON (an HTML page): try again next time */ }
    await Promise.all(part.map(async item => {
      const j = results?.[item.stop.id];
      if (j && !j.error) return finish(item, { data: j });
      // stcp.pt down or this stop unknown to it: the planned timetable, if it has the stop
      finish(item, await plannedBus(item.stop, results ? `No live times: ${j?.error || "no answer"}` : why));
    }));
  }
}

// ---------- which stops ----------
// saved stops: always on the map, inside the circle or not
let savedStops = new Set(JSON.parse(localStorage.getItem("savedStops") || "[]"));
// ...and in the address, so a link carries them: ?fav=bus:TRD3,metro:5726~5699 ("~" stands for ">").
// Opening such a link adds its stops to this browser's saved ones (never replaces them).
const FAV_FROM_URL = new URLSearchParams(location.search).get("fav");
if (FAV_FROM_URL) {
  for (const id of FAV_FROM_URL.split(",")) if (/^(bus|metro|train|unir):\S+$/.test(id)) savedStops.add(id.replace("~", ">"));
  localStorage.setItem("savedStops", JSON.stringify([...savedStops]));
}
function favUrl() {
  const fav = [...savedStops].sort().map(id => id.replace(">", "~")).join(",");
  return location.pathname + (fav ? `?fav=${fav}` : "") + location.hash;
}
const updateUrl = () => history.replaceState(null, "", favUrl());
updateUrl();
function storeSaved() {
  localStorage.setItem("savedStops", JSON.stringify([...savedStops]));
  updateUrl();
}

// Share: the phone's share sheet where there is one, else the link copied to the clipboard
async function shareLink() {
  const url = new URL(favUrl(), location.href).href;
  const msg = $(".share-msg");
  const say = t => { msg.textContent = t; msg.hidden = false; clearTimeout(say.timer); say.timer = setTimeout(() => (msg.hidden = true), 2500); };
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    try { await navigator.share({ title: "Porto Departures", text: savedStops.size ? "My saved stops" : undefined, url }); } catch { /* cancelled */ }
    return;
  }
  say((await copyText(url)) ? (savedStops.size ? "Link copied, with your saved stops" : "Link copied") : url); // else: copy it by hand
}
// copy to the clipboard: the clipboard API (given 1.5 s: it can wait on a permission prompt), else the older
// select-and-copy way
async function copyText(text) {
  try {
    const ok = await Promise.race([navigator.clipboard.writeText(text).then(() => true), new Promise(r => setTimeout(() => r(false), 1500))]);
    if (ok) return true;
  } catch { /* fall through */ }
  const ta = Object.assign(document.createElement("textarea"), { value: text });
  Object.assign(ta.style, { position: "fixed", opacity: "0", top: "0", left: "0" });
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { ok = false; }
  ta.remove();
  return ok;
}

function toggleSaved(id) {
  if (savedStops.has(id)) savedStops.delete(id); else savedStops.add(id);
  storeSaved();
  const x = shown.get(id);
  if (x) updatePop(x.stop);
  sync(); // an unsaved stop outside the circle goes away
}

// hidden lines, per stop ("bus:TRD3|200"): left out of that stop's popover only; listed in the panel to bring back.
// Stored as [key, label] pairs, the label naming the stop for the panel.
let hiddenLines = new Map(JSON.parse(localStorage.getItem("hiddenLines") || "[]")
  .filter(e => Array.isArray(e) && String(e[0]).includes("|"))); // drops the earlier everywhere-hidden entries
const lineKey = (stop, line) => `${stop.id}|${line}`;
// a stop's title: STCP code, "Trindade West" for a Metro direction, else its name
const stopLabel = stop => (stop.mode === "bus" && stop.code ? stop.code : stop.compass ? `${stop.name} ${stop.compass}` : stop.name);
const notHidden = stop => x => !hiddenLines.has(lineKey(stop, x.line));
function setLineHidden(key, hide, label = "") {
  if (hide) hiddenLines.set(key, label); else hiddenLines.delete(key);
  localStorage.setItem("hiddenLines", JSON.stringify([...hiddenLines]));
  renderHiddenLines();
  const x = shown.get(key.split("|")[0]);
  if (x) updatePop(x.stop);
}
function renderHiddenLines() {
  const box = $("#hiddenLines");
  if (!box) return;
  // a collapsible section, closed unless it was left open
  const open = localStorage.getItem("hiddenOpen") === "1";
  box.innerHTML = hiddenLines.size
    ? `<details class="hidden-box"${open ? " open" : ""}><summary class="hidden-title">Hidden lines (${hiddenLines.size})</summary>
        <div class="hidden-list">${[...hiddenLines].sort((a, b) => a[1].localeCompare(b[1])).map(([k, label]) => {
          const line = k.split("|")[1];
          return `<button type="button" class="hidden-chip" data-key="${esc(k)}" title="Show line ${esc(line)} at ${esc(label)} again">${esc(line)}<small>${esc(label)}</small> ×</button>`;
        }).join("")}</div></details>`
    : "";
  box.querySelector("details")?.addEventListener("toggle", ev => localStorage.setItem("hiddenOpen", ev.target.open ? "1" : "0"));
}
$("#hiddenLines")?.addEventListener("click", ev => {
  const chip = ev.target.closest(".hidden-chip");
  if (chip) setLineHidden(chip.dataset.key, false);
});

// the small menu opened from a line badge
const lineMenu = document.createElement("div");
lineMenu.className = "line-menu";
lineMenu.hidden = true;
document.body.appendChild(lineMenu);
function openLineMenu(stop, line, ev) {
  const key = lineKey(stop, line), label = stopLabel(stop);
  lineMenu.innerHTML = `<button type="button">Hide line <b>${esc(line)}</b> at ${esc(label)}</button>`;
  lineMenu.querySelector("button").onclick = e => { e.stopPropagation(); closeLineMenu(); setLineHidden(key, true, label); };
  lineMenu.hidden = false;
  const w = lineMenu.offsetWidth, h = lineMenu.offsetHeight;
  lineMenu.style.left = Math.min(ev.clientX + 4, innerWidth - w - 8) + "px";
  lineMenu.style.top = Math.min(ev.clientY + 4, innerHeight - h - 8) + "px";
}
const closeLineMenu = () => { lineMenu.hidden = true; };
// any click elsewhere closes it
document.addEventListener("click", ev => { if (!lineMenu.hidden && !lineMenu.contains(ev.target)) closeLineMenu(); }, true);

// Esc: close the line menu, else the expanded popover, else remove the circle
document.addEventListener("keydown", ev => {
  if (ev.key !== "Escape" || ev.target.closest?.("input, select, textarea")) return;
  if (!lineMenu.hidden) closeLineMenu();
  else if (expanded) collapse();
  else clearCenter();
});

function stopsToShow() {
  const m = modes();
  const inCircle = [], extra = [];
  for (const s of allStops) {
    if (!m.has(s.mode)) continue;
    s.d = CENTER.ll ? map.distance(CENTER.ll, [s.lat, s.lon]) : null;
    if (CENTER.ll && s.d <= CENTER.r) inCircle.push(s);
    else if (savedStops.has(s.id)) extra.push(s);
  }
  if (!inCircle.length && !extra.length && !CENTER.ll)
    return { list: [], why: "Click the map, or find your location (bottom right) and click the blue dot, to see departures within the circle." };
  inCircle.sort((a, b) => a.d - b.d);
  const more = inCircle.length > MAX_SHOWN;
  return { list: [...inCircle.slice(0, MAX_SHOWN), ...extra], more, noneInCircle: CENTER.ll && !inCircle.length };
}

const markerStyle = s => ({ radius: s.mode === "bus" || s.mode === "unir" ? 6 : 8, color: cssVar("--ring"), weight: 2, fillColor: cssVar("--" + s.mode), fillOpacity: 1 });

function sync() {
  if (!allStops.length) return;
  const { list, why, more, noneInCircle } = stopsToShow();
  const keep = new Set(list.map(s => s.id));
  for (const [id, { mk }] of shown) if (!keep.has(id)) { stopLayer.removeLayer(mk); shown.delete(id); }
  if (expanded && !keep.has(expanded)) expanded = null;
  for (const s of list) if (!shown.has(s.id)) addStop(s);
  // who keeps their popover when two overlap: saved stops, then Metro and train stations, then STCP, then UNIR;
  // nearest first within each
  const rank = s => (savedStops.has(s.id) ? -1 : { metro: 0, train: 0, bus: 1, unir: 2 }[s.mode]);
  order = [...list].sort((a, b) => rank(a) - rank(b)); // stable: keeps distance order within a rank
  setHint(why || (noneInCircle ? `No stops within ${fmtDist(CENTER.r)}. Try a bigger circle (bottom right).` : more ? `Nearest ${MAX_SHOWN} stops shown.` : ""));
  declutterSoon();
}

function addStop(stop) {
  // bubblingMouseEvents: false, or the map's click (which closes the expanded popover) fires too
  const mk = L.circleMarker([stop.lat, stop.lon], { ...markerStyle(stop), bubblingMouseEvents: false }).addTo(stopLayer);
  mk.bindTooltip(popHtml(stop), { permanent: true, interactive: true, direction: "top", offset: [0, -8], className: "stop-pop" }).openTooltip();
  const el = mk.getTooltip().getElement();
  L.DomEvent.disableClickPropagation(el);
  L.DomEvent.disableScrollPropagation(el);
  el.addEventListener("click", ev => {
    ev.stopPropagation(); // keep it from the map, whose click closes the expanded popover
    if (ev.target.closest("a")) return;
    if (ev.target.closest(".star, .save-stop")) { toggleSaved(stop.id); return; }
    const badge = ev.target.closest(".line[data-line]");
    if (badge) { openLineMenu(stop, badge.dataset.line, ev); return; }
    if (expanded !== stop.id) expand(stop.id);
    else if (ev.target.closest(".big-head")) collapse();
  });
  mk.on("click", () => expand(stop.id));
  mk.on("mouseover", () => el.classList.add("hot")).on("mouseout", () => el.classList.remove("hot"));
  shown.set(stop.id, { stop, mk });
}

// ---------- popovers ----------
// one departure: line, its time (live estimate if there is one, else the timetable) and minutes left
// time colour: white = timetable only; live: green = on time (or early), orange = 2-5 min late, red = over 5 min late
const delayClass = d => (d > 5 ? "verylate" : d > 1 ? "late" : "ontime");

function rowCells(x) {
  let time = `<span class="rt t sched" title="Scheduled (not tracked live)">${esc(x.scheduled)}</span>`;
  if (x.realtime) {
    // the exact delay is in the hover text
    const delay = x.delay ? `, ${Math.abs(x.delay)} min ${x.delay > 0 ? "late" : "early"}` : "";
    time = `<span class="rt t ${delayClass(x.delay || 0)}" title="Live estimate (scheduled ${esc(x.scheduled)}${delay})">${esc(x.realtime)}</span>`;
  }
  // minutes left: red when under 5
  const mins = x.minutes <= 0 ? "now" : `${x.minutes} min`;
  return {
    line: `<span class="line" data-line="${esc(x.line)}" style="background:${esc(x.color)};color:${esc(x.text)}" title="${x.train ? `Train ${esc(x.train)} · ` : ""}Click to hide this line here">${esc(x.line)}</span>`,
    time,
    mins: x.minutes < 5 ? `<span class="soon">${mins}</span>` : mins,
  };
}

function popHtml(stop) {
  const entry = deps.get(stop.id);
  const title = stopLabel(stop);
  if (expanded === stop.id) return bigHtml(stop, entry, title);
  let body;
  if (!entry?.data && !entry?.error) body = '<div class="pop-msg">…</div>';
  else if (entry.error) body = `<div class="pop-msg">${esc(entry.error)}</div>`;
  else if (entry.data.lines) {
    // UNIR: no times, just the lines that call here
    const ls = entry.data.lines.filter(notHidden(stop)), max = 6;
    body = ls.length
      ? `<div class="pop-lines">${ls.slice(0, max).map(lineBadge).join("")}${ls.length > max ? `<span class="pop-msg">+${ls.length - max}</span>` : ""}</div>`
      : `<div class="pop-msg">${ALL_HIDDEN}</div>`;
  } else {
    const popRow = x => { const c = rowCells(x); return `<div class="pop-row">${c.line}<span class="sep">:</span>${c.time}<span class="sep">:</span><span class="mins">${c.mins}</span></div>`; };
    const d = entry.data;
    const visible = d.departures.filter(notHidden(stop));
    const none = `<div class="pop-msg">${d.departures.length ? ALL_HIDDEN : "No more today"}</div>`;
    if (d.groups?.length) {
      // Metro: each direction apart, its next 2 trains under a "→ destinations" heading
      body = d.groups.map(g => {
        const rows = visible.filter(x => x.dir === g.key).slice(0, 2);
        return rows.length ? `<div class="pop-dir" title="${esc(g.label)}">→ ${esc(g.label)}</div>` + rows.map(popRow).join("") : "";
      }).join("") || none;
    } else {
      const next = visible.slice(0, 3);
      body = next.length ? next.map(popRow).join("") : none;
    }
  }
  const on = savedStops.has(stop.id);
  const star = `<button type="button" class="star${on ? " on" : ""}" title="${on ? "Unsave" : "Save: always show this stop"}" aria-label="${on ? "Unsave" : "Save"} ${esc(stop.name)}">${on ? "★" : "☆"}</button>`;
  // Metro: one popover per direction, named under the station
  // Metro: the nearest destination ("Senhora da Hora and others"); all of them on hover
  const dir = stop.dir ? `<div class="pop-dir" title="${esc(stop.dir)}">${esc(stop.dirShort || stop.dir)}</div>` : "";
  return `<div class="pop" style="--c: var(--${stop.mode})" title="${esc(stop.name)}${stop.dir ? ` → ${esc(stop.dir)}` : ""}"><div class="pop-name"><span class="nm">${esc(title)}</span>${star}</div>${dir}${body}</div>`;
}

const lineBadge = l => `<span class="line" data-line="${esc(l.line)}" style="background:${esc(l.color)};color:${esc(l.text)}" title="${esc(l.name)} · click to hide this line here">${esc(l.line)}</span>`;
const ALL_HIDDEN = "All lines here are hidden";

function bigHtml(stop, entry, title) {
  const kind = stop.mode === "bus" ? stop.name : stop.mode === "metro" ? (stop.dir ? `To ${stop.dir}` : "Metro do Porto") : stop.mode === "train" ? "CP urban trains" : (entry?.data?.place || "UNIR");
  const sub = [kind, stop.d != null ? fmtDist(stop.d) + (CENTER.mine ? " from you" : " from the point") : ""].filter(Boolean).join(" · ");
  const head = `<div class="big-head"><div class="names"><div class="code">${esc(title)}</div><div class="sub">${esc(sub)}</div></div>
    <button class="save-stop${savedStops.has(stop.id) ? " on" : ""}" type="button">${savedStops.has(stop.id) ? "★ Saved" : "☆ Save"}</button>
    <button class="pop-close" type="button" aria-label="Close">×</button></div>`;
  let body = "";
  if (!entry?.data && !entry?.error) body = '<div class="note">Loading departures…</div>';
  else if (entry?.error) body = `<div class="note err">${esc(entry.error)}</div>`;
  else if (entry?.data?.lines) {
    const d = entry.data;
    const ls = d.lines.filter(notHidden(stop));
    body = (ls.length
      ? `<table class="dep-table"><thead><tr><th>Line</th><th>Route</th><th></th></tr></thead><tbody>${ls.map(l =>
        `<tr><td>${lineBadge(l)}</td><td class="dest" title="${esc(l.name)}">${esc(l.name)}</td><td class="mins">${esc(l.ut)}</td></tr>`).join("")}</tbody></table>`
      : `<div class="note">${ALL_HIDDEN}.</div>`)
      + `<div class="note">${esc(d.note)} <a href="${esc(d.link)}" target="_blank" rel="noopener">UNIR ↗</a></div>`;
  } else if (entry?.data) {
    const d = entry.data;
    const label = stop.mode === "bus" ? "Bus" : stop.mode === "metro" ? "Line" : "Train";
    const tr = x => {
      const c = rowCells(x);
      return `<tr><td>${c.line}</td><td class="sep">:</td><td>${c.time}</td><td class="sep">:</td><td class="mins">${c.mins}</td>
        <td class="dest" title="${esc(x.headsign)}">→ ${esc(x.headsign)}</td></tr>`;
    };
    const visible = d.departures.filter(notHidden(stop));
    // Metro: a heading row per direction, then its next 5 trains
    const rows = d.groups?.length
      ? d.groups.map(g => {
          const rs = visible.filter(x => x.dir === g.key).slice(0, 5);
          return rs.length ? `<tr class="dir-row"><td colspan="6" title="${esc(g.label)}${g.next ? ` (next stop: ${esc(g.next)})` : ""}">→ ${esc(g.label)}</td></tr>` + rs.map(tr).join("") : "";
        }).join("")
      : visible.slice(0, 10).map(tr).join("");
    body = (rows
      ? `<table class="dep-table"><thead><tr><th>${label}</th><th></th><th>Time</th><th></th><th>In</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
      : `<div class="note">${d.departures.length ? ALL_HIDDEN + "." : "No more departures today."}</div>`)
      + (d.note ? `<div class="note">${esc(d.note)}${d.link ? ` <a href="${esc(d.link)}" target="_blank" rel="noopener">More ↗</a>` : ""}</div>` : "")
      + (d.live ? `<div class="note">Updated ${new Date(d.fetched).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</div>` : "");
  }
  return `<div class="pop big" style="--c: var(--${stop.mode})">${head}${body}</div>`;
}

function updatePop(stop) {
  shown.get(stop.id)?.mk.setTooltipContent(popHtml(stop));
  declutterSoon();
}

function expand(id) {
  const prev = expanded;
  expanded = id;
  if (prev && shown.has(prev)) updatePop(shown.get(prev).stop);
  const { stop, mk } = shown.get(id);
  const el = mk.getTooltip().getElement();
  shown.forEach(x => x.mk.getTooltip().getElement().classList.remove("expanded"));
  el.classList.add("expanded");
  updatePop(stop);
  fetchDeps(stop, true);
  // keep the expanded popover on screen
  requestAnimationFrame(() => {
    const r = el.getBoundingClientRect(), c = map.getContainer().getBoundingClientRect();
    const dx = r.left < c.left + 10 ? r.left - c.left - 10 : r.right > c.right - 10 ? r.right - c.right + 10 : 0;
    const dy = r.top < c.top + 10 ? r.top - c.top - 10 : 0;
    if (dx || dy) map.panBy([dx, dy]);
  });
}
function collapse() {
  if (!expanded) return;
  const x = shown.get(expanded);
  expanded = null;
  if (x) { x.mk.getTooltip().getElement().classList.remove("expanded"); updatePop(x.stop); }
}
// a click on the map closes the expanded popover; otherwise it moves the circle there
map.on("click", e => { if (expanded) collapse(); else setCenter(e.latlng); });

// popovers that would cover a more important one wait until the map is zoomed in (or the stop is hovered)
// where a popover may go, given its width: above, below, right, left of the stop; then beside the ones above and
// below (so a Metro station's several direction popovers, all on one spot, can sit side by side)
// below (a Metro station's direction popovers all share one spot: they try steadily wider shifts to either side)
const spots = (w, shared) => {
  const out = [["top", [0, -8]], ["bottom", [0, 8]], ["right", [8, 0]], ["left", [-8, 0]]];
  if (shared) for (let n = 0; n < 6; n++) {
    const dx = w / 2 + 4 + n * 30;
    out.push(["top", [dx, -8]], ["top", [-dx, -8]], ["bottom", [dx, 8]], ["bottom", [-dx, 8]]);
  }
  return out;
};
const SPOTS = spots(0, false);
let declutterQueued = false;
function declutterSoon() {
  if (declutterQueued) return;
  declutterQueued = true;
  requestAnimationFrame(() => { declutterQueued = false; declutter(); });
}
function declutter() {
  const placed = [], c = map.getContainer().getBoundingClientRect();
  const list = expanded && shown.has(expanded) ? [shown.get(expanded).stop, ...order.filter(s => s.id !== expanded)] : order;
  const clash = r => placed.some(p => r.left < p.right + 2 && r.right > p.left - 2 && r.top < p.bottom + 2 && r.bottom > p.top - 2);
  for (const s of list) {
    const tt = shown.get(s.id)?.mk.getTooltip();
    const el = tt?.getElement();
    if (!el) continue;
    el.classList.remove("covered");
    // above the stop, else below, right, left, then beside those: the first spot that covers no popover already placed
    let r = null;
    for (const [dir, off] of spots(el.offsetWidth, !!s.station)) {
      tt.options.direction = dir;
      tt.options.offset = off;
      tt._updatePosition();
      const rr = el.getBoundingClientRect();
      if (!clash(rr)) { r = rr; break; }
    }
    if (!r) {
      tt.options.direction = SPOTS[0][0]; tt.options.offset = SPOTS[0][1]; tt._updatePosition();
      el.classList.add("covered"); continue;
    }
    placed.push(r);
    // fetch departures only for popovers that are showing on screen
    const onScreen = r.right > c.left && r.left < c.right && r.bottom > c.top && r.top < c.bottom;
    if (onScreen && !deps.has(s.id)) fetchDeps(s);
  }
}

// ---------- events + refresh ----------
// the ⟳ button: fetch again every popover showing on screen; the others refetch when they come into view
async function refreshAll(btn) {
  if (btn.classList.contains("busy")) return;
  btn.classList.add("busy");
  const c = map.getContainer().getBoundingClientRect();
  const jobs = [];
  for (const { stop, mk } of shown.values()) {
    const el = mk.getTooltip()?.getElement();
    const r = el?.getBoundingClientRect();
    const visible = el && !el.classList.contains("covered") && r.right > c.left && r.left < c.right && r.bottom > c.top && r.top < c.bottom;
    if (visible || stop.id === expanded) jobs.push(fetchDeps(stop, true));
    else deps.delete(stop.id);
  }
  await Promise.all(jobs);
  btn.classList.remove("busy");
}

map.on("moveend", () => {
  localStorage.setItem("view", JSON.stringify({ c: [map.getCenter().lat, map.getCenter().lng], z: map.getZoom() }));
  declutterSoon();
});
map.on("zoomend", declutterSoon);

// ---------- start ----------
(async () => {
  renderHiddenLines();
  try {
    const r = await fetch("data/stops.json"); // built by npm run build: STCP stops, Metro directions, CP, UNIR
    if (!r.ok) throw new Error();
    allStops = (await r.json()).stops;
    // Metro stations saved before they were split by direction ("metro:5726") become all their directions
    const old = [...savedStops].filter(id => id.startsWith("metro:") && !id.includes(">"));
    if (old.length) {
      for (const id of old) {
        savedStops.delete(id);
        for (const s of allStops) if (s.station === id) savedStops.add(s.id);
      }
      storeSaved();
    }
  } catch {
    setHint("Could not load the stop list (data/stops.json). Run npm run build, or check the connection.");
    return;
  }
  sync();
})();

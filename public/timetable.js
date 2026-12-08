// Timetable logic shared by the page (works with no server, e.g. on GitHub Pages) and server.js:
// Metro and CP departures from their GTFS-derived files, UNIR lines, STCP's live answer reshaped,
// and the stop list. A plain script: it sets globalThis.Timetable (the server imports it for that).
(function () {
  const TZ = "Europe/Lisbon";
  const err = (msg, status) => Object.assign(new Error(msg), { status });

  const hhmm = d => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
  const fmtSecs = s => `${String(Math.floor(s / 3600) % 24).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}`;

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

  // ---------- Metro: a station's directions ----------
  const dist = (a, b) => Math.hypot(a.lat - b.lat, (a.lon - b.lon) * Math.cos(a.lat * Math.PI / 180));
  // "North", "East"... from a to b; with 8 points also "North-East" and the like
  function compass(a, b, points) {
    const deg = (Math.atan2((b.lon - a.lon) * Math.cos(a.lat * Math.PI / 180), b.lat - a.lat) * 180 / Math.PI + 360) % 360;
    const names = points === 8 ? ["North", "North-East", "East", "South-East", "South", "South-West", "West", "North-West"] : ["North", "East", "South", "West"];
    return names[Math.round(deg / (360 / points)) % points];
  }

  // station id -> [{ next ("5713" or merged "5713+5720"), compass ("West"), label (all destinations), short }]
  function metroDirections(metro) {
    const out = new Map();
    const stopById = new Map(metro.stops.map(s => [s.id, s]));
    const byName = new Map(metro.stops.map(s => [s.name, s]));
    for (const [station, list] of Object.entries(metro.deps)) {
      const byNext = new Map(), routesByNext = new Map();
      for (const [, route, hs, , next] of list) {
        if (!byNext.has(next)) { byNext.set(next, new Map()); routesByNext.set(next, new Set()); }
        const counts = byNext.get(next);
        counts.set(hs, (counts.get(hs) || 0) + 1);
        routesByNext.get(next).add(route);
      }
      const here = stopById.get(station);
      const dirs = [...byNext.keys()].sort().map(next => {
        const dests = [...byNext.get(next)].sort((a, b) => b[1] - a[1]).map(([hs]) => metro.headsigns[hs]);
        // named after the nearest destination ("Senhora da Hora and others"); the compass point is towards it
        const known = dests.map(name => ({ name, s: byName.get(name) })).filter(d => d.s && here);
        known.sort((a, b) => dist(here, a.s) - dist(here, b.s));
        const toward = known[0]?.s || stopById.get(next);
        return { next, dests, compass: here && toward ? compass(here, toward, 4) : "", toward, routes: [...routesByNext.get(next)].sort().join(",") };
      });
      // The two opposite directions of the same lines (trunk line both ways, line D both ways) are named along
      // their own axis: East/West when the line runs mostly east-west through the station, else North/South.
      // So Trindade has West/East for the trunk line and North/South for line D.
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
      // Directions that go the same way are one platform (the line B express skips the next station, so it has
      // its own "next"): one popover, destinations combined, named after the nearest again
      const merged = [];
      for (const d of dirs) {
        const m = merged.find(o => o.compass && o.compass === d.compass);
        if (!m) { merged.push({ compass: d.compass, nexts: [d.next], dests: [...d.dests] }); continue; }
        m.nexts.push(d.next);
        for (const x of d.dests) if (!m.dests.includes(x)) m.dests.push(x);
      }
      out.set(station, merged.map(m => {
        const near = m.dests.map(name => ({ name, s: byName.get(name) })).filter(x => x.s && here)
          .sort((a, b) => dist(here, a.s) - dist(here, b.s))[0]?.name || m.dests[0];
        return { next: m.nexts.sort().join("+"), compass: m.compass, label: m.dests.join(" · "), short: m.dests.length > 1 ? `${near} and others` : near };
      }));
    }
    return out;
  }

  // ---------- departures ----------
  // Metro: a station's coming trains, grouped by direction (the station they go to next); id may be one
  // direction, "5726>5713" (merged ones "5726>5713+5720"), which returns just that direction's trains
  function metroDepartures(metro, id, perDir = 5) {
    const [station, nextPart] = id.split(">");
    const list = metro?.deps[station];
    if (!list) throw err("Unknown metro stop", 404);
    const { date, dow, secs } = lisbonNow();
    const today = dayIndex(date, dow);
    const yesterday = dayIndex(prevDate(date), (dow + 6) % 7);
    const out = [];
    for (const [t, route, hs, svc, next] of list) {
      const days = metro.services[svc];
      // trips from yesterday's timetable that run past midnight (times like 25:10)
      if (t >= 86400 && days[yesterday] && t - 86400 >= secs - 30) out.push([t - 86400, route, hs, next]);
      if (days[today] && t >= secs - 30) out.push([t, route, hs, next]);
    }
    out.sort((a, b) => a[0] - b[0]);
    const row = ([t, route, hs, next]) => {
      const r = metro.routes[route] || { name: route, color: "#555", text: "#fff" };
      return { dir: next, line: r.name, color: r.color, text: r.text, headsign: metro.headsigns[hs], scheduled: fmtSecs(t), realtime: null, delay: null, minutes: Math.max(0, Math.round((t - secs) / 60)) };
    };
    const note = `Planned timetable (Metro do Porto GTFS, valid to ${metro.validTo.replace(/(\d{4})(\d\d)(\d\d)/, "$3/$2/$1")}). Metro publishes no open live data.`;
    if (nextPart) {
      const nexts = new Set(nextPart.split("+"));
      return { live: false, note, departures: out.filter(d => nexts.has(d[3])).slice(0, 10).map(row) };
    }
    const byDir = new Map();
    for (const d of out) {
      const key = d[3] || "";
      if (!byDir.has(key)) byDir.set(key, []);
      byDir.get(key).push(d);
    }
    const groups = [...byDir.keys()].sort().map(key => ({
      key, label: [...new Set(byDir.get(key).slice(0, 12).map(d => metro.headsigns[d[2]]))].join(" · "), next: metro.names?.[key] || "",
    }));
    return { live: false, note, groups, departures: groups.flatMap(g => byDir.get(g.key).slice(0, perDir).map(row)) };
  }

  // CP urban trains: the official timetable, by exact date (CP lists its holiday changes)
  function cpRuns(service, ymd, dow) {
    if (service.rem.includes(ymd)) return false;
    if (service.add.includes(ymd)) return true;
    return service.s <= ymd && ymd <= service.e && service.d[dow] === "1";
  }
  function trainDepartures(cp, id, n = 10) {
    const list = cp?.deps[id];
    if (!list) throw err("Unknown train station", 404);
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
    return {
      live: false,
      note: "CP urban trains: planned timetable (CP's official GTFS). CP publishes no open live data, so delays aren't shown.",
      departures: out.slice(0, n).map(([t, li, hs, train]) => {
        const l = cp.lines[li];
        return { line: l.name, color: l.color, text: l.text, headsign: cp.headsigns[hs], train, scheduled: fmtSecs(t), realtime: null, delay: null, minutes: Math.max(0, Math.round((t - secs) / 60)) };
      }),
    };
  }

  // UNIR: no timetable is published, so a stop lists the lines that call there
  // (one colour per territorial lot, UT1-UT6, chosen here)
  const UT_COLORS = { UT1: "#0d9488", UT2: "#7c3aed", UT3: "#2563eb", UT4: "#db2777", UT5: "#ca8a04", UT6: "#ea580c" };
  const unirIndex = new WeakMap();
  function unirDepartures(unir, id) {
    if (!unirIndex.has(unir)) unirIndex.set(unir, new Map(unir.stops.map(s => [s.id, s])));
    const s = unirIndex.get(unir).get(id);
    if (!s) throw err("Unknown UNIR stop", 404);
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

  // STCP: its live answer (stcp.pt/api/stops/<code>/realtime) as departures
  function busDepartures(j, now = Date.now()) {
    if (j.error) throw err(j.error, 404);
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

  // STCP's planned timetable (data/stcp.json): the page's fallback when it can't reach live times.
  // Rows are [line, headsign, day type (0 weekday, 1 Saturday, 2 Sunday/holiday), first minute, gaps...]
  function stcpDepartures(stcp, id, n = 10) {
    const rows = stcp?.deps[id];
    if (!rows) throw err("No timetable for this stop", 404);
    const { date, dow, secs } = lisbonNow();
    const type = (d, w) => (isHoliday(d) ? 2 : w === 6 ? 2 : w === 5 ? 1 : 0);
    const today = type(date, dow), yesterday = type(prevDate(date), (dow + 6) % 7);
    const now = Math.floor(secs / 60), out = [];
    for (const [li, hs, day, ...gaps] of rows) {
      if (day !== today && day !== yesterday) continue;
      let m = 0;
      for (const g of gaps) {
        m += g;
        if (day === yesterday && m >= 1440 && m - 1440 >= now) out.push([m - 1440, li, hs]);
        if (day === today && m >= now) out.push([m, li, hs]);
      }
    }
    out.sort((a, b) => a[0] - b[0]);
    const old = stcp.validTo < date.replaceAll("-", "");
    return {
      live: false,
      note: `Planned STCP timetable${old ? ` (from STCP's open data, last dated ${stcp.validTo.replace(/(\d{4})(\d\d)(\d\d)/, "$3/$2/$1")}: may be out of date)` : ""}.`,
      departures: out.slice(0, n).map(([m, li, hs]) => {
        const l = stcp.lines[li];
        return { line: l.name, color: l.color, text: l.text, headsign: stcp.headsigns[hs], scheduled: fmtSecs(m * 60), realtime: null, delay: null, minutes: m - now };
      }),
    };
  }

  // ---------- the stop list ----------
  // STCP's stop list (stcp.pt/api/stops?limit=5000 "results"), plus Metro directions, CP stations, UNIR stops
  function buildStops({ stcp = [], metro, cp, unir }) {
    const bus = stcp
      .filter(s => s.stop_id && s.stop_id !== "." && Number.isFinite(s.stop_lat) && Number.isFinite(s.stop_lon))
      .map(s => ({ id: "bus:" + s.stop_id, mode: "bus", code: s.stop_code || s.stop_id, name: s.stop_name, lat: s.stop_lat, lon: s.stop_lon }));
    const dirs = metro ? metroDirections(metro) : new Map();
    // Metro: one stop per station and direction ("metro:5726>5713"), each with its own popover
    const m = (metro?.stops || []).flatMap(s => (dirs.get(s.id) || []).map(d =>
      ({ id: `metro:${s.id}>${d.next}`, mode: "metro", station: "metro:" + s.id, name: s.name, compass: d.compass, dirShort: d.short, dir: d.label, lat: s.lat, lon: s.lon })));
    const t = (cp?.stops || []).map(s => ({ id: "train:" + s.id, mode: "train", name: s.name, lat: s.lat, lon: s.lon }));
    const u = (unir?.stops || []).map(s => ({ id: "unir:" + s.id, mode: "unir", name: s.name, lat: s.lat, lon: s.lon }));
    return [...bus, ...m, ...t, ...u];
  }

  globalThis.Timetable = { lisbonNow, isHoliday, metroDirections, metroDepartures, trainDepartures, unirDepartures, busDepartures, stcpDepartures, buildStops };
})();

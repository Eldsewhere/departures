# Porto Departures

A full-screen map of Porto with the next departures at every STCP bus stop and Metro do Porto station.

- **Pick an area:** click the map, or use the location button (bottom right), to place a circle (200 m to 1.5 km, 300 m by default). Drag its centre to move it. Esc, the ✕ next to the size picker, or **Cancel selection** in the panel removes it.
- **Stops in the circle** get a popover with their next 3 departures as `line : time : minutes left`. Click a popover to expand it to the next 10, with destinations.
- **Metro stations** have one popover per direction, named after the compass point and the nearest destination: *Trindade West, Senhora da Hora and others*.
- **Time colours:** white means timetable only. Live STCP times are green when on time, orange when 2–5 min late and red when later. Minutes left turn red under 5.
- **Saving stops:** ☆ saves a stop, and saved stops always show, wherever the circle is.
- **Hiding lines:** click a line badge to hide that line at that stop. Hidden lines are listed in the panel, where you can bring them back.
- **Refreshing:** ⟳ (bottom left) refreshes now. Popovers also refresh by themselves: open ones every 30 s, the others every minute.
- **Map:** motorways, main roads, the Metro network and CP rail lines are drawn over a grey base map. There's a light/dark theme.

## Run

```
npm start       # http://localhost:8787
npm run build   # refresh the data: Metro and CP timetables, UNIR stops, roads and rail lines
```

Node 18 or later, no dependencies. The built data is committed, so `npm start` works straight after cloning. Browsers only share your location with `localhost` or HTTPS pages.

## Data

| Mode | Source | Live? |
|---|---|---|
| STCP buses | `stcp.pt/api/stops?limit=5000` and `stcp.pt/api/stops/<code>/realtime` | Yes. A delay of exactly 0 means the bus isn't tracked, so the timetable time is shown |
| Metro do Porto | GTFS from opendata.porto.digital (`horarios-paragens-e-rotas-metro-porto`) | No, planned timetable. Holidays use the Sunday timetable |
| CP urban trains | CP's official GTFS, `publico.cp.pt/gtfs/gtfs.zip` (Aveiro, Braga, Guimarães, Marco, Leixões lines) | No, planned timetable. Built and served, hidden on the map for now |
| UNIR | Stops and their lines from AMP's map server (`paragens.amp.pt/geoserver`). TMP publishes no timetable | No times. Built and served, hidden on the map for now |
| Roads and rail lines | OpenStreetMap via Overpass (© OpenStreetMap contributors, ODbL) | |

To show trains and UNIR again, add `"train"` and `"unir"` to `SHOW_MODES` at the top of `public/app.js` (`MODE_FILTERS = true` brings back a toggle per mode).

STCP sends no CORS headers, so `server.js` fetches its data for the page and caches it for 20 s. The page asks for many stops in one request (`/api/departures?stops=a,b,c`).

Your saved stops, hidden lines, circle size and theme are kept in the browser (localStorage).

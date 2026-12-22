# Bathym

Minimalist maritime intelligence on a dark ocean canvas: **live ocean hazards**, **safe routes**, **bathymetry gaps** and **choke-point analysis**. The same capabilities are available in the browser and to AI agents over **MCP**. Hosting and tooling cost $0.

```
Browser UI ──► /api/tools/[tool] ─┐
                                  ├─► lib/maritime-tools.ts ──► data/*.json
AI clients ──► /api/mcp (MCP) ────┘             ▲
                                                │ scripts/preprocess.py (GitHub Actions, weekly)
                     PortWatch · World Bank · NOAA ERDDAP · AISStream · searoute/marnet · GEBCO TID (optional)
```

| Path | Role |
| --- | --- |
| `app/page.tsx`, `components/` | Full-screen MapLibre map with a deck.gl overlay, floating 3-tab nav, collapsible drawer |
| `app/api/mcp/route.ts` | Stateless Streamable-HTTP MCP server (`mcp-handler`) |
| `app/api/tools/[tool]/route.ts` | JSON bridge the UI calls; it uses the same functions as MCP |
| `lib/maritime-tools.ts` | Shared domain logic: routing (Dijkstra), gap analysis, choke-point analysis |
| `lib/ocean-hazards.ts`, `app/api/hazards/route.ts` | Live hazards aggregator (GDACS, Open-Meteo, NOAA OSMC + NDBC) behind the entry view |
| `scripts/preprocess.py` | Builds `data/*.json` from free sources |
| `scripts/ais_snapshot.py` | Optional 10-minute AISStream.io sample |
| `.github/workflows/refresh-data.yml` | Weekly data refresh; commits `data/`, which makes Vercel redeploy |

## Run locally

```powershell
npm install
npm run dev            # http://localhost:3000
```

The generated `data/*.json` files are committed, so you only need Python when you want to refresh them:

```powershell
python -m venv .venv; .venv\Scripts\pip install -r scripts/requirements.txt
.venv\Scripts\python scripts/preprocess.py            # ~40 s, uses the network
.venv\Scripts\python scripts/preprocess.py --offline  # reuse data/raw caches
```

## MCP tools

Endpoint: `https://<your-app>.vercel.app/api/mcp` (Streamable HTTP, stateless).

```json
{ "mcpServers": { "bathym": { "url": "https://<your-app>.vercel.app/api/mcp" } } }
```

For stdio-only clients, use `npx -y mcp-remote https://<your-app>.vercel.app/api/mcp`.

| Tool | Inputs | Returns |
| --- | --- | --- |
| `get_safe_route` | `origin`, `destination` (port name, UN/LOCODE or `"lon,lat"`), `avoid_choke_points`, optional `avoid_corridors[]`, `congestion_weight` 0–1, `speed_knots` | GeoJSON LineString, distance (km/nm), days, choke points crossed, traffic density profile, comparison with the shortest route |
| `get_bathymetry_gaps` | `min_lon`, `min_lat`, `max_lon`, `max_lat` (min_lon > max_lon crosses the antimeridian), `gap_threshold`, `max_polygons` | % unmapped, gap polygons, depth stats, roughness and terrain class, survey status, areas of interest (MH370) |
| `analyze_choke_point` | `corridor_id`: `malacca`, `hormuz`, `bab_el_mandeb`, `suez`, `panama`, `turkish_straits`, `gibraltar`, `dover` (names also accepted) | Vulnerability score and its components, lane centrality, live transits vs a year ago, commodities, exposed economies, detours, closure simulation |
| `list_choke_points`, `search_ports` | — / `query` | Discovery helpers |
| `get_ocean_hazards` | `include_buoys` (default false) | Active tropical cyclones (with forecast track and ports in the wind field), each choke point's live status and sea state, data sources |

## Deploy (Vercel free tier)

1. Push to GitHub and import the repo in Vercel. No environment variables are needed.
2. Optional: add an `AISSTREAM_API_KEY` repository secret (free at aisstream.io) so the weekly workflow records a real AIS snapshot instead of simulated vessels.

## Live Ocean Hazards (entry view)

Bathym opens on what is happening on the oceans right now that matters to shipping. Clicking the logo returns here. Everything shown is real and refreshed automatically; nothing is simulated.

| Layer | Source | Refresh | Shown as |
| --- | --- | --- | --- |
| Active tropical cyclones | [GDACS](https://www.gdacs.org/) (European Commission JRC / UN OCHA): RSS index plus per-storm geometry | ~15 min | Wind swaths (≥60 / 90 / 120 km/h), forecast uncertainty cone, observed and forecast track, current position, and ports inside the forecast gale-force wind field |
| Sea state at each choke point | [Open-Meteo](https://open-meteo.com/) marine and weather APIs (model data, CC BY 4.0, free for non-commercial use) | 15 min model steps, cached 20 min | Waves, wind and gusts, visibility, current, sea temperature |
| Measured observations | [NOAA OSMC](https://osmc.noaa.gov/) (WMO GTS reports from moored and drifting buoys, ships and coastal stations, worldwide), merged with [NOAA NDBC](https://www.ndbc.noaa.gov/) for gusts and wave period at its stations; public domain | Hourly to 6-hourly, cached 15 min; reports older than 6 h (3 h for NDBC) are dropped | Dots coloured by measured wave height (grey where only wind or pressure is reported); details on hover |
| Ships | Digitraffic (Baltic, CC BY 4.0), plus AISStream for existing key holders until it shuts down on 2026-12-31 | 25 s | Real AIS ships under way, where a free feed exists |

Each choke point gets a status (**Calm / Watch / Rough / Severe**), always shown with a glyph and a label. The status rises with waves (≥2.5 / 4 / 6 m), wind (≥40 / 62 / 89 km/h, with gusts counted at 80%), visibility (<4 / <1 km), and how close a storm is: forecast track within 1,000 / 300 km, or the strait inside the forecast gale-force wind field. The panel lists active storms and every choke point with its waves and wind. Click a row to fly there, or → to open its full analysis in the Choke Points tab.

The browser polls `GET /api/hazards` every 10 minutes (CDN-cached for 5 min). GDACS geometry downloads are slow, so a storm can first appear as a position only. The download finishes after the response (`after()`), is kept in Next's shared data cache, and the browser is asked to re-poll after 30 s. Each source fails independently: a source that fails keeps its last good data and is named as unavailable in the panel. AI agents get the same data through the `get_ocean_hazards` MCP tool.

### Ships on the map

Real AIS ships are overlaid where a free feed exists. Hover a ship for its name, flag state (from the MMSI's Maritime Identification Digits, [lib/mid.ts](lib/mid.ts)), type, status, speed, course, destination, dimensions, IMO number, call sign and fix age. The browser polls `GET /api/vessels/live` every 25 s and dead-reckons each ship between polls. Free global live AIS no longer exists: AISStream stopped issuing keys and shuts down on 2026-12-31. In practice, coverage is the Baltic via Digitraffic. If you already have an AISStream key, set `AISSTREAM_API_KEY` in Vercel or `.env.local` to add global ships until the shutdown.

## Data and methods: what is real and what is modelled

- **Routing graph:** Eurostat SeaRoute "marnet" network, shipped in the `searoute` package, compressed to about 6.5k nodes. Arctic passages and the Volga–Don canal are blocked by default. Routes are planning-grade, not for navigation.
- **Choke points:** daily transits come live from **IMF PortWatch** (30-day average vs the same window a year earlier). Centrality and closure impacts are computed over 1,081 hub-to-hub lanes between 47 major ports (`HUBS` in `preprocess.py`). Commodity notes are indicative figures from EIA and UNCTAD. Exposed-economy TEU figures come from **World Bank** WDI `IS.SHP.GOOD.TU`.
- **Vulnerability score** = `100·(0.45·centrality + 0.25·detour_penalty + 0.2·no_alternative + 0.1·live_disruption)`. The weights are a starting point; tune them in `preprocess.py`.
- **Depth and roughness:** NOAA NCEI ETOPO1 via ERDDAP, sampled at 0.5° and aggregated to 1°. 3D relief in the map uses AWS Terrain Tiles (ETOPO1/GEBCO/SRTM).
- **Mapped fraction:** a **proxy** (depth, coast, traffic and regional survey effort) calibrated to Seabed 2030's ~26% global coverage until you add a GEBCO TID grid. To use real survey coverage, download a TID subset from the GEBCO download app, save it as `data/raw/gebco_tid.nc`, `pip install xarray netCDF4 numpy`, and re-run. The pipeline then counts direct-survey TIDs 10–17 per cell.
- **Traffic density and vessels:** modelled from lane volumes, and **simulated** vessels, until an AIS snapshot exists. The UI labels them as simulated.
- **MH370 corridor:** an indicative outline for context only.

Basemap: OpenFreeMap (OpenMapTiles/OSM), no key required.

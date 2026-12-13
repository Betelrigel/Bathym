# Bathym

Minimalist maritime intelligence on a dark ocean canvas: **safe routes**, **bathymetry gaps** and **choke-point analysis**. The same capabilities are available in the browser and to AI agents over **MCP**. Hosting and tooling cost $0.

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

## Deploy (Vercel free tier)

1. Push to GitHub and import the repo in Vercel. No environment variables are needed.
2. Optional: add an `AISSTREAM_API_KEY` repository secret (free at aisstream.io) so the weekly workflow records a real AIS snapshot instead of simulated vessels.

## Live Vessel Overview (entry view)

Bathym opens on a live overview of vessels under way, drawn as arrows oriented by course over ground. Clicking the logo returns to it. The browser polls `GET /api/vessels/live` (GeoJSON, CDN-cached for 20 s) every 25 s and dead-reckons each ship forward from its speed and course in between.

- **Live AIS:** set `AISSTREAM_API_KEY` as a Vercel environment variable. Each uncached request samples the AISStream.io WebSocket for about 3.5 s and merges reports into a warm cache.
- **Fallback:** with no key, an AISStream error or rate limit, or too few reports, the endpoint serves a simulated fleet from `data/live-fallback.json`, advanced along real sea lanes by wall-clock time. The badge says "Simulated". Rebuild the fleet with `python scripts/build_live_fallback.py`.

## Data and methods: what is real and what is modelled

- **Routing graph:** Eurostat SeaRoute "marnet" network, shipped in the `searoute` package, compressed to about 6.5k nodes. Arctic passages and the Volga–Don canal are blocked by default. Routes are planning-grade, not for navigation.
- **Choke points:** daily transits come live from **IMF PortWatch** (30-day average vs the same window a year earlier). Centrality and closure impacts are computed over 1,081 hub-to-hub lanes between 47 major ports (`HUBS` in `preprocess.py`). Commodity notes are indicative figures from EIA and UNCTAD. Exposed-economy TEU figures come from **World Bank** WDI `IS.SHP.GOOD.TU`.
- **Vulnerability score** = `100·(0.45·centrality + 0.25·detour_penalty + 0.2·no_alternative + 0.1·live_disruption)`. The weights are a starting point; tune them in `preprocess.py`.
- **Depth and roughness:** NOAA NCEI ETOPO1 via ERDDAP, sampled at 0.5° and aggregated to 1°. 3D relief in the map uses AWS Terrain Tiles (ETOPO1/GEBCO/SRTM).
- **Mapped fraction:** a **proxy** (depth, coast, traffic and regional survey effort) calibrated to Seabed 2030's ~26% global coverage until you add a GEBCO TID grid. To use real survey coverage, download a TID subset from the GEBCO download app, save it as `data/raw/gebco_tid.nc`, `pip install xarray netCDF4 numpy`, and re-run. The pipeline then counts direct-survey TIDs 10–17 per cell.
- **Traffic density and vessels:** modelled from lane volumes, and **simulated** vessels, until an AIS snapshot exists. The UI labels them as simulated.
- **MH370 corridor:** an indicative outline for context only.

Basemap: OpenFreeMap (OpenMapTiles/OSM), no key required.

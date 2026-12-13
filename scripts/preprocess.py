"""
Bathym data pipeline.

Builds the compact JSON files under data/ that lib/maritime-tools.ts reads at
request time. Runs offline (in GitHub Actions or locally); nothing here runs on
Vercel.

Outputs
  data/sea-graph.json         compressed marine routing graph (from searoute's marnet)
  data/ports.json             port gazetteer (UN/LOCODE, name, country, lon, lat)
  data/traffic-density.json   1-degree traffic density grid (AIS if available, else modelled)
  data/vessels.json           vessel positions (AIS snapshot if available, else simulated)
  data/bathymetry-grid.json   1-degree depth / roughness / mapped-fraction grid
  data/choke-points.json      corridor profiles + centrality + closure simulations

Usage
  python scripts/preprocess.py                 # everything
  python scripts/preprocess.py --offline       # skip network fetches (uses cache / fallbacks)

Optional inputs (all free; put them under data/raw/, which is git-ignored)
  data/raw/gebco_tid.nc       GEBCO Type Identifier grid (subset or global), enables real
                              mapped/unmapped classification instead of the proxy model
  data/raw/ais_positions.jsonl  produced by scripts/ais_snapshot.py (AISStream.io)
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import heapq
import io
import json
import math
import random
import sys
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
RAW = DATA / "raw"

EARTH_R_KM = 6371.0088
KN_TO_KMH = 1.852
SERVICE_SPEED_KN = 14.0  # typical laden merchant speed used for day estimates

# --------------------------------------------------------------------------------------
# Corridor definitions (static, curated). Numbers here are indicative and sourced from
# public summaries (EIA World Oil Transit Chokepoints, IMF PortWatch, UNCTAD Review of
# Maritime Transport). The pipeline overwrites the live parts (transits) from PortWatch.
# --------------------------------------------------------------------------------------
CORRIDORS = {
    "malacca": {
        "name": "Strait of Malacca",
        "aliases": ["malacca", "singapore strait", "straits of malacca"],
        "center": [100.9, 2.8],
        "radius_km": 0,  # tagged by marnet passage
        "marnet_passages": ["malacca"],
        "portwatch": "chokepoint5",
        "min_width_km": 2.7,
        "region": "Indian Ocean - South China Sea",
        "oil_mb_d": 23.7,
        "commodities": [
            {"name": "Crude oil", "note": "Largest oil transit chokepoint (~23.7 mb/d in 1H2023, EIA); feeds China, Japan, Korea."},
            {"name": "LNG", "note": "Qatar/Middle East LNG cargoes bound for East Asia."},
            {"name": "Semiconductors & electronics", "note": "Asia-Europe container lane carrying Taiwanese, Korean and SE Asian electronics."},
            {"name": "Containerised manufactures", "note": "Backbone of Asia-Europe and Asia-Middle East container services."},
        ],
        "exposed_economies": ["CHN", "JPN", "KOR", "SGP", "MYS", "TWN"],
        "detours_text": "Sunda Strait (draft-limited) or Lombok-Makassar (deep-draft VLCC route).",
    },
    "hormuz": {
        "name": "Strait of Hormuz",
        "aliases": ["hormuz", "ormuz", "strait of hormuz"],
        "center": [56.4, 26.5],
        "radius_km": 0,
        "marnet_passages": ["ormuz"],
        "portwatch": "chokepoint6",
        "min_width_km": 33,
        "region": "Persian Gulf",
        "oil_mb_d": 20.0,
        "commodities": [
            {"name": "Crude oil & products", "note": "~20 mb/d, about a fifth of global petroleum liquids consumption (EIA 2024)."},
            {"name": "LNG", "note": "~20% of global LNG trade (Qatar, UAE)."},
            {"name": "Fertilisers (urea, ammonia)", "note": "Gulf states are major nitrogen fertiliser exporters."},
            {"name": "Petrochemicals & aluminium", "note": "Saudi, UAE, Qatari, Bahraini export industries."},
        ],
        "exposed_economies": ["CHN", "IND", "JPN", "KOR", "SAU", "ARE", "QAT"],
        "detours_text": "No maritime alternative. Partial pipeline bypass: Saudi East-West to Yanbu and UAE Habshan-Fujairah (EIA estimates ~2.6 mb/d unused bypass capacity).",
    },
    "bab_el_mandeb": {
        "name": "Bab el-Mandeb",
        "aliases": ["bab el-mandeb", "bab-el-mandeb", "babalmandab", "red sea"],
        "center": [43.4, 12.6],
        "radius_km": 0,
        "marnet_passages": ["babalmandab"],
        "portwatch": "chokepoint4",
        "min_width_km": 29,
        "region": "Red Sea - Gulf of Aden",
        "oil_mb_d": 8.6,
        "commodities": [
            {"name": "Crude oil & products", "note": "~8.6 mb/d in 1H2023 before Red Sea attacks diverted traffic (EIA)."},
            {"name": "Containerised manufactures", "note": "Asia-Europe container services via Suez."},
            {"name": "LNG", "note": "Qatari LNG to Europe."},
            {"name": "Grain", "note": "Black Sea and European grain to East Africa and South Asia."},
        ],
        "exposed_economies": ["EGY", "SAU", "DJI", "YEM", "ITA", "GRC"],
        "detours_text": "Cape of Good Hope (adds roughly 10-14 days Asia-North Europe).",
    },
    "suez": {
        "name": "Suez Canal",
        "aliases": ["suez", "suez canal"],
        "center": [32.55, 30.4],
        "radius_km": 0,
        "marnet_passages": ["suez"],
        "portwatch": "chokepoint1",
        "min_width_km": 0.2,
        "region": "Mediterranean - Red Sea",
        "oil_mb_d": 7.9,
        "commodities": [
            {"name": "Containerised manufactures", "note": "Roughly 12-15% of global trade by volume pre-2024 (UNCTAD)."},
            {"name": "Crude oil & products", "note": "Canal plus SUMED pipeline ~9 mb/d in 1H2023 (EIA)."},
            {"name": "LNG", "note": "Qatar to Europe, US to Asia."},
            {"name": "Grain", "note": "Black Sea wheat and corn to Asia and East Africa."},
        ],
        "exposed_economies": ["EGY", "DEU", "NLD", "ITA", "CHN", "IND"],
        "detours_text": "Cape of Good Hope.",
    },
    "panama": {
        "name": "Panama Canal",
        "aliases": ["panama", "panama canal"],
        "center": [-79.7, 9.1],
        "radius_km": 0,
        "marnet_passages": ["panama"],
        "portwatch": "chokepoint2",
        "min_width_km": 0.06,
        "region": "Caribbean - Pacific",
        "oil_mb_d": 2.0,
        "commodities": [
            {"name": "LPG", "note": "US Gulf LPG to Northeast Asia."},
            {"name": "Grain & soybeans", "note": "US Gulf grain to Asia."},
            {"name": "Containerised goods", "note": "Asia to US East Coast services."},
            {"name": "LNG", "note": "US Gulf LNG to Asia (draft/slot constrained in droughts)."},
        ],
        "exposed_economies": ["USA", "PAN", "CHN", "JPN", "CHL", "PER"],
        "detours_text": "Strait of Magellan / Cape Horn, Suez Canal, or US land-bridge (rail).",
    },
    "turkish_straits": {
        "name": "Turkish Straits (Bosporus & Dardanelles)",
        "aliases": ["bosporus", "bosphorus", "dardanelles", "turkish straits"],
        "center": [29.05, 41.15],
        "radius_km": 0,
        "marnet_passages": ["bosporus", "dardanelles"],
        "portwatch": "chokepoint3",
        "min_width_km": 0.7,
        "region": "Black Sea - Mediterranean",
        "oil_mb_d": 3.4,
        "commodities": [
            {"name": "Grain (wheat, corn, sunflower oil)", "note": "Russian and Ukrainian Black Sea grain exports."},
            {"name": "Crude oil", "note": "Russian and Kazakh (CPC) crude from Novorossiysk."},
            {"name": "Steel & fertilisers", "note": "Black Sea industrial exports."},
        ],
        "exposed_economies": ["RUS", "UKR", "KAZ", "TUR", "EGY"],
        "detours_text": "No maritime alternative for Black Sea ports.",
    },
    "gibraltar": {
        "name": "Strait of Gibraltar",
        "aliases": ["gibraltar", "strait of gibraltar"],
        "center": [-5.6, 35.95],
        "radius_km": 0,
        "marnet_passages": ["gibraltar"],
        "portwatch": "chokepoint8",
        "min_width_km": 14,
        "region": "Atlantic - Mediterranean",
        "oil_mb_d": None,
        "commodities": [
            {"name": "Containerised goods", "note": "Asia-Europe via Suez, Med-Atlantic feeder services."},
            {"name": "Crude oil & products", "note": "Med refinery flows and Atlantic crude imports."},
        ],
        "exposed_economies": ["ESP", "MAR", "ITA", "FRA", "GRC"],
        "detours_text": "None for the Mediterranean; Asia-Europe traffic would divert via the Cape.",
    },
    "dover": {
        "name": "Dover Strait",
        "aliases": ["dover", "english channel", "pas de calais"],
        "center": [1.45, 51.0],
        "radius_km": 45,  # not tagged in marnet: tag edges within this radius
        "marnet_passages": [],
        "portwatch": "chokepoint9",
        "min_width_km": 33,
        "region": "North Sea - English Channel",
        "oil_mb_d": None,
        "commodities": [
            {"name": "Containerised goods", "note": "Access to Rotterdam, Antwerp, Hamburg and Felixstowe."},
            {"name": "Ro-Ro & ferries", "note": "UK-continent unitised freight."},
        ],
        "exposed_economies": ["NLD", "BEL", "DEU", "GBR", "FRA"],
        "detours_text": "North of Scotland (Pentland Firth / Fair Isle Channel).",
    },
}

# Passages that are never routed through by default (seasonal ice / inland waterways).
DEFAULT_BLOCKED = {"northwest", "bering", "don-volga"}

# Landmarks used to describe detours in closure simulations.
DETOUR_LANDMARKS = [
    ("Cape of Good Hope", [19.5, -35.5], 900),
    ("Cape Horn / Magellan", [-67.5, -55.5], 600),
    ("Lombok Strait", [115.75, -8.8], 200),
    ("Sunda Strait", [105.8, -6.0], 150),
    ("North of Scotland", [-3.0, 59.3], 250),
    ("Strait of Malacca", [100.9, 2.8], 250),
    ("Suez Canal", [32.55, 30.4], 150),
    ("Panama Canal", [-79.7, 9.1], 150),
]

# Hub ports used for OD (origin-destination) lane sampling. weight ~ relative trade tier.
HUBS = {
    "CNSHA": 5, "SGSIN": 5, "CNNGB": 4, "CNYTN": 4, "KRPUS": 4, "HKHKG": 3, "CNTAO": 4,
    "TWKHH": 3, "JPYOK": 3, "MYPKG": 3, "NLRTM": 5, "BEANR": 4, "DEHAM": 4, "GBFXT": 2,
    "ESALG": 3, "GRPIR": 3, "ITGOA": 2, "USLAX": 4, "USLGB": 3, "USNYC": 3,
    "USSAV": 2, "USHOU": 3, "AEJEA": 4, "SARTA": 3, "QARLF": 3, "INNSA": 3, "LKCMB": 2,
    "ZADUR": 2, "BRSSZ": 3, "BRTUB": 2, "AUPHE": 3, "AUMEL": 2, "NGAPP": 2, "RUNVS": 3,
    "UAODS": 2, "PECLL": 2, "CLSAI": 2, "MXZLO": 2, "USNOL": 2, "EGALY": 2, "USSAB": 2,
    "IDJKT": 2, "VNCMT": 2, "PHMNL": 2, "SAJED": 2, "OMSLL": 2, "PABLB": 1,
}

# Approximate MH370 7th-arc underwater search corridor (indicative only; for context).
MH370_AOI = {
    "id": "mh370",
    "name": "MH370 search corridor (indicative)",
    "note": "Approximate outline of the 2014-2018 and later underwater search areas along the 7th arc. For context only.",
    "polygon": [[87.5, -39.6], [89.8, -40.0], [95.2, -37.8], [99.8, -34.6], [102.0, -32.4],
                [100.4, -31.6], [97.6, -33.0], [93.0, -35.5], [88.3, -38.0], [87.5, -39.6]],
}


# --------------------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------------------
def log(*a):
    print("[bathym]", *a, flush=True)


def haversine_km(a, b):
    lon1, lat1 = map(math.radians, a)
    lon2, lat2 = map(math.radians, b)
    dlat, dlon = lat2 - lat1, lon2 - lon1
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 2 * EARTH_R_KM * math.asin(min(1.0, math.sqrt(h)))


def norm_lon(lon):
    while lon > 180:
        lon -= 360
    while lon < -180:
        lon += 360
    return lon


def node_key(lon, lat):
    lon = norm_lon(lon)
    if abs(lon + 180) < 1e-9:
        lon = 180.0
    return (round(lon, 5), round(lat, 5))


def http_get(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": "bathym-preprocess/0.1"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def write_json(name, obj):
    path = DATA / name
    path.write_text(json.dumps(obj, separators=(",", ":")), encoding="utf-8")
    log(f"wrote {path.relative_to(ROOT)} ({path.stat().st_size / 1024:.0f} KiB)")


def point_in_poly(pt, poly):
    x, y = pt
    inside = False
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi + 1e-12) + xi:
            inside = not inside
        j = i
    return inside


# --------------------------------------------------------------------------------------
# 1. Sea graph
# --------------------------------------------------------------------------------------
def load_marnet():
    try:
        import searoute  # noqa: F401
    except ImportError:
        sys.exit("searoute is required: pip install -r scripts/requirements.txt")
    import searoute as sr
    path = Path(sr.__file__).parent / "data" / "marnet_searoute.geojson"
    return json.loads(path.read_text(encoding="utf-8"))


def build_graph():
    """Turn marnet LineStrings into a compressed, tagged graph."""
    gj = load_marnet()
    passage_to_corridor = {p: cid for cid, c in CORRIDORS.items() for p in c["marnet_passages"]}

    coords = {}            # key -> (lon, lat)
    adj = defaultdict(dict)  # key -> {key: tag}

    def add_line(line, passage):
        tag = passage_to_corridor.get(passage, passage)  # corridor id, raw passage, or None
        prev = None
        for lon, lat in line:
            k = node_key(lon, lat)
            coords[k] = k
            if prev is not None and prev != k:
                old = adj[prev].get(k, "__none__")
                if old == "__none__" or old is None:
                    adj[prev][k] = tag
                    adj[k][prev] = tag
            prev = k

    for f in gj["features"]:
        g, p = f["geometry"], f["properties"].get("passage")
        lines = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"]
        for line in lines:
            add_line(line, p)

    # radius tagging for corridors marnet does not tag (e.g. Dover)
    for cid, c in CORRIDORS.items():
        if not c["radius_km"]:
            continue
        n = 0
        for a in list(adj):
            for b in adj[a]:
                mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
                if abs(a[0] - b[0]) < 180 and haversine_km(mid, c["center"]) <= c["radius_km"]:
                    if adj[a][b] is None:
                        adj[a][b] = cid
                        n += 1
        log(f"radius-tagged {n} edge-halves as {cid}")

    # keep the largest connected component
    seen, best = set(), []
    for s in adj:
        if s in seen:
            continue
        comp, stack = [], [s]
        seen.add(s)
        while stack:
            u = stack.pop()
            comp.append(u)
            for v in adj[u]:
                if v not in seen:
                    seen.add(v)
                    stack.append(v)
        if len(comp) > len(best):
            best = comp
    keep = set(best)
    log(f"marnet: {len(adj)} vertices, largest component {len(keep)}")

    # compress degree-2 chains with uniform tags
    def is_junction(k):
        nb = adj[k]
        if len(nb) != 2:
            return True
        t = list(nb.values())
        return t[0] != t[1]

    junctions = [k for k in keep if is_junction(k)]
    jidx = {k: i for i, k in enumerate(junctions)}
    edges = {}
    for j in junctions:
        for nb, tag in adj[j].items():
            path = [j, nb]
            prev, cur = j, nb
            while cur not in jidx:
                nxt = [x for x in adj[cur] if x != prev][0]
                prev, cur = cur, nxt
                path.append(cur)
            u, v = jidx[j], jidx[cur]
            if u == v and len(path) < 3:
                continue
            km = sum(haversine_km(path[i], path[i + 1]) for i in range(len(path) - 1))
            key = (min(u, v), max(u, v), round(km, 1))
            if key in edges:
                continue
            geom = path[1:-1] if u <= v else list(reversed(path[1:-1]))
            edges[key] = (min(u, v), max(u, v), km, tag, geom)

    tags = sorted({e[3] for e in edges.values() if e[3]})
    tag_idx = {t: i for i, t in enumerate(tags)}
    out_edges = []
    for u, v, km, tag, geom in edges.values():
        flat = []
        for lon, lat in geom:
            flat += [round(lon, 4), round(lat, 4)]
        out_edges.append([u, v, round(km, 2), tag_idx[tag] if tag else -1, flat])
    nodes = [[round(k[0], 4), round(k[1], 4)] for k in junctions]
    log(f"compressed graph: {len(nodes)} nodes, {len(out_edges)} edges, tags={tags}")
    return {
        "source": "searoute marnet (Eurostat SeaRoute network, via searoute Python package)",
        "tags": tags,
        "default_blocked": sorted(DEFAULT_BLOCKED & set(tags)),
        "nodes": nodes,
        "edges": out_edges,
    }


class Router:
    """Plain Dijkstra over the compressed graph (mirrors lib/maritime-tools.ts)."""

    def __init__(self, graph):
        self.g = graph
        self.nodes = graph["nodes"]
        self.adj = defaultdict(list)
        for i, (u, v, km, t, _) in enumerate(graph["edges"]):
            tag = graph["tags"][t] if t >= 0 else None
            self.adj[u].append((v, km, tag, i))
            self.adj[v].append((u, km, tag, i))

    def nearest(self, lon, lat):
        best, bi = 1e18, -1
        for i, (x, y) in enumerate(self.nodes):
            d = haversine_km((lon, lat), (x, y))
            if d < best:
                best, bi = d, i
        return bi

    def sssp(self, src, blocked):
        dist = {src: 0.0}
        prev = {}
        pq = [(0.0, src)]
        while pq:
            d, u = heapq.heappop(pq)
            if d > dist.get(u, 1e18):
                continue
            for v, km, tag, ei in self.adj[u]:
                if tag in blocked:
                    continue
                nd = d + km
                if nd < dist.get(v, 1e18):
                    dist[v] = nd
                    prev[v] = (u, ei)
                    heapq.heappush(pq, (nd, v))
        return dist, prev

    @staticmethod
    def path_edges(prev, dst):
        out = []
        while dst in prev:
            u, ei = prev[dst]
            out.append(ei)
            dst = u
        return out[::-1]

    def edge_coords(self, ei):
        u, v, _, _, flat = self.g["edges"][ei]
        pts = [self.nodes[u]] + [[flat[i], flat[i + 1]] for i in range(0, len(flat), 2)] + [self.nodes[v]]
        return pts


# --------------------------------------------------------------------------------------
# 2. Ports
# --------------------------------------------------------------------------------------
def build_ports():
    import searoute as sr
    gj = json.loads((Path(sr.__file__).parent / "data" / "ports.geojson").read_text(encoding="utf-8"))
    ports = []
    for f in gj["features"]:
        p = f["properties"]
        if not p.get("port") or not p.get("name"):
            continue
        lon, lat = f["geometry"]["coordinates"]
        ports.append([p["port"], p["name"], p.get("cty") or "", round(lon, 4), round(lat, 4)])
    ports.sort(key=lambda r: r[0])
    log(f"ports: {len(ports)}")
    return {"source": "searoute ports.geojson (UN/LOCODE based)", "fields": ["locode", "name", "country", "lon", "lat"], "ports": ports}


# --------------------------------------------------------------------------------------
# 3. Lanes, density, centrality, closure simulation
# --------------------------------------------------------------------------------------
def sample_lanes(router, ports):
    by_code = {p[0]: p for p in ports["ports"]}
    hubs = []
    for code, w in HUBS.items():
        if code not in by_code:
            log(f"hub {code} not in gazetteer, skipped")
            continue
        p = by_code[code]
        hubs.append({"code": code, "name": p[1], "w": w, "lonlat": [p[3], p[4]], "node": router.nearest(p[3], p[4])})
    log(f"hubs: {len(hubs)}")
    return hubs


def run_lanes(router, hubs, blocked):
    """All-pairs shortest paths between hubs. Returns {(i,j): (km, [edge ids])}."""
    res = {}
    for i, h in enumerate(hubs):
        dist, prev = router.sssp(h["node"], blocked)
        for j in range(i + 1, len(hubs)):
            t = hubs[j]["node"]
            if t in dist:
                res[(i, j)] = (dist[t], router.path_edges(prev, t))
            else:
                res[(i, j)] = (math.inf, [])
    return res


def lane_weight(hubs, i, j):
    return hubs[i]["w"] * hubs[j]["w"]


def build_density(router, hubs, lanes):
    """Modelled density: weighted lane-km accumulated into 1-degree cells."""
    cells = defaultdict(float)
    edge_w = defaultdict(float)
    for (i, j), (km, eids) in lanes.items():
        if not eids:
            continue
        w = lane_weight(hubs, i, j)
        for e in eids:
            edge_w[e] += w
    for e, w in edge_w.items():
        pts = router.edge_coords(e)
        for a, b in zip(pts, pts[1:]):
            seg = haversine_km(a, b)
            if abs(a[0] - b[0]) > 180:
                continue
            n = max(1, int(seg // 40))
            for s in range(n):
                t = (s + 0.5) / n
                lon, lat = a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t
                cells[(math.floor(lon), math.floor(lat))] += w * seg / n
    return cells


def build_density_and_vessels(router, hubs, lanes):
    ais_path = RAW / "ais_positions.jsonl"
    if ais_path.exists():
        cells = defaultdict(float)
        latest = {}
        with ais_path.open(encoding="utf-8") as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except json.JSONDecodeError:
                    continue
                cells[(math.floor(r["lon"]), math.floor(r["lat"]))] += 1
                latest[r["mmsi"]] = r
        vessels = [
            {"id": str(m), "lon": round(r["lon"], 4), "lat": round(r["lat"], 4), "sog": r.get("sog"),
             "cog": r.get("cog"), "type": r.get("type", "unknown"), "name": r.get("name", "")}
            for m, r in latest.items()
        ]
        source, vsource = "AISStream.io snapshot (counts of position reports)", "AISStream.io snapshot"
        ts = dt.datetime.fromtimestamp(ais_path.stat().st_mtime, dt.timezone.utc).isoformat()
    else:
        cells = build_density(router, hubs, lanes)
        vessels = simulate_vessels(router, hubs, lanes)
        source = "modelled: hub-to-hub lane volumes on the marnet graph (replace with AIS via scripts/ais_snapshot.py)"
        vsource = "simulated along modelled lanes (no AIS snapshot present)"
        ts = dt.datetime.now(dt.timezone.utc).isoformat()

    mx = max(cells.values()) if cells else 1
    # log scale to 0..100
    grid = [[lon, lat, round(100 * math.log1p(v) / math.log1p(mx), 1)] for (lon, lat), v in cells.items() if v > 0]
    density = {"source": source, "cell_deg": 1, "generated": ts, "fields": ["lon", "lat", "index_0_100"], "cells": grid}
    return density, {"source": vsource, "generated": ts, "simulated": not ais_path.exists(), "vessels": vessels}


def simulate_vessels(router, hubs, lanes, n=700, seed=7):
    rng = random.Random(seed)
    items = [(lane_weight(hubs, i, j), (i, j), eids) for (i, j), (km, eids) in lanes.items() if eids]
    total = sum(w for w, _, _ in items)
    types = ["container", "tanker", "bulk", "general cargo", "lng", "ro-ro"]
    tw = [0.32, 0.27, 0.24, 0.09, 0.04, 0.04]
    out = []
    for k in range(n):
        r = rng.random() * total
        for w, ij, eids in items:
            r -= w
            if r <= 0:
                break
        pts = []
        for e in eids:
            c = router.edge_coords(e)
            pts += c if not pts else c[1:]
        # orient: edge coords may be reversed relative to travel; good enough for display
        seg = rng.randrange(len(pts) - 1)
        a, b = pts[seg], pts[seg + 1]
        if abs(a[0] - b[0]) > 180:
            continue
        t = rng.random()
        lon, lat = a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t
        if rng.random() < 0.5:
            a, b = b, a
        cog = (math.degrees(math.atan2(b[0] - a[0], b[1] - a[1])) + 360) % 360
        out.append({
            "id": f"SIM{k:04d}", "lon": round(lon, 3), "lat": round(lat, 3),
            "sog": round(rng.uniform(9, 19), 1), "cog": round(cog), "type": rng.choices(types, tw)[0],
            "name": f"Simulated {k:04d}", "lane": f"{hubs[ij[0]]['code']}-{hubs[ij[1]]['code']}",
        })
    return out


def lane_tags(router, eids):
    tags = set()
    for e in eids:
        t = router.g["edges"][e][3]
        if t >= 0:
            tags.add(router.g["tags"][t])
    return tags


def detour_via(router, eids, exclude):
    found = []
    for name, center, r in DETOUR_LANDMARKS:
        if name in exclude:
            continue
        for e in eids:
            if any(haversine_km(p, center) <= r for p in router.edge_coords(e)[::3]):
                found.append(name)
                break
    return found


def fetch_portwatch(offline):
    """30-day transit averages per corridor vs. the same window a year earlier."""
    cache = RAW / "portwatch_cache.json"
    if offline:
        return json.loads(cache.read_text()) if cache.exists() else {}
    base = "https://services9.arcgis.com/weJ1QsnbMYJlCHdG/arcgis/rest/services/Daily_Chokepoints_Data/FeatureServer/0/query"
    since = (dt.date.today() - dt.timedelta(days=420)).isoformat()
    out = {}
    for cid, c in CORRIDORS.items():
        q = {
            "where": f"portid='{c['portwatch']}' AND date >= DATE '{since}'",
            "outFields": "date,n_total,n_container,n_dry_bulk,n_general_cargo,n_roro,n_tanker,capacity",
            "orderByFields": "date ASC", "returnGeometry": "false", "resultRecordCount": "2000", "f": "json",
        }
        try:
            d = json.loads(http_get(base + "?" + urllib.parse.urlencode(q)))
            rows = [f["attributes"] for f in d.get("features", [])]
        except Exception as e:  # network or schema issue: keep going
            log(f"PortWatch {cid}: {e}")
            continue
        if not rows:
            continue
        last = dt.date.fromisoformat(rows[-1]["date"])
        cur = [r for r in rows if dt.date.fromisoformat(r["date"]) > last - dt.timedelta(days=30)]
        y0 = last - dt.timedelta(days=365)
        prev = [r for r in rows if y0 - dt.timedelta(days=30) < dt.date.fromisoformat(r["date"]) <= y0]

        def avg(rs, k):
            return round(sum(r[k] or 0 for r in rs) / len(rs), 1) if rs else None

        out[cid] = {
            "portwatch_id": c["portwatch"],
            "latest_date": rows[-1]["date"],
            "avg_daily_transits_30d": avg(cur, "n_total"),
            "avg_daily_transits_30d_year_ago": avg(prev, "n_total"),
            "avg_daily_capacity_dwt_30d": avg(cur, "capacity"),
            "mix_30d": {k[2:]: avg(cur, k) for k in ["n_container", "n_dry_bulk", "n_general_cargo", "n_roro", "n_tanker"]},
            "series_90d": [[r["date"], r["n_total"]] for r in rows[-90:]],
        }
        log(f"PortWatch {cid}: {out[cid]['avg_daily_transits_30d']} /day (yr ago {out[cid]['avg_daily_transits_30d_year_ago']})")
    RAW.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(out))
    return out


def fetch_worldbank(offline):
    """Container port traffic (TEU, IS.SHP.GOOD.TU) for exposed economies."""
    cache = RAW / "worldbank_cache.json"
    if offline:
        return json.loads(cache.read_text()) if cache.exists() else {}
    isos = sorted({i for c in CORRIDORS.values() for i in c["exposed_economies"] if i != "TWN"})
    url = ("https://api.worldbank.org/v2/country/" + ";".join(isos)
           + "/indicator/IS.SHP.GOOD.TU?format=json&per_page=2000&mrnev=1")
    out = {}
    try:
        d = json.loads(http_get(url))
        for r in d[1] or []:
            if r.get("value") is not None:
                out[r["countryiso3code"]] = {"teu": r["value"], "year": r["date"], "country": r["country"]["value"]}
        log(f"World Bank TEU: {len(out)} economies")
    except Exception as e:
        log(f"World Bank fetch failed: {e}")
    RAW.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(out))
    return out


def build_choke_points(router, hubs, base_lanes, offline):
    total_w = sum(lane_weight(hubs, i, j) for (i, j), (km, e) in base_lanes.items() if e)
    base_tags = {k: lane_tags(router, e) for k, (km, e) in base_lanes.items()}
    portwatch = fetch_portwatch(offline)
    worldbank = fetch_worldbank(offline)

    profiles = []
    raw_scores = {}
    for cid, c in CORRIDORS.items():
        # lanes that start/end at the corridor itself (e.g. Algeciras at Gibraltar) are not "transits"
        local = {i for i, h in enumerate(hubs) if haversine_km(h["lonlat"], c["center"]) < 150}
        through = [k for k, t in base_tags.items() if cid in t and not (set(k) & local)]
        share = sum(lane_weight(hubs, *k) for k in through) / total_w
        log(f"closure sim: {cid} ({len(through)} lanes)")
        closed = run_lanes(router, hubs, DEFAULT_BLOCKED | {cid})
        affected, unreachable, detours = [], [], defaultdict(float)
        for k in through:
            km0 = base_lanes[k][0]
            km1, e1 = closed[k]
            w = lane_weight(hubs, *k)
            name = f"{hubs[k[0]]['name']} - {hubs[k[1]]['name']}"
            if math.isinf(km1):
                unreachable.append({"lane": name, "weight": w})
                continue
            vias = detour_via(router, e1, exclude={c["name"]}) or ["alternative routing"]
            for v in vias:
                if not any(v == x for x in detour_via(router, base_lanes[k][1], exclude=set())):
                    detours[v] += w
            affected.append({"lane": name, "weight": w, "base_km": round(km0), "detour_km": round(km1),
                             "extra_km": round(km1 - km0), "extra_days": round((km1 - km0) / (SERVICE_SPEED_KN * KN_TO_KMH * 24), 1)})
        aw = sum(a["weight"] for a in affected) or 1
        avg_extra_days = sum(a["extra_days"] * a["weight"] for a in affected) / aw if affected else 0
        unreach_share = sum(u["weight"] for u in unreachable) / total_w
        raw_scores[cid] = (share, avg_extra_days, unreach_share)
        pw = portwatch.get(cid)
        profiles.append({
            "id": cid,
            "name": c["name"],
            "aliases": c["aliases"],
            "center": c["center"],
            "region": c["region"],
            "min_width_km": c["min_width_km"],
            "oil_mb_d_indicative": c["oil_mb_d"],
            "commodities": c["commodities"],
            "detours_text": c["detours_text"],
            "exposed_economies": [
                {"iso3": i, **worldbank.get(i, {})} for i in c["exposed_economies"]
            ],
            "transits": pw,
            "network": {
                "lane_share_pct": round(100 * share, 1),
                "lanes_through": len(through),
            },
            "closure": {
                "lanes_rerouted": len(affected),
                "lanes_unreachable": len(unreachable),
                "unreachable_share_pct": round(100 * unreach_share, 1),
                "avg_extra_days": round(avg_extra_days, 1),
                "avg_extra_km": round(sum(a["extra_km"] * a["weight"] for a in affected) / aw) if affected else 0,
                "detour_corridors": [k for k, _ in sorted(detours.items(), key=lambda x: -x[1])][:4],
                "top_rerouted": sorted(affected, key=lambda a: -a["weight"] * a["extra_km"])[:6],
                "unreachable_examples": [u["lane"] for u in sorted(unreachable, key=lambda u: -u["weight"])[:6]],
            },
        })

    # vulnerability score 0..100 (normalised across the corridor set)
    mx_share = max(s for s, _, _ in raw_scores.values()) or 1
    for p in profiles:
        share, days, unr = raw_scores[p["id"]]
        pw = p["transits"] or {}
        live = 0.0
        if pw.get("avg_daily_transits_30d") is not None and pw.get("avg_daily_transits_30d_year_ago"):
            live = max(0.0, 1 - pw["avg_daily_transits_30d"] / pw["avg_daily_transits_30d_year_ago"])
        comp = {
            "centrality": round(share / mx_share, 3),
            "detour_penalty": round(min(1.0, days / 14), 3),
            "no_alternative": round(min(1.0, unr / max(share, 1e-9)), 3),
            "live_disruption": round(live, 3),
        }
        score = 100 * (0.45 * comp["centrality"] + 0.25 * comp["detour_penalty"]
                       + 0.2 * comp["no_alternative"] + 0.1 * comp["live_disruption"])
        p["vulnerability"] = {"score": round(score), "components": comp,
                              "formula": "100*(0.45*centrality + 0.25*detour_penalty + 0.2*no_alternative + 0.1*live_disruption)"}

    return {
        "generated": dt.datetime.now(dt.timezone.utc).isoformat(),
        "method": (f"Centrality = weighted share of {len(base_lanes)} hub-to-hub lanes ({len(hubs)} hub ports) whose "
                   "shortest sea route crosses the corridor. Closure = same lanes re-routed with the corridor removed."),
        "speed_kn": SERVICE_SPEED_KN,
        "sources": ["IMF PortWatch (daily chokepoint transits)", "World Bank WDI IS.SHP.GOOD.TU",
                    "EIA World Oil Transit Chokepoints", "UNCTAD Review of Maritime Transport",
                    "searoute marnet graph"],
        "corridors": profiles,
    }


# --------------------------------------------------------------------------------------
# 4. Bathymetry grid
# --------------------------------------------------------------------------------------
def fetch_etopo(offline):
    """0.5-degree ETOPO1 samples from NOAA ERDDAP (free, no key)."""
    cache = RAW / "etopo_0p5.csv"
    if not cache.exists():
        if offline:
            sys.exit("no cached ETOPO grid; run once without --offline")
        url = ("https://coastwatch.pfeg.noaa.gov/erddap/griddap/etopo180.csv?"
               "altitude%5B(-79.75):30:(84.75)%5D%5B(-179.75):30:(179.75)%5D")
        log("downloading ETOPO1 0.5-degree subsample from NOAA ERDDAP ...")
        RAW.mkdir(parents=True, exist_ok=True)
        cache.write_bytes(http_get(url, timeout=300))
    grid = {}
    with cache.open(encoding="utf-8") as fh:
        rd = csv.reader(fh)
        next(rd), next(rd)
        for lat, lon, alt in rd:
            grid[(float(lon), float(lat))] = float(alt)
    log(f"ETOPO samples: {len(grid)}")
    return grid


def gebco_tid_fraction():
    """Fraction of directly-surveyed GEBCO TID pixels per 1-degree cell, if a TID grid exists."""
    path = RAW / "gebco_tid.nc"
    if not path.exists():
        return None
    try:
        import numpy as np
        import xarray as xr
    except ImportError:
        log("gebco_tid.nc found but xarray/numpy missing: pip install xarray netCDF4 numpy")
        return None
    ds = xr.open_dataset(path)
    tid = ds["tid"]
    lat, lon = tid["lat"].values, tid["lon"].values
    out = {}
    arr = tid.values
    li = np.floor(lat).astype(int)
    lo = np.floor(lon).astype(int)
    for la in np.unique(li):
        rows = arr[li == la]
        for ln in np.unique(lo):
            block = rows[:, lo == ln]
            ocean = block[block != 0]
            if ocean.size == 0:
                continue
            direct = np.count_nonzero((ocean >= 10) & (ocean <= 17))
            out[(int(ln), int(la))] = direct / ocean.size
    log(f"GEBCO TID cells: {len(out)}")
    return out


def build_bathymetry(etopo, density_cells, offline):
    # aggregate 0.5-degree samples into 1-degree cells
    sub = defaultdict(list)
    for (lon, lat), alt in etopo.items():
        sub[(math.floor(lon), math.floor(lat))].append(alt)

    def neighbours(lon, lat):
        vals = []
        for dx in (-0.5, 0, 0.5):
            for dy in (-0.5, 0, 0.5):
                for ox in (0.25, 0.75):
                    for oy in (0.25, 0.75):
                        v = etopo.get((lon + ox + dx, lat + oy + dy))
                        if v is not None and v < 0:
                            vals.append(v)
        return vals

    density = {(c[0], c[1]): c[2] / 100 for c in density_cells}
    tid = gebco_tid_fraction()

    cells = []
    for (lon, lat), alts in sub.items():
        ocean = [a for a in alts if a < 0]
        if len(ocean) < 2:
            continue
        depth = sum(ocean) / len(ocean)
        nb = neighbours(lon, lat)
        mean = sum(nb) / len(nb)
        rough = math.sqrt(sum((v - mean) ** 2 for v in nb) / len(nb))
        coastal = len(ocean) < len(alts) or any(
            (etopo.get((lon + dx + 0.25, lat + dy + 0.25), -1) >= 0) for dx in (-1, 0, 1) for dy in (-1, 0, 1))
        cells.append({"lon": lon, "lat": lat, "depth": depth, "rough": rough, "coastal": coastal})

    centre = lambda c: (c["lon"] + 0.5, c["lat"] + 0.5)

    if tid is not None:
        for c in cells:
            c["mapped"] = tid.get((c["lon"], c["lat"]), 0.0)
        method = "GEBCO TID grid: share of pixels with direct-survey TIDs (10-17)"
    else:
        # Proxy model, calibrated to the Seabed 2030 headline (~26% of the seafloor mapped at
        # modern resolution, 2024). Replace by adding data/raw/gebco_tid.nc.
        def h(lon, lat):
            x = math.sin(lon * 12.9898 + lat * 78.233) * 43758.5453
            return x - math.floor(x)

        for c in cells:
            lon, lat = centre(c)
            s = 0.06
            if c["depth"] > -200:
                s += 0.5
            elif c["depth"] > -1500:
                s += 0.18
            if c["coastal"]:
                s += 0.15
            s += 0.45 * density.get((c["lon"], c["lat"]), 0)
            if 35 <= lat <= 72 and -75 <= lon <= 35:   # N Atlantic / European waters
                s += 0.18
            if 20 <= lat <= 50 and (-130 <= lon <= -115 or 125 <= lon <= 150):  # US west coast, Japan
                s += 0.15
            if lat < -50:
                s -= 0.04
            if point_in_poly((lon, lat), MH370_AOI["polygon"]):
                s = 0.97
            s += (h(lon, lat) - 0.5) * 0.18
            c["mapped"] = s
        # calibrate to ~26% area-weighted mean
        target = 0.26
        for _ in range(12):
            wsum = sum(math.cos(math.radians(c["lat"] + 0.5)) for c in cells)
            mean = sum(max(0, min(1, c["mapped"])) * math.cos(math.radians(c["lat"] + 0.5)) for c in cells) / wsum
            k = target / mean
            for c in cells:
                if c["mapped"] < 0.96:
                    c["mapped"] *= k
        method = ("proxy model (depth, coast, traffic, regional survey effort) calibrated to Seabed 2030's ~26% "
                  "mapped headline; add data/raw/gebco_tid.nc for GEBCO TID-based values")

    rows = [[c["lon"], c["lat"], round(c["depth"]), round(c["rough"]), round(max(0.0, min(1.0, c["mapped"])), 2)]
            for c in cells]
    rows.sort()
    return {
        "source": "Depth: NOAA NCEI ETOPO1 via ERDDAP (0.5-degree subsample) aggregated to 1-degree. Mapped fraction: " + method,
        "method": method,
        "cell_deg": 1,
        "fields": ["lon", "lat", "mean_depth_m", "roughness_m", "mapped_fraction"],
        "areas_of_interest": [MH370_AOI],
        "cells": rows,
    }


# --------------------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--offline", action="store_true", help="no network; use data/raw caches")
    args = ap.parse_args()
    DATA.mkdir(exist_ok=True)
    RAW.mkdir(exist_ok=True)

    graph = build_graph()
    write_json("sea-graph.json", graph)
    ports = build_ports()
    write_json("ports.json", ports)

    router = Router(graph)
    hubs = sample_lanes(router, ports)
    log("routing baseline lanes ...")
    base = run_lanes(router, hubs, DEFAULT_BLOCKED)

    density, vessels = build_density_and_vessels(router, hubs, base)
    write_json("traffic-density.json", density)
    write_json("vessels.json", vessels)

    write_json("choke-points.json", build_choke_points(router, hubs, base, args.offline))

    etopo = fetch_etopo(args.offline)
    write_json("bathymetry-grid.json", build_bathymetry(etopo, density["cells"], args.offline))
    log("done")


if __name__ == "__main__":
    main()

/**
 * Bathym shared domain logic.
 *
 * Every capability lives here once and is called by both:
 *   - the browser UI, through app/api/tools/[tool]/route.ts
 *   - AI clients, through the MCP endpoint app/api/mcp/route.ts
 *
 * Data comes from data/*.json, produced offline by scripts/preprocess.py.
 * Server-only: reads files with fs.
 */
import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";

/* ------------------------------------------------------------------ types */

type LonLat = [number, number];

interface SeaGraph {
  source: string;
  tags: string[];
  default_blocked: string[];
  nodes: LonLat[];
  /** [u, v, km, tagIndex (-1 = none), flat intermediate coords] */
  edges: [number, number, number, number, number[]][];
}
interface PortsFile {
  ports: [string, string, string, number, number][];
}
interface DensityFile {
  source: string;
  generated: string;
  cells: [number, number, number][];
}
interface BathyFile {
  source: string;
  method: string;
  cells: [number, number, number, number, number][];
  areas_of_interest: { id: string; name: string; note: string; polygon: LonLat[] }[];
}
export interface CorridorProfile {
  id: string;
  name: string;
  aliases: string[];
  center: LonLat;
  region: string;
  min_width_km: number;
  oil_mb_d_indicative: number | null;
  commodities: { name: string; note: string }[];
  detours_text: string;
  exposed_economies: { iso3: string; teu?: number; year?: string; country?: string }[];
  transits: null | {
    portwatch_id: string;
    latest_date: string;
    avg_daily_transits_30d: number | null;
    avg_daily_transits_30d_year_ago: number | null;
    avg_daily_capacity_dwt_30d: number | null;
    mix_30d: Record<string, number | null>;
    series_90d: [string, number][];
  };
  network: { lane_share_pct: number; lanes_through: number };
  closure: {
    lanes_rerouted: number;
    lanes_unreachable: number;
    unreachable_share_pct: number;
    avg_extra_days: number;
    avg_extra_km: number;
    detour_corridors: string[];
    top_rerouted: { lane: string; base_km: number; detour_km: number; extra_km: number; extra_days: number }[];
    unreachable_examples: string[];
  };
  vulnerability: { score: number; components: Record<string, number>; formula: string };
}
interface ChokeFile {
  generated: string;
  method: string;
  speed_kn: number;
  sources: string[];
  corridors: CorridorProfile[];
}
export interface Vessel {
  id: string;
  lon: number;
  lat: number;
  sog: number | null;
  cog: number | null;
  type: string;
  name: string;
}
interface VesselsFile {
  source: string;
  generated: string;
  simulated: boolean;
  vessels: Vessel[];
}

/* ------------------------------------------------------------------ data loading */

const DATA_DIR = path.join(process.cwd(), "data");
const cache = new Map<string, unknown>();
function load<T>(file: string): T {
  if (!cache.has(file)) cache.set(file, JSON.parse(readFileSync(path.join(DATA_DIR, file), "utf8")));
  return cache.get(file) as T;
}

/* ------------------------------------------------------------------ geo helpers */

const R_KM = 6371.0088;
const KM_PER_NM = 1.852;
const toRad = (d: number) => (d * Math.PI) / 180;

export function haversineKm(a: LonLat, b: LonLat): number {
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Make longitudes continuous so a path can cross the antimeridian without wrapping. */
function unwrap(coords: LonLat[]): LonLat[] {
  const out: LonLat[] = [];
  let offset = 0;
  coords.forEach((c, i) => {
    if (i > 0) {
      const prev = coords[i - 1][0];
      const d = c[0] - prev;
      if (d > 180) offset -= 360;
      else if (d < -180) offset += 360;
    }
    out.push([+(c[0] + offset).toFixed(4), c[1]]);
  });
  return out;
}

const cellArea = (lat: number) => 111.32 * 111.32 * Math.cos(toRad(lat + 0.5)); // 1-degree cell, km²

/* ------------------------------------------------------------------ routing graph */

interface Graph {
  data: SeaGraph;
  adj: { to: number; km: number; tag: string | null; edge: number }[][];
  edgeDensity: Float32Array; // 0..100 mean traffic index along each edge
}
let graph: Graph | null = null;

function densityLookup(): Map<string, number> {
  const key = "__densityMap";
  if (!cache.has(key)) {
    const m = new Map<string, number>();
    for (const [lon, lat, v] of load<DensityFile>("traffic-density.json").cells) m.set(`${lon},${lat}`, v);
    cache.set(key, m);
  }
  return cache.get(key) as Map<string, number>;
}
const densityAt = (p: LonLat) => densityLookup().get(`${Math.floor(p[0])},${Math.floor(p[1])}`) ?? 0;

function edgeCoords(g: SeaGraph, e: number): LonLat[] {
  const [u, v, , , flat] = g.edges[e];
  const pts: LonLat[] = [g.nodes[u]];
  for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
  pts.push(g.nodes[v]);
  return pts;
}

function getGraph(): Graph {
  if (graph) return graph;
  const data = load<SeaGraph>("sea-graph.json");
  const adj: Graph["adj"] = data.nodes.map(() => []);
  const edgeDensity = new Float32Array(data.edges.length);
  data.edges.forEach(([u, v, km, t], i) => {
    const tag = t >= 0 ? data.tags[t] : null;
    adj[u].push({ to: v, km, tag, edge: i });
    adj[v].push({ to: u, km, tag, edge: i });
    const pts = edgeCoords(data, i);
    edgeDensity[i] = pts.reduce((s, p) => s + densityAt(p), 0) / pts.length;
  });
  graph = { data, adj, edgeDensity };
  return graph;
}

function nearestNode(p: LonLat): { node: number; km: number } {
  const { data } = getGraph();
  let best = Infinity;
  let node = -1;
  // cheap pre-filter on degrees before haversine
  data.nodes.forEach((n, i) => {
    if (Math.abs(n[1] - p[1]) > 15) return;
    const d = haversineKm(p, n);
    if (d < best) {
      best = d;
      node = i;
    }
  });
  if (node < 0) data.nodes.forEach((n, i) => {
    const d = haversineKm(p, n);
    if (d < best) { best = d; node = i; }
  });
  return { node, km: best };
}

/** Binary-heap Dijkstra. cost = km * (1 + congestionWeight * density/100). */
function shortestPath(src: number, dst: number, blocked: Set<string>, congestionWeight = 0) {
  const g = getGraph();
  const n = g.data.nodes.length;
  const dist = new Float64Array(n).fill(Infinity);
  const prevEdge = new Int32Array(n).fill(-1);
  const prevNode = new Int32Array(n).fill(-1);
  const heap: [number, number][] = [];
  const push = (item: [number, number]) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = (): [number, number] => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  dist[src] = 0;
  push([0, src]);
  while (heap.length) {
    const [d, u] = pop();
    if (u === dst) break;
    if (d > dist[u]) continue;
    for (const e of g.adj[u]) {
      if (e.tag && blocked.has(e.tag)) continue;
      const cost = e.km * (1 + congestionWeight * (g.edgeDensity[e.edge] / 100));
      const nd = d + cost;
      if (nd < dist[e.to]) {
        dist[e.to] = nd;
        prevEdge[e.to] = e.edge;
        prevNode[e.to] = u;
        push([nd, e.to]);
      }
    }
  }
  if (!isFinite(dist[dst])) return null;
  // rebuild ordered coordinates
  const edges: number[] = [];
  const nodesSeq: number[] = [dst];
  for (let v = dst; v !== src; v = prevNode[v]) {
    edges.push(prevEdge[v]);
    nodesSeq.push(prevNode[v]);
  }
  edges.reverse();
  nodesSeq.reverse();
  const coords: LonLat[] = [];
  let km = 0;
  const tags = new Set<string>();
  edges.forEach((e, i) => {
    let pts = edgeCoords(g.data, e);
    if (g.data.edges[e][0] !== nodesSeq[i]) pts = pts.reverse();
    coords.push(...(coords.length ? pts.slice(1) : pts));
    km += g.data.edges[e][2];
    const t = g.data.edges[e][3];
    if (t >= 0) tags.add(g.data.tags[t]);
  });
  return { coords, km, tags: [...tags] };
}

/* ------------------------------------------------------------------ places */

export interface Place {
  name: string;
  locode?: string;
  country?: string;
  lon: number;
  lat: number;
}

/** Resolve "lon,lat", a UN/LOCODE (e.g. "SGSIN") or a port name ("Rotterdam"). */
export function resolvePlace(input: string | { lon: number; lat: number }): Place {
  if (typeof input !== "string") return { name: `${input.lon.toFixed(3)}, ${input.lat.toFixed(3)}`, ...input };
  const s = input.trim();
  const m = s.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (m) {
    const lon = +m[1], lat = +m[2];
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Error(`Coordinates out of range: "${s}" (expected "lon,lat")`);
    return { name: `${lon}, ${lat}`, lon, lat };
  }
  const ports = load<PortsFile>("ports.json").ports;
  const q = s.toLowerCase();
  const hit =
    ports.find((p) => p[0].toLowerCase() === q) ??
    ports.find((p) => p[1].toLowerCase() === q) ??
    ports.find((p) => p[1].toLowerCase().startsWith(q)) ??
    ports.find((p) => p[1].toLowerCase().includes(q));
  if (!hit) throw new Error(`Unknown place "${s}". Use a port name, a UN/LOCODE like "NLRTM", or "lon,lat".`);
  return { name: hit[1], locode: hit[0], country: hit[2].replace(/_/g, " "), lon: hit[3], lat: hit[4] };
}

export function searchPorts(query: string, limit = 8): Place[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return load<PortsFile>("ports.json")
    .ports.filter((p) => p[1].toLowerCase().includes(q) || p[0].toLowerCase() === q)
    .sort((a, b) => +!a[1].toLowerCase().startsWith(q) - +!b[1].toLowerCase().startsWith(q))
    .slice(0, limit)
    .map((p) => ({ name: p[1], locode: p[0], country: p[2].replace(/_/g, " "), lon: p[3], lat: p[4] }));
}

/* ------------------------------------------------------------------ 1. Safe routes */

export interface SafeRouteInput {
  origin: string | { lon: number; lat: number };
  destination: string | { lon: number; lat: number };
  avoid_choke_points?: boolean;
  /** Avoid only these corridor ids (e.g. ["suez","bab_el_mandeb"]). Overrides avoid_choke_points. */
  avoid_corridors?: string[];
  /** 0 = shortest distance, 1 = strongly prefer quieter water. */
  congestion_weight?: number;
  speed_knots?: number;
}

export function getSafeRoute(input: SafeRouteInput) {
  const choke = load<ChokeFile>("choke-points.json");
  const corridorIds = choke.corridors.map((c) => c.id);
  const origin = resolvePlace(input.origin);
  const destination = resolvePlace(input.destination);
  const speed = input.speed_knots ?? 14;
  const cw = Math.max(0, Math.min(1, input.congestion_weight ?? 0));
  const avoid = input.avoid_corridors?.length
    ? input.avoid_corridors.map((a) => findCorridor(a).id)
    : input.avoid_choke_points
      ? corridorIds
      : [];

  const g = getGraph();
  const a = nearestNode([origin.lon, origin.lat]);
  const b = nearestNode([destination.lon, destination.lat]);
  const baseBlocked = new Set(g.data.default_blocked);
  const blocked = new Set([...baseBlocked, ...avoid]);

  const route = shortestPath(a.node, b.node, blocked, cw);
  const baseline = avoid.length || cw ? shortestPath(a.node, b.node, baseBlocked, 0) : null;

  if (!route) {
    // a corridor is unavoidable if blocking it alone already disconnects the endpoints
    const needed = (baseline?.tags.filter((t) => avoid.includes(t)) ?? []).filter(
      (t) => !shortestPath(a.node, b.node, new Set([...baseBlocked, t])),
    );
    return {
      ok: false as const,
      origin,
      destination,
      avoided: avoid,
      message: `No sea route avoids ${needed.length ? needed.map(corridorName).join(", ") : "the requested corridors"}. ` +
        `The destination is only reachable through ${needed.length === 1 ? "it" : "them"}.`,
      unavoidable_corridors: needed,
    };
  }

  const coords: LonLat[] = [[origin.lon, origin.lat], ...route.coords, [destination.lon, destination.lat]];
  const totalKm = route.km + a.km + b.km;

  // traffic density profile, sampled roughly every 100 km
  const samples: { km: number; index: number; lon: number; lat: number }[] = [];
  let along = 0;
  for (let i = 1; i < coords.length; i++) {
    const seg = haversineKm(coords[i - 1], coords[i]);
    const steps = Math.max(1, Math.round(seg / 100));
    for (let s = 0; s < steps; s++) {
      const t = (s + 0.5) / steps;
      let dLon = coords[i][0] - coords[i - 1][0];
      if (dLon > 180) dLon -= 360;
      if (dLon < -180) dLon += 360;
      const p: LonLat = [coords[i - 1][0] + dLon * t, coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t];
      samples.push({ km: Math.round(along + seg * t), index: densityAt(p), lon: +p[0].toFixed(2), lat: +p[1].toFixed(2) });
    }
    along += seg;
  }
  const mean = samples.reduce((s, x) => s + x.index, 0) / Math.max(1, samples.length);
  const max = samples.reduce((m, x) => Math.max(m, x.index), 0);
  const busiest = [...samples].sort((p, q) => q.index - p.index)[0];
  const days = totalKm / (speed * KM_PER_NM * 24);
  const crossed = route.tags.filter((t) => corridorIds.includes(t));

  const feature = {
    type: "Feature" as const,
    geometry: { type: "LineString" as const, coordinates: unwrap(coords) },
    properties: {
      origin: origin.name,
      destination: destination.name,
      distance_km: Math.round(totalKm),
      choke_points: crossed,
    },
  };

  return {
    ok: true as const,
    origin,
    destination,
    avoided: avoid,
    route: feature,
    distance_km: Math.round(totalKm),
    distance_nm: Math.round(totalKm / KM_PER_NM),
    est_days: +days.toFixed(1),
    speed_knots: speed,
    choke_points_crossed: crossed.map((id) => ({ id, name: corridorName(id) })),
    traffic: {
      mean_index: +mean.toFixed(1),
      max_index: +max.toFixed(1),
      level: mean > 55 ? "high" : mean > 30 ? "moderate" : "low",
      busiest_point: busiest ? { lon: busiest.lon, lat: busiest.lat, index: busiest.index, km_from_origin: busiest.km } : null,
      profile: samples.filter((_, i) => i % Math.max(1, Math.ceil(samples.length / 60)) === 0).map((s) => [s.km, s.index]),
      source: load<DensityFile>("traffic-density.json").source,
    },
    comparison: baseline
      ? {
          shortest_km: Math.round(baseline.km + a.km + b.km),
          extra_km: Math.round(totalKm - (baseline.km + a.km + b.km)),
          extra_days: +((totalKm - (baseline.km + a.km + b.km)) / (speed * KM_PER_NM * 24)).toFixed(1),
          shortest_crosses: baseline.tags.filter((t) => corridorIds.includes(t)).map(corridorName),
        }
      : null,
    notes: [
      "Routes follow the searoute marnet network; they are planning-grade, not for navigation.",
      a.km > 150 || b.km > 150 ? "An endpoint is far from the sea network; check the coordinates." : null,
    ].filter(Boolean),
  };
}

/* ------------------------------------------------------------------ 2. Bathymetry gaps */

export interface BBox {
  min_lon: number;
  min_lat: number;
  max_lon: number;
  max_lat: number;
}

export function getBathymetryGaps(bbox: BBox, opts: { gap_threshold?: number; max_polygons?: number } = {}) {
  const { min_lon, min_lat, max_lon, max_lat } = bbox;
  if (min_lat >= max_lat) throw new Error("min_lat must be less than max_lat");
  const thr = opts.gap_threshold ?? 0.3;
  const maxPoly = opts.max_polygons ?? 2500;
  const bathy = load<BathyFile>("bathymetry-grid.json");
  const crosses = min_lon > max_lon; // bbox spans the antimeridian
  const inLon = (lon: number) => (crosses ? lon + 1 > min_lon || lon < max_lon : lon + 1 > min_lon && lon < max_lon);

  const cells = bathy.cells.filter(([lon, lat]) => inLon(lon) && lat + 1 > min_lat && lat < max_lat);
  if (!cells.length) {
    return { ok: false as const, message: "No ocean cells in this bounding box.", bbox };
  }

  let area = 0, mappedArea = 0, gapArea = 0, depthW = 0, roughW = 0, deepest = 0, shallowest = -Infinity;
  const gaps: [number, number, number, number, number][] = [];
  for (const c of cells) {
    const [lon, lat, depth, rough, mapped] = c;
    const a = cellArea(lat);
    area += a;
    mappedArea += a * mapped;
    depthW += a * depth;
    roughW += a * rough;
    deepest = Math.min(deepest, depth);
    shallowest = Math.max(shallowest, depth);
    if (mapped < thr) {
      gapArea += a;
      gaps.push(c);
    }
  }
  const coverage = mappedArea / area;
  const meanRough = roughW / area;

  // aggregate gap cells into coarser blocks if there are too many polygons
  let step = 1;
  while (gaps.length / (step * step) > maxPoly) step *= 2;
  const blocks = new Map<string, { lon: number; lat: number; n: number; depth: number; rough: number; mapped: number }>();
  for (const [lon, lat, depth, rough, mapped] of gaps) {
    const bl = Math.floor(lon / step) * step, bt = Math.floor(lat / step) * step;
    const k = `${bl},${bt}`;
    const b = blocks.get(k) ?? { lon: bl, lat: bt, n: 0, depth: 0, rough: 0, mapped: 0 };
    b.n++; b.depth += depth; b.rough += rough; b.mapped += mapped;
    blocks.set(k, b);
  }
  const features = [...blocks.values()].map((b) => ({
    type: "Feature" as const,
    geometry: {
      type: "Polygon" as const,
      coordinates: [[[b.lon, b.lat], [b.lon + step, b.lat], [b.lon + step, b.lat + step], [b.lon, b.lat + step], [b.lon, b.lat]]],
    },
    properties: {
      mapped_pct: Math.round((100 * b.mapped) / b.n),
      mean_depth_m: Math.round(b.depth / b.n),
      roughness_m: Math.round(b.rough / b.n),
      cell_deg: step,
    },
  }));

  const aois = bathy.areas_of_interest.filter((a) =>
    a.polygon.some(([x, y]) => inLon(Math.floor(x)) && y >= min_lat && y <= max_lat),
  );

  return {
    ok: true as const,
    bbox,
    area_km2: Math.round(area),
    coverage_pct: +(100 * coverage).toFixed(1),
    unmapped_pct: +(100 * (1 - coverage)).toFixed(1),
    gap_area_km2: Math.round(gapArea),
    gap_area_pct: +((100 * gapArea) / area).toFixed(1),
    depth: {
      mean_m: Math.round(depthW / area),
      deepest_m: Math.round(deepest),
      shallowest_m: Math.round(shallowest),
    },
    terrain: {
      roughness_m: Math.round(meanRough),
      class: meanRough < 120 ? "smooth (abyssal plain / shelf)" : meanRough < 350 ? "moderate relief" : "rugged (ridges, seamounts, trenches)",
    },
    survey_status: coverage >= 0.7 ? "well surveyed" : coverage >= 0.3 ? "partially surveyed" : "largely unmapped / low resolution",
    gap_threshold: thr,
    gaps: { type: "FeatureCollection" as const, features },
    areas_of_interest: aois.map((a) => ({ id: a.id, name: a.name, note: a.note })),
    source: bathy.source,
  };
}

/** Cells for the map layer (ocean only, all fields). */
export function getBathymetryCells() {
  const b = load<BathyFile>("bathymetry-grid.json");
  return { source: b.source, cells: b.cells, areas_of_interest: b.areas_of_interest };
}

/* ------------------------------------------------------------------ 3. Choke points */

function corridors() {
  return load<ChokeFile>("choke-points.json");
}

function findCorridor(id: string): CorridorProfile {
  const q = id.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const list = corridors().corridors;
  const hit =
    list.find((c) => c.id === q) ??
    list.find((c) => c.aliases.some((a) => a.replace(/[\s-]+/g, "_") === q)) ??
    list.find((c) => c.name.toLowerCase().replace(/[\s-]+/g, "_").includes(q));
  if (!hit) throw new Error(`Unknown corridor "${id}". Known: ${list.map((c) => c.id).join(", ")}`);
  return hit;
}
const corridorName = (id: string) => corridors().corridors.find((c) => c.id === id)?.name ?? id;

export function listChokePoints() {
  const f = corridors();
  return {
    generated: f.generated,
    corridors: f.corridors.map((c) => ({
      id: c.id,
      name: c.name,
      center: c.center,
      vulnerability: c.vulnerability.score,
      lane_share_pct: c.network.lane_share_pct,
      transits_30d: c.transits?.avg_daily_transits_30d ?? null,
      transits_change_pct: transitChange(c),
    })),
  };
}

function transitChange(c: CorridorProfile): number | null {
  const t = c.transits;
  if (!t?.avg_daily_transits_30d_year_ago || t.avg_daily_transits_30d == null) return null;
  return Math.round((100 * (t.avg_daily_transits_30d - t.avg_daily_transits_30d_year_ago)) / t.avg_daily_transits_30d_year_ago);
}

export function analyzeChokePoint(input: { corridor_id: string }) {
  const f = corridors();
  const c = findCorridor(input.corridor_id);
  const change = transitChange(c);
  const status =
    change == null ? "no live transit data"
    : change <= -50 ? "severely disrupted"
    : change <= -20 ? "disrupted"
    : change >= 15 ? "above normal (possible diversion inflow)"
    : "normal";
  const noAlt = c.closure.lanes_rerouted === 0 && c.closure.lanes_unreachable > 0;

  return {
    id: c.id,
    name: c.name,
    region: c.region,
    center: c.center,
    min_width_km: c.min_width_km,
    vulnerability: c.vulnerability,
    centrality: {
      lane_share_pct: c.network.lane_share_pct,
      lanes_through: c.network.lanes_through,
      explanation: f.method,
    },
    live_transits: c.transits
      ? {
          status,
          change_vs_year_ago_pct: change,
          avg_daily_30d: c.transits.avg_daily_transits_30d,
          avg_daily_30d_year_ago: c.transits.avg_daily_transits_30d_year_ago,
          vessel_mix_30d: c.transits.mix_30d,
          latest_date: c.transits.latest_date,
          series_90d: c.transits.series_90d,
          source: "IMF PortWatch",
        }
      : null,
    commodities: c.commodities,
    oil_mb_d_indicative: c.oil_mb_d_indicative,
    exposed_economies: c.exposed_economies,
    detours: {
      summary: c.detours_text,
      modelled_detour_corridors: c.closure.detour_corridors,
    },
    closure_simulation: {
      headline: noAlt
        ? `Closing ${c.name} leaves ${c.closure.lanes_unreachable} modelled lanes with no sea alternative (${c.closure.unreachable_share_pct}% of weighted lane volume).`
        : `Closing ${c.name} reroutes ${c.closure.lanes_rerouted} modelled lanes, adding about ${c.closure.avg_extra_days} days (${c.closure.avg_extra_km.toLocaleString()} km) on average at ${f.speed_kn} kn.`,
      ...c.closure,
    },
    data_as_of: f.generated,
    sources: f.sources,
  };
}

/* ------------------------------------------------------------------ map layers */

export function getVessels() {
  return load<VesselsFile>("vessels.json");
}
export function getTrafficDensity() {
  return load<DensityFile>("traffic-density.json");
}

/**
 * Live Ocean Hazards: what is happening on the oceans right now that matters to shipping.
 *
 * Three free, keyless, global feeds, fetched server-side and cached in memory:
 *  - GDACS (EC JRC / UN OCHA): active tropical cyclones with track, forecast cone and wind swaths.
 *  - Open-Meteo marine + weather APIs: current waves, wind, visibility and currents at each choke point (model data).
 *  - NOAA OSMC (WMO GTS reports): measured observations from moored and drifting buoys, ships and coastal stations
 *    worldwide, merged with NOAA NDBC, which adds detail (gusts, wave period) for the stations it runs.
 * Each choke point gets a status (calm / watch / rough / severe) from those inputs and its distance to any storm's
 * forecast track. Every source degrades independently: a failure keeps the last good result, flagged stale.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { unstable_cache } from "next/cache";
import { after } from "next/server";

type LngLat = [number, number];
type Ring = LngLat[];

export type Level = "calm" | "watch" | "rough" | "severe";

export interface Storm {
  id: string;
  name: string;
  alert: "Green" | "Orange" | "Red";
  max_wind_kmh: number | null;
  severity: string;
  position: LngLat;
  updated: string;
  report_url: string;
  /** track segments; forecast segments are drawn differently */
  track: { path: LngLat[]; forecast: boolean; category: string }[];
  /** overall wind swaths (past + forecast), outer ring only */
  swaths: { kmh: number; ring: Ring }[];
  cone: Ring | null;
  /** ports inside the forecast 60 km/h wind radii */
  ports_in_path: { name: string; country: string }[];
  ports_in_path_count: number;
}

export interface ChokeStatus {
  id: string;
  name: string;
  center: LngLat;
  level: Level;
  reasons: string[];
  wave_m: number | null;
  wave_period_s: number | null;
  wave_dir: number | null;
  current_kmh: number | null;
  sst_c: number | null;
  wind_kmh: number | null;
  gust_kmh: number | null;
  wind_dir: number | null;
  visibility_km: number | null;
  nearest_storm: { name: string; km: number; in_forecast_wind: boolean } | null;
  transits: { avg_30d: number; yoy_pct: number | null; latest_date: string } | null;
}

/** One observing platform's latest report: a moored or drifting buoy, ship or coastal station. */
export interface Buoy {
  id: string;
  /** e.g. "Moored buoy", "Drifting buoy", "Ship", "Coastal station" */
  type: string;
  country: string | null;
  source: "NDBC" | "OSMC";
  lon: number;
  lat: number;
  t: number;
  wind_dir: number | null;
  wind_kn: number | null;
  gust_kn: number | null;
  wave_m: number | null;
  wave_period_s: number | null;
  pressure_hpa: number | null;
  air_c: number | null;
  water_c: number | null;
}

export interface HazardSource {
  name: string;
  ok: boolean;
  stale: boolean;
  updated: string | null;
  note?: string;
  attribution: string;
  url: string;
}

export interface OceanHazards {
  generated: string;
  poll_after_s: number;
  storms: Storm[];
  chokepoints: ChokeStatus[];
  buoys: Buoy[];
  sources: HazardSource[];
}

const UA = "Bathym/0.1 (open-source maritime viewer)";
const DATA_DIR = path.join(process.cwd(), "data");
const STORM_TTL = 15 * 60_000;
const SEA_TTL = 20 * 60_000;
const BUOY_TTL = 15 * 60_000;

// ---------- geometry helpers ----------
const R_KM = 6371;
function haversineKm([lon1, lat1]: LngLat, [lon2, lat2]: LngLat) {
  const toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR;
  const dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}
function inRing([x, y]: LngLat, ring: Ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function bbox(ring: Ring): [number, number, number, number] {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const [x, y] of ring) {
    if (x < a) a = x;
    if (y < b) b = y;
    if (x > c) c = x;
    if (y > d) d = y;
  }
  return [a, b, c, d];
}
/** Keep at most `max` vertices and 3 decimals: GDACS rings are far denser than a world map needs. */
function thin(ring: Ring, max = 140): Ring {
  const step = Math.max(1, Math.ceil(ring.length / max));
  const out: Ring = [];
  for (let i = 0; i < ring.length; i += step) out.push([+ring[i][0].toFixed(3), +ring[i][1].toFixed(3)]);
  if (out.length && (out[0][0] !== out[out.length - 1][0] || out[0][1] !== out[out.length - 1][1])) out.push(out[0]);
  return out;
}
function degenerate(ring: Ring) {
  const [a, b, c, d] = bbox(ring);
  return c - a < 1e-3 && d - b < 1e-3;
}

// ---------- local reference data ----------
interface Corridor {
  id: string;
  name: string;
  center: LngLat;
  transits?: { latest_date: string; avg_daily_transits_30d: number; avg_daily_transits_30d_year_ago?: number | null };
}
let corridorsCache: Corridor[] | null = null;
function corridors(): Corridor[] {
  if (!corridorsCache) {
    const d = JSON.parse(readFileSync(path.join(DATA_DIR, "choke-points.json"), "utf8")) as { corridors: Corridor[] };
    corridorsCache = d.corridors;
  }
  return corridorsCache;
}
let portsCache: { name: string; country: string; p: LngLat }[] | null = null;
function ports() {
  if (!portsCache) {
    const d = JSON.parse(readFileSync(path.join(DATA_DIR, "ports.json"), "utf8")) as { ports: [string, string, string, number, number][] };
    portsCache = d.ports.map(([, name, country, lon, lat]) => ({ name, country: country.replace(/_/g, " "), p: [lon, lat] as LngLat }));
  }
  return portsCache;
}

// ---------- tiny per-source cache ----------
interface Slot<T> { value: T | null; at: number; ok: boolean; note?: string; stale: boolean }
function slot<T>(): Slot<T> {
  return { value: null, at: 0, ok: false, stale: false };
}
async function refresh<T>(s: Slot<T>, ttl: number, load: () => Promise<T>) {
  if (s.value && Date.now() - s.at < ttl) return;
  try {
    s.value = await load();
    s.at = Date.now();
    s.ok = true;
    s.stale = false;
    s.note = undefined;
  } catch (e) {
    s.ok = false;
    s.stale = s.value != null;
    s.note = e instanceof Error ? e.message : String(e);
    // retry sooner than the TTL, but not on every request
    if (s.value) s.at = Date.now() - ttl + 2 * 60_000;
  }
}
async function getJson<T>(url: string, timeout = 12_000): Promise<T> {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(timeout), cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

// ---------- GDACS tropical cyclones ----------
interface GdacsFeature {
  geometry: { type: string; coordinates: unknown };
  properties: Record<string, unknown> & {
    eventtype?: string;
    eventid?: number;
    episodeid?: number;
    eventname?: string;
    alertlevel?: string;
    iscurrent?: string;
    datemodified?: string;
    todate?: string;
    Class?: string;
    polygonlabel?: string;
    featuretype?: string;
    key?: string;
    forecast?: boolean;
    severitydata?: { severity?: number; severitytext?: string; severityunit?: string };
    url?: { geometry?: string; report?: string };
  };
}

/** GDACS keys forecast steps as MMddHHmm; the year comes from the event dates. */
function keyTime(key: string, yearHint: number) {
  const mo = +key.slice(0, 2), d = +key.slice(2, 4), h = +key.slice(4, 6), mi = +key.slice(6, 8);
  let t = Date.UTC(yearHint, mo - 1, d, h, mi);
  if (t - Date.now() > 180 * 86_400_000) t = Date.UTC(yearHint - 1, mo - 1, d, h, mi);
  return t;
}

/** GDACS's RSS is the fast, reliable index of current events (its JSON event API can take 30 s+ or time out). */
function parseRss(xml: string) {
  const tag = (item: string, name: string) => {
    const m = item.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
    return m ? m[1].trim() : "";
  };
  const attr = (item: string, name: string, a: string) => item.match(new RegExp(`<${name}[^>]*\\s${a}="([^"]*)"`))?.[1] ?? "";
  const unescape = (t: string) => t.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map((m) => m[1])
    .filter((it) => tag(it, "gdacs:eventtype") === "TC")
    .map((it) => {
      const sevText = unescape(tag(it, "gdacs:severity"));
      const current = sevText.match(/maximum wind speed of (\d+) km\/h/);
      return {
        eventid: tag(it, "gdacs:eventid"),
        episodeid: tag(it, "gdacs:episodeid"),
        name: tag(it, "gdacs:eventname") || "Tropical cyclone",
        alert: tag(it, "gdacs:alertlevel"),
        iscurrent: tag(it, "gdacs:iscurrent") === "true",
        todate: Date.parse(tag(it, "gdacs:todate")),
        modified: tag(it, "gdacs:datemodified"),
        severity: sevText,
        wind: current ? +current[1] : Math.round(+attr(it, "gdacs:severity", "value")) || null,
        lat: +tag(it, "geo:lat"),
        lon: +tag(it, "geo:long"),
      };
    });
}

interface StormGeometry {
  position: LngLat | null;
  track: Storm["track"];
  swaths: Storm["swaths"];
  cone: Ring | null;
  radii: Ring[];
}
/**
 * Geometry downloads are slow (10-40 s, ~0.5 MB each), so they never block a response for long, and are cached twice:
 * in memory, and in Next's data cache, which serverless instances share (on Vercel, memory alone is per instance).
 * Failures throw, so they are never stored in the shared cache.
 */
const downloadGeometry = unstable_cache(
  async (eventid: string, episodeid: string, year: number) => {
    const geo = await getJson<{ features: GdacsFeature[] }>(
      `https://www.gdacs.org/gdacsapi/api/polygons/getgeometry?eventtype=TC&eventid=${eventid}&episodeid=${episodeid}`,
      40_000,
    );
    return parseGeometry(geo.features, year);
  },
  ["gdacs-geometry-v1"],
  { revalidate: 6 * 3600 },
);
/** Serverless hosts may freeze the function once it has responded; after() keeps it alive until the download is done. */
function finishInBackground(work: Promise<unknown>) {
  try {
    after(() => work.then(() => undefined, () => undefined));
  } catch {
    // outside a request (e.g. a script): the process stays up by itself
  }
}
const geometryCache = new Map<string, { at: number; promise: Promise<StormGeometry | null>; value?: StormGeometry | null }>();
function stormGeometry(eventid: string, episodeid: string, year: number) {
  const key = `${eventid}/${episodeid}`;
  const hit = geometryCache.get(key);
  if (hit && (hit.value !== null || Date.now() - hit.at < 90_000)) return hit;
  const entry: { at: number; promise: Promise<StormGeometry | null>; value?: StormGeometry | null } = { at: Date.now(), promise: Promise.resolve(null) };
  entry.promise = downloadGeometry(eventid, episodeid, year)
    .catch(() => null)
    .then((v) => (entry.value = v));
  geometryCache.set(key, entry);
  for (const k of geometryCache.keys()) if (k.startsWith(`${eventid}/`) && k !== key) geometryCache.delete(k);
  return entry;
}

function parseGeometry(features: GdacsFeature[], year: number): StormGeometry {
  const g0: StormGeometry = { position: null, track: [], swaths: [], cone: null, radii: [] };
  for (const f of features) {
    const fp = f.properties;
    const cls = String(fp.Class ?? "");
    const g = f.geometry;
    if (cls === "Point_Centroid" && g.type === "Point") g0.position = g.coordinates as LngLat;
    else if (cls.startsWith("Line_Line") && g.type === "LineString") {
      g0.track.push({ path: (g.coordinates as LngLat[]).map(([x, y]) => [x, y]), forecast: fp.forecast === true, category: String(fp.polygonlabel ?? "") });
    } else if (cls === "Poly_Cones" && g.type === "Polygon") {
      g0.cone = thin((g.coordinates as Ring[])[0], 200);
    } else if (/^Poly_(Green|Orange|Red)$/.test(cls) && g.type === "Polygon") {
      const ring = (g.coordinates as Ring[])[0];
      if (!ring?.length || degenerate(ring)) continue;
      if (fp.featuretype === "WindRadii") {
        // per-time-step forecast radii: keep the 60 km/h ones still ahead of us for the threat checks
        if (cls === "Poly_Green" && fp.key && keyTime(fp.key, year) >= Date.now() - 6 * 3_600_000) g0.radii.push(ring);
      } else {
        const kmh = parseInt(String(fp.polygonlabel ?? ""), 10);
        if (kmh) g0.swaths.push({ kmh, ring: thin(ring, 220) });
      }
    }
  }
  g0.swaths.sort((a, b) => a.kmh - b.kmh);
  return g0;
}

/** pending: still downloading; failed: the last attempt failed and will be retried; ready: every storm has its shape */
let geometry: "ready" | "pending" | "failed" = "ready";
const GEOMETRY_RETRY = { pending: 25_000, failed: 2 * 60_000 };
async function loadStorms(): Promise<Storm[]> {
  const r = await fetch("https://www.gdacs.org/xml/rss.xml", { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20_000), cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  // "current" in GDACS can linger for days after the last advisory; require an advisory in the last 36 h
  const events = parseRss(await r.text()).filter((e) => e.iscurrent && Number.isFinite(e.todate) && Date.now() - e.todate < 36 * 3_600_000);
  let pending = false, failed = false;
  const storms = await Promise.all(
    events.map(async (e): Promise<Storm> => {
      const geo = stormGeometry(e.eventid, e.episodeid, new Date(e.todate).getUTCFullYear());
      // wait briefly for the geometry; if it is still downloading, ship the position now and the rest next poll
      const g = geo.value !== undefined ? geo.value : await Promise.race([geo.promise, new Promise<undefined>((res) => setTimeout(res, 8_000))]);
      if (g === undefined) {
        pending = true;
        finishInBackground(geo.promise);
      } else if (g === null) failed = true;
      const radii = g?.radii ?? [];
      const boxes = radii.map(bbox);
      const hit = ports().filter(({ p: pt }) =>
        radii.some((ring, i) => pt[0] >= boxes[i][0] && pt[0] <= boxes[i][2] && pt[1] >= boxes[i][1] && pt[1] <= boxes[i][3] && inRing(pt, ring)),
      );
      const storm: Storm & { _radii?: Ring[] } = {
        id: e.eventid,
        name: e.name,
        alert: (["Green", "Orange", "Red"].includes(e.alert) ? e.alert : "Green") as Storm["alert"],
        max_wind_kmh: e.wind,
        severity: e.severity,
        position: g?.position ?? [e.lon, e.lat],
        updated: new Date(e.modified).toISOString(),
        report_url: `https://www.gdacs.org/report.aspx?eventtype=TC&eventid=${e.eventid}`,
        track: g?.track ?? [],
        swaths: g?.swaths ?? [],
        cone: g?.cone ?? null,
        ports_in_path: hit.slice(0, 8).map(({ name, country }) => ({ name, country })),
        ports_in_path_count: hit.length,
      };
      storm._radii = radii;
      return storm;
    }),
  );
  geometry = pending ? "pending" : failed ? "failed" : "ready";
  return storms;
}

// ---------- Open-Meteo sea state at choke points ----------
interface SeaState {
  wave_m: number | null;
  wave_period_s: number | null;
  wave_dir: number | null;
  current_kmh: number | null;
  sst_c: number | null;
  wind_kmh: number | null;
  gust_kmh: number | null;
  wind_dir: number | null;
  visibility_km: number | null;
}
type OMCurrent = Record<string, number | string | null>;
async function loadSeaState(): Promise<Record<string, SeaState>> {
  const cs = corridors();
  const lat = cs.map((c) => c.center[1].toFixed(3)).join(",");
  const lon = cs.map((c) => c.center[0].toFixed(3)).join(",");
  const asList = (x: unknown) => (Array.isArray(x) ? x : [x]) as { current?: OMCurrent }[];
  const [marine, weather] = await Promise.allSettled([
    getJson(`https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lon}&current=wave_height,wave_direction,wave_period,ocean_current_velocity,sea_surface_temperature`),
    getJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=wind_speed_10m,wind_gusts_10m,wind_direction_10m,visibility&wind_speed_unit=kmh`),
  ]);
  if (marine.status === "rejected" && weather.status === "rejected") throw marine.reason;
  const m = marine.status === "fulfilled" ? asList(marine.value) : [];
  const w = weather.status === "fulfilled" ? asList(weather.value) : [];
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const out: Record<string, SeaState> = {};
  cs.forEach((c, i) => {
    const mc = m[i]?.current ?? {};
    const wc = w[i]?.current ?? {};
    const vis = num(wc.visibility);
    out[c.id] = {
      wave_m: num(mc.wave_height),
      wave_period_s: num(mc.wave_period),
      wave_dir: num(mc.wave_direction),
      current_kmh: num(mc.ocean_current_velocity),
      sst_c: num(mc.sea_surface_temperature),
      wind_kmh: num(wc.wind_speed_10m),
      gust_kmh: num(wc.wind_gusts_10m),
      wind_dir: num(wc.wind_direction_10m),
      visibility_km: vis == null ? null : Math.round(vis / 100) / 10,
    };
  });
  return out;
}

// ---------- NOAA OSMC: global GTS marine observations ----------
function platformLabel(t: string) {
  const u = t.toUpperCase();
  if (u.includes("TROPICAL MOORED")) return "Tropical moored buoy";
  if (u.includes("MOORED")) return "Moored buoy";
  if (u.includes("DRIFTING")) return "Drifting buoy";
  if (u.includes("SHIP")) return "Ship";
  if (u.includes("SHORE") || u.includes("C-MAN") || u.includes("TIDE")) return "Coastal station";
  return t ? t.charAt(0) + t.slice(1).toLowerCase() : "Platform";
}
async function loadOsmc(): Promise<Buoy[]> {
  // 6 h: many moored buoys outside the US (e.g. India's) report only every 3-6 h
  const since = new Date(Date.now() - 6 * 3_600_000).toISOString().slice(0, 19) + "Z";
  const vars = "platform_code,platform_type,country,time,latitude,longitude,sst,atmp,slp,windspd,winddir,wvht";
  // ERDDAP constraints must be percent-encoded (& >= ...)
  const url = `https://osmc.noaa.gov/erddap/tabledap/OSMC_flattened.csv?${vars}${encodeURIComponent(`&time>=${since}`)}`;
  const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20_000), cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const lines = (await r.text()).split("\n").slice(2); // header + units
  const n = (s: string | undefined) => (s == null || s === "" || s === "NaN" ? null : Number.isFinite(+s) ? +s : null);
  const latest = new Map<string, Buoy>();
  for (const line of lines) {
    if (!line) continue;
    const c = line.split(",");
    if (c.length < 12) continue;
    const [code, ptype, country, time] = c;
    if (!code || /PROFILING|GLIDER/i.test(ptype)) continue; // sub-surface instruments
    const lat = n(c[4]), lon = n(c[5]);
    const t = Date.parse(time);
    if (lat == null || lon == null || !Number.isFinite(t)) continue;
    const prev = latest.get(code);
    if (prev && prev.t >= t) continue;
    const wspd = n(c[9]);
    latest.set(code, {
      id: code,
      type: platformLabel(ptype),
      country: !country || /^unknown$/i.test(country) ? null : country.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase()),
      source: "OSMC",
      lon,
      lat,
      t,
      wind_dir: n(c[10]),
      wind_kn: wspd == null ? null : Math.round(wspd * 1.94384 * 10) / 10,
      gust_kn: null,
      wave_m: n(c[11]),
      wave_period_s: null,
      pressure_hpa: n(c[8]),
      air_c: n(c[7]),
      water_c: n(c[6]),
    });
  }
  return [...latest.values()].filter((b) => b.wave_m != null || b.wind_kn != null || b.pressure_hpa != null);
}

/** OSMC for worldwide coverage; NDBC's own reports win for its stations (they carry gusts and wave period). */
async function loadBuoys(): Promise<Buoy[]> {
  const [osmc, ndbc] = await Promise.allSettled([loadOsmc(), loadNdbc()]);
  if (osmc.status === "rejected" && ndbc.status === "rejected") throw osmc.reason;
  const merged = new Map<string, Buoy>();
  if (osmc.status === "fulfilled") for (const b of osmc.value) merged.set(b.id, b);
  if (ndbc.status === "fulfilled")
    for (const b of ndbc.value) {
      const o = merged.get(b.id);
      merged.set(b.id, o ? { ...b, type: o.type, country: o.country } : b);
    }
  buoyNote = osmc.status === "rejected" ? "global feed (OSMC) unavailable: NDBC stations only" : ndbc.status === "rejected" ? "NDBC detail unavailable" : undefined;
  return [...merged.values()];
}
let buoyNote: string | undefined;

// ---------- NOAA NDBC latest observations ----------
async function loadNdbc(): Promise<Buoy[]> {
  const r = await fetch("https://www.ndbc.noaa.gov/data/latest_obs/latest_obs.txt", {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const lines = (await r.text()).split("\n");
  const n = (s: string | undefined) => (s == null || s === "MM" || s === "" ? null : Number.isFinite(+s) ? +s : null);
  const cutoff = Date.now() - 3 * 3_600_000;
  const out: Buoy[] = [];
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const c = line.trim().split(/\s+/);
    // STN LAT LON YYYY MM DD hh mm WDIR WSPD GST WVHT DPD APD MWD PRES PTDY ATMP WTMP DEWP VIS TIDE
    if (c.length < 19) continue;
    const t = Date.UTC(+c[3], +c[4] - 1, +c[5], +c[6], +c[7]);
    if (!(t > cutoff)) continue;
    const lat = +c[1], lon = +c[2];
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const wspd = n(c[9]), gst = n(c[10]);
    const b: Buoy = {
      id: c[0],
      type: "Station",
      country: null,
      source: "NDBC",
      lon,
      lat,
      t,
      wind_dir: n(c[8]),
      wind_kn: wspd == null ? null : Math.round(wspd * 1.94384 * 10) / 10,
      gust_kn: gst == null ? null : Math.round(gst * 1.94384 * 10) / 10,
      wave_m: n(c[11]),
      wave_period_s: n(c[12]),
      pressure_hpa: n(c[15]),
      air_c: n(c[17]),
      water_c: n(c[18]),
    };
    // keep only stations that report something a mariner cares about
    if (b.wave_m != null || b.wind_kn != null || b.pressure_hpa != null) out.push(b);
  }
  return out;
}

// ---------- status rules ----------
const RANK: Record<Level, number> = { calm: 0, watch: 1, rough: 2, severe: 3 };
function assess(sea: SeaState | undefined, storms: Storm[], center: LngLat) {
  let level: Level = "calm";
  const reasons: string[] = [];
  const bump = (l: Level, why: string) => {
    if (RANK[l] > RANK[level]) level = l;
    reasons.push(why);
  };
  if (sea?.wave_m != null) {
    if (sea.wave_m >= 6) bump("severe", `very high seas (${sea.wave_m} m)`);
    else if (sea.wave_m >= 4) bump("rough", `rough seas (${sea.wave_m} m)`);
    else if (sea.wave_m >= 2.5) bump("watch", `moderate-to-rough seas (${sea.wave_m} m)`);
  }
  const wind = Math.max(sea?.wind_kmh ?? 0, (sea?.gust_kmh ?? 0) * 0.8);
  if (sea?.wind_kmh != null) {
    if (wind >= 89) bump("severe", `storm-force wind (${Math.round(sea.wind_kmh)} km/h, gusts ${Math.round(sea.gust_kmh ?? 0)})`);
    else if (wind >= 62) bump("rough", `gale (${Math.round(sea.wind_kmh)} km/h, gusts ${Math.round(sea.gust_kmh ?? 0)})`);
    else if (wind >= 40) bump("watch", `strong wind (${Math.round(sea.wind_kmh)} km/h)`);
  }
  if (sea?.visibility_km != null) {
    if (sea.visibility_km < 1) bump("rough", `fog: visibility ${sea.visibility_km} km`);
    else if (sea.visibility_km < 4) bump("watch", `reduced visibility (${sea.visibility_km} km)`);
  }
  let nearest: ChokeStatus["nearest_storm"] = null;
  for (const s of storms) {
    const radii = (s as Storm & { _radii?: Ring[] })._radii ?? [];
    const inWind = radii.some((r) => inRing(center, r));
    const pts: LngLat[] = [s.position, ...s.track.filter((t) => t.forecast).flatMap((t) => t.path)];
    const km = Math.round(Math.min(...pts.map((p) => haversineKm(center, p))));
    if (!nearest || km < nearest.km || inWind) nearest = { name: s.name, km, in_forecast_wind: inWind };
  }
  if (nearest) {
    if (nearest.in_forecast_wind) bump("severe", `${nearest.name}: forecast gale-force wind field covers this strait`);
    else if (nearest.km <= 300) bump("rough", `${nearest.name} forecast track within ${nearest.km} km`);
    else if (nearest.km <= 1000) bump("watch", `${nearest.name} forecast track within ${nearest.km} km`);
  }
  return { level, reasons, nearest };
}

// ---------- public entry ----------
const S = { storms: slot<Storm[]>(), sea: slot<Record<string, SeaState>>(), buoys: slot<Buoy[]>() };
let lastOut: OceanHazards | null = null;
let inflight: Promise<OceanHazards> | null = null;

export async function getOceanHazards(): Promise<OceanHazards> {
  if (inflight) return inflight;
  inflight = (async () => {
    // look again soon while a storm's shape is missing
    const stormTtl = geometry === "ready" ? STORM_TTL : GEOMETRY_RETRY[geometry];
    await Promise.all([refresh(S.storms, stormTtl, loadStorms), refresh(S.sea, SEA_TTL, loadSeaState), refresh(S.buoys, BUOY_TTL, loadBuoys)]);
    const storms = S.storms.value ?? [];
    const sea = S.sea.value ?? {};
    const chokepoints: ChokeStatus[] = corridors().map((c) => {
      const st = sea[c.id];
      const a = assess(st, storms, c.center);
      const tr = c.transits;
      const ya = tr?.avg_daily_transits_30d_year_ago;
      return {
        id: c.id,
        name: c.name,
        center: c.center,
        level: a.level,
        reasons: a.reasons,
        wave_m: st?.wave_m ?? null,
        wave_period_s: st?.wave_period_s ?? null,
        wave_dir: st?.wave_dir ?? null,
        current_kmh: st?.current_kmh ?? null,
        sst_c: st?.sst_c ?? null,
        wind_kmh: st?.wind_kmh ?? null,
        gust_kmh: st?.gust_kmh ?? null,
        wind_dir: st?.wind_dir ?? null,
        visibility_km: st?.visibility_km ?? null,
        nearest_storm: a.nearest,
        transits: tr
          ? { avg_30d: tr.avg_daily_transits_30d, yoy_pct: ya ? Math.round(((tr.avg_daily_transits_30d - ya) / ya) * 1000) / 10 : null, latest_date: tr.latest_date }
          : null,
      };
    });
    chokepoints.sort((a, b) => RANK[b.level] - RANK[a.level] || (b.wave_m ?? 0) - (a.wave_m ?? 0));
    const iso = (t: number) => (t ? new Date(t).toISOString() : null);
    const src = (s: Slot<unknown>, name: string, attribution: string, url: string): HazardSource => ({
      name,
      ok: s.ok,
      stale: s.stale,
      updated: iso(s.at),
      ...(s.note ? { note: s.note } : {}),
      attribution,
      url,
    });
    const out: OceanHazards = {
      generated: new Date().toISOString(),
      poll_after_s: { pending: 30, failed: 120, ready: 600 }[geometry],
      storms: storms.map((s) => {
        const { _radii, ...rest } = s as Storm & { _radii?: Ring[] };
        void _radii;
        return rest;
      }),
      chokepoints,
      buoys: S.buoys.value ?? [],
      sources: [
        src(S.storms, "GDACS tropical cyclones", "GDACS (European Commission JRC / UN OCHA)", "https://www.gdacs.org/"),
        src(S.sea, "Open-Meteo marine & weather (model)", "Weather data by Open-Meteo.com (CC BY 4.0)", "https://open-meteo.com/"),
        { ...src(S.buoys, "NOAA OSMC + NDBC stations (measured)", "NOAA OSMC (WMO GTS) & National Data Buoy Center", "https://osmc.noaa.gov/"), ...(S.buoys.ok && buoyNote ? { note: buoyNote } : {}) },
      ],
    };
    lastOut = out;
    return out;
  })().finally(() => {
    inflight = null;
  });
  try {
    return await inflight;
  } catch (e) {
    if (lastOut) return lastOut;
    throw e;
  }
}

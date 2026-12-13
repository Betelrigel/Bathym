/**
 * Live Vessel Overview data source (server-only).
 *
 * Live:     with AISSTREAM_API_KEY set, each call opens the AISStream.io WebSocket for a few
 *           seconds, merges position + static reports into a warm in-memory cache and returns
 *           every vessel currently under way. The HTTP route is CDN-cached for ~20 s, so the
 *           socket is opened at most a few times a minute however many people are watching.
 * Fallback: no key, an AISStream error / rate limit, or too few reports -> a simulated fleet
 *           (data/live-fallback.json) advanced along real sea lanes by wall-clock time, so every
 *           server instance and every poll agrees on where each ship is.
 */
import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";

export interface LiveVesselProps {
  id: string;
  name: string;
  type: string;
  sog: number; // knots
  cog: number; // degrees, 0 = north, clockwise
  destination: string | null;
  ts: number; // epoch ms of the position fix
}
export interface LiveVesselCollection {
  type: "FeatureCollection";
  features: { type: "Feature"; geometry: { type: "Point"; coordinates: [number, number] }; properties: LiveVesselProps }[];
  meta: { source: string; live: boolean; generated: string; poll_after_s: number; note?: string };
}

const POLL_AFTER_S = 25;
const MIN_LIVE_VESSELS = 25;
const MAX_FEATURES = 6000;
const STALE_MS = 20 * 60 * 1000;

/* ------------------------------------------------------------------ live AIS */

interface AisRec {
  id: number;
  name: string;
  lon: number;
  lat: number;
  sog: number;
  cog: number;
  t: number;
}
const positions = new Map<number, AisRec>();
const statics = new Map<number, { type?: number; destination?: string; name?: string }>();
let lastPull = 0;
let backoffUntil = 0;
let lastError: string | null = null;
let inflight: Promise<void> | null = null;

function aisTypeLabel(code?: number): string {
  if (code == null) return "unknown";
  if (code >= 80 && code <= 89) return "tanker";
  if (code >= 70 && code <= 79) return "cargo";
  if (code >= 60 && code <= 69) return "passenger";
  if (code >= 40 && code <= 49) return "high-speed craft";
  if (code === 30) return "fishing";
  if (code === 31 || code === 32 || code === 52) return "tug";
  if (code === 35) return "military";
  if (code === 36 || code === 37) return "pleasure craft";
  return "other";
}

function pullAis(key: string, windowMs = 3500): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    let ws: WebSocket | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws?.close(); } catch { /* already closed */ }
      lastPull = Date.now();
      resolve();
    };
    const timer = setTimeout(finish, windowMs + 1500);
    let sock: WebSocket;
    try {
      sock = ws = new WebSocket("wss://stream.aisstream.io/v0/stream");
    } catch (e) {
      lastError = (e as Error).message;
      return finish();
    }
    sock.binaryType = "arraybuffer";
    sock.onopen = () => {
      sock.send(JSON.stringify({
        APIKey: key,
        BoundingBoxes: [[[-90, -180], [90, 180]]],
        FilterMessageTypes: ["PositionReport", "ShipStaticData"],
      }));
      setTimeout(finish, windowMs);
    };
    sock.onerror = () => {
      lastError = "AISStream connection error";
      backoffUntil = Date.now() + 60_000;
      finish();
    };
    sock.onclose = finish;
    sock.onmessage = (ev) => {
      try {
        const text = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
        const msg = JSON.parse(text);
        if (msg.error) {
          // invalid key, too many connections, rate limit...
          lastError = String(msg.error);
          backoffUntil = Date.now() + 120_000;
          return finish();
        }
        const meta = msg.MetaData ?? {};
        const mmsi = Number(meta.MMSI);
        if (!mmsi) return;
        if (msg.MessageType === "PositionReport") {
          const pr = msg.Message?.PositionReport ?? {};
          const lat = Number(meta.latitude), lon = Number(meta.longitude);
          if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
          const heading = Number(pr.TrueHeading);
          const cog = Number(pr.Cog);
          positions.set(mmsi, {
            id: mmsi,
            name: String(meta.ShipName ?? "").trim(),
            lon,
            lat,
            sog: Number(pr.Sog) || 0,
            // COG first (direction of travel); fall back to heading when COG is "not available"
            cog: isFinite(cog) && cog < 360 ? cog : isFinite(heading) && heading < 360 ? heading : 0,
            t: Date.now(),
          });
        } else if (msg.MessageType === "ShipStaticData") {
          const sd = msg.Message?.ShipStaticData ?? {};
          statics.set(mmsi, {
            type: Number(sd.Type) || undefined,
            destination: String(sd.Destination ?? "").replace(/@+/g, "").trim() || undefined,
            name: String(sd.Name ?? "").trim() || undefined,
          });
        }
      } catch {
        /* ignore malformed frames */
      }
    };
  });
}

async function liveFromAis(key: string): Promise<LiveVesselCollection | null> {
  const now = Date.now();
  if (now >= backoffUntil && now - lastPull > 15_000) {
    inflight ??= pullAis(key).finally(() => { inflight = null; });
    await inflight;
  }
  const cutoff = Date.now() - STALE_MS;
  const recs = [...positions.values()]
    .filter((r) => r.t >= cutoff && r.sog >= 0.5 && r.sog < 60) // under way, drop "not available" (102.3)
    .sort((a, b) => b.t - a.t)
    .slice(0, MAX_FEATURES);
  for (const [k, r] of positions) if (r.t < cutoff) positions.delete(k);
  if (recs.length < MIN_LIVE_VESSELS) return null;
  return {
    type: "FeatureCollection",
    features: recs.map((r) => {
      const s = statics.get(r.id);
      return {
        type: "Feature",
        geometry: { type: "Point", coordinates: [+r.lon.toFixed(5), +r.lat.toFixed(5)] },
        properties: {
          id: String(r.id),
          name: s?.name || r.name || `MMSI ${r.id}`,
          type: aisTypeLabel(s?.type),
          sog: +r.sog.toFixed(1),
          cog: Math.round(r.cog),
          destination: s?.destination ?? null,
          ts: r.t,
        },
      };
    }),
    meta: { source: "AISStream.io (live AIS)", live: true, generated: new Date().toISOString(), poll_after_s: POLL_AFTER_S },
  };
}

/* ------------------------------------------------------------------ simulated fallback */

interface Fleet {
  source: string;
  lanes: { from: string; to: string; path: [number, number][]; cum: number[] }[];
  vessels: { id: string; name: string; type: string; lane: number; phase: number; sog: number }[];
}
let fleet: Fleet | null = null;

const R_KM = 6371.0088;
const rad = (d: number) => (d * Math.PI) / 180;
function km(a: [number, number], b: [number, number]) {
  const dLat = rad(b[1] - a[1]), dLon = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}
function bearing(a: [number, number], b: [number, number]) {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function loadFleet(): Fleet {
  if (fleet) return fleet;
  const raw = JSON.parse(readFileSync(path.join(process.cwd(), "data", "live-fallback.json"), "utf8"));
  for (const l of raw.lanes) {
    l.cum = [0];
    for (let i = 1; i < l.path.length; i++) l.cum.push(l.cum[i - 1] + km(l.path[i - 1], l.path[i]));
  }
  fleet = raw as Fleet;
  return fleet;
}

const EPOCH = Date.UTC(2026, 0, 1);

function simulated(note?: string): LiveVesselCollection {
  const f = loadFleet();
  const now = Date.now();
  const hours = (now - EPOCH) / 3_600_000;
  const features: LiveVesselCollection["features"] = [];
  for (const v of f.vessels) {
    const lane = f.lanes[v.lane];
    const L = lane.cum[lane.cum.length - 1];
    if (!L) continue;
    // ping-pong along the lane: out to the destination, then back
    let s = (v.phase * 2 * L + v.sog * 1.852 * hours) % (2 * L);
    const outbound = s <= L;
    if (!outbound) s = 2 * L - s;
    let i = 1;
    while (i < lane.cum.length - 1 && lane.cum[i] < s) i++;
    const a = lane.path[i - 1], b = lane.path[i];
    const seg = lane.cum[i] - lane.cum[i - 1] || 1;
    const t = Math.min(1, Math.max(0, (s - lane.cum[i - 1]) / seg));
    let lon = a[0] + (b[0] - a[0]) * t;
    const lat = a[1] + (b[1] - a[1]) * t;
    lon = ((((lon + 180) % 360) + 360) % 360) - 180;
    const dir = bearing(a, b);
    features.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [+lon.toFixed(5), +lat.toFixed(5)] },
      properties: {
        id: v.id,
        name: v.name,
        type: v.type,
        sog: v.sog,
        cog: Math.round(outbound ? dir : (dir + 180) % 360),
        destination: outbound ? lane.to : lane.from,
        ts: now,
      },
    });
  }
  return {
    type: "FeatureCollection",
    features,
    meta: { source: f.source, live: false, generated: new Date(now).toISOString(), poll_after_s: POLL_AFTER_S, note },
  };
}

/* ------------------------------------------------------------------ entry point */

export async function getLiveVessels(): Promise<LiveVesselCollection> {
  const key = process.env.AISSTREAM_API_KEY;
  if (!key) return simulated("AISSTREAM_API_KEY not set");
  try {
    const live = await liveFromAis(key);
    if (live) return live;
    return simulated(lastError ? `live AIS unavailable: ${lastError}` : "live AIS returned too few vessels");
  } catch (e) {
    return simulated(`live AIS failed: ${(e as Error).message}`);
  }
}

/**
 * Live Vessel Overview data (server-only). Real AIS only, no simulated ships.
 *
 * Sources, merged by MMSI (newest fix wins):
 *  - Digitraffic Marine (Fintraffic, Finland): keyless open REST API, CC BY 4.0. Covers the
 *    Baltic Sea / Gulf of Finland. Always on.
 *  - AISStream.io: global WebSocket feed, needs AISSTREAM_API_KEY. Each uncached request
 *    samples the stream for a few seconds into a warm cache. NOTE: AISStream has announced
 *    it shuts down on 2026-12-31; after that this source simply returns nothing.
 *
 * If every source fails, the last good result held by this server instance is returned
 * (flagged stale); otherwise an empty collection with an explanation.
 * The HTTP route is CDN-cached ~20 s, so upstreams are hit at most a few times a minute.
 */
import "server-only";
import { flagFromMmsi } from "./mid";

export interface LiveVesselProps {
  id: string; // MMSI
  name: string;
  flag: string | null; // flag state, from the MMSI's MID
  flag_iso2: string | null;
  type: string; // AIS ship type, decoded
  status: string | null; // AIS navigational status, decoded
  sog: number; // knots
  cog: number; // degrees, 0 = north, clockwise
  destination: string | null;
  imo: number | null;
  callsign: string | null;
  length_m: number | null;
  draught_m: number | null;
  source: "AISStream" | "Digitraffic";
  ts: number; // epoch ms of the position fix
}
export interface LiveVesselCollection {
  type: "FeatureCollection";
  features: { type: "Feature"; geometry: { type: "Point"; coordinates: [number, number] }; properties: LiveVesselProps }[];
  meta: {
    live: boolean; // true when at least one real feed answered for this response
    stale: boolean; // true when serving this instance's last good result
    generated: string;
    poll_after_s: number;
    sources: { name: string; coverage: string; vessels: number; ok: boolean; note?: string }[];
  };
}

const POLL_AFTER_S = 25;
const MAX_FEATURES = 8000;
const FIX_MAX_AGE_MS = 20 * 60 * 1000;
const USER_AGENT = "Bathym/0.1 (open-source maritime viewer)";

/* ------------------------------------------------------------------ AIS decoding */

export function shipTypeLabel(code?: number | null): string {
  if (code == null || !isFinite(code) || code <= 0) return "unknown type";
  if (code >= 20 && code <= 29) return "wing-in-ground";
  if (code === 30) return "fishing";
  if (code === 31 || code === 32) return "towing";
  if (code === 33) return "dredging";
  if (code === 34) return "diving ops";
  if (code === 35) return "military";
  if (code === 36) return "sailing";
  if (code === 37) return "pleasure craft";
  if (code >= 40 && code <= 49) return "high-speed craft";
  if (code === 50) return "pilot";
  if (code === 51) return "search and rescue";
  if (code === 52) return "tug";
  if (code === 53) return "port tender";
  if (code === 55) return "law enforcement";
  if (code === 58) return "medical transport";
  if (code >= 60 && code <= 69) return "passenger";
  if (code >= 70 && code <= 79) return "cargo";
  if (code >= 80 && code <= 89) return "tanker";
  return "other";
}

const NAV_STATUS: Record<number, string> = {
  0: "under way using engine",
  1: "at anchor",
  2: "not under command",
  3: "restricted manoeuvrability",
  4: "constrained by draught",
  5: "moored",
  6: "aground",
  7: "engaged in fishing",
  8: "under way sailing",
  14: "AIS-SART active",
};
const STOPPED_STATUS = new Set([1, 5, 6]);

/** Under way: moving at >= 0.5 kn with a valid speed, and not reporting anchored/moored/aground. */
function underWay(sog: number, nav?: number | null) {
  return isFinite(sog) && sog >= 0.5 && sog < 60 && !(nav != null && STOPPED_STATUS.has(nav));
}

function cleanText(s: unknown): string | null {
  const t = String(s ?? "").replace(/@+/g, "").replace(/\s+/g, " ").trim();
  return t || null;
}

interface Fix {
  mmsi: number;
  lon: number;
  lat: number;
  sog: number;
  cog: number;
  nav: number | null;
  name: string | null;
  t: number;
  source: LiveVesselProps["source"];
}
interface Static {
  name?: string | null;
  type?: number | null;
  destination?: string | null;
  imo?: number | null;
  callsign?: string | null;
  length_m?: number | null;
  draught_m?: number | null;
}

/** COG first (direction of travel); fall back to heading when COG is "not available" (360). */
function course(cog: number, heading: number) {
  if (isFinite(cog) && cog >= 0 && cog < 360) return cog;
  if (isFinite(heading) && heading >= 0 && heading < 360) return heading;
  return 0;
}

/* ------------------------------------------------------------------ Digitraffic (keyless) */

const DT = "https://meri.digitraffic.fi/api/ais/v1";
let dtStatics: Map<number, Static> | null = null;
let dtStaticsAt = 0;

async function dtFetch(url: string) {
  const res = await fetch(url, {
    headers: { "Digitraffic-User": USER_AGENT, "Accept-Encoding": "gzip" },
    signal: AbortSignal.timeout(8000),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Digitraffic HTTP ${res.status}`);
  return res.json();
}

async function fromDigitraffic(): Promise<{ fixes: Fix[]; statics: Map<number, Static> }> {
  const since = Date.now() - FIX_MAX_AGE_MS;
  const [loc, ves] = await Promise.all([
    dtFetch(`${DT}/locations?from=${since}`),
    // vessel metadata changes slowly: refresh at most every 30 min per instance
    !dtStatics || Date.now() - dtStaticsAt > 30 * 60_000 ? dtFetch(`${DT}/vessels`).catch(() => null) : Promise.resolve(null),
  ]);
  if (Array.isArray(ves)) {
    const m = new Map<number, Static>();
    for (const v of ves) {
      const a = Number(v.referencePointA) || 0, b = Number(v.referencePointB) || 0;
      m.set(Number(v.mmsi), {
        name: cleanText(v.name),
        type: Number(v.shipType) || null,
        destination: cleanText(v.destination),
        imo: Number(v.imo) || null,
        callsign: cleanText(v.callSign),
        length_m: a + b > 0 ? a + b : null,
        draught_m: Number(v.draught) > 0 ? Number(v.draught) / 10 : null,
      });
    }
    dtStatics = m;
    dtStaticsAt = Date.now();
  }
  const fixes: Fix[] = [];
  for (const f of loc?.features ?? []) {
    const p = f.properties ?? {};
    const [lon, lat] = f.geometry?.coordinates ?? [];
    if (!isFinite(lon) || !isFinite(lat)) continue;
    fixes.push({
      mmsi: Number(p.mmsi ?? f.mmsi),
      lon,
      lat,
      sog: Number(p.sog),
      cog: course(Number(p.cog), Number(p.heading)),
      nav: p.navStat ?? null,
      name: null,
      t: Number(p.timestampExternal) || Date.now(),
      source: "Digitraffic",
    });
  }
  return { fixes, statics: dtStatics ?? new Map() };
}

/* ------------------------------------------------------------------ AISStream (global, keyed) */

const aisFixes = new Map<number, Fix>();
const aisStatics = new Map<number, Static>();
let aisLastPull = 0;
let aisBackoffUntil = 0;
let aisError: string | null = null;
let aisInflight: Promise<void> | null = null;

function pullAisStream(key: string, windowMs = 3500): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    let ws: WebSocket | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(hard);
      try { ws?.close(); } catch { /* already closed */ }
      aisLastPull = Date.now();
      resolve();
    };
    const hard = setTimeout(finish, windowMs + 2000);
    let sock: WebSocket;
    try {
      sock = ws = new WebSocket("wss://stream.aisstream.io/v0/stream");
    } catch (e) {
      aisError = (e as Error).message;
      return finish();
    }
    sock.binaryType = "arraybuffer"; // AISStream sends UTF-8 JSON in binary frames
    sock.onopen = () => {
      // must arrive within 3 s of connecting; boxes are [[lat, lon], [lat, lon]]
      sock.send(JSON.stringify({
        APIKey: key,
        BoundingBoxes: [[[-90, -180], [90, 180]]],
        FilterMessageTypes: ["PositionReport", "StandardClassBPositionReport", "ShipStaticData"],
      }));
      aisError = null;
      setTimeout(finish, windowMs);
    };
    sock.onerror = () => {
      aisError = "connection error";
      aisBackoffUntil = Date.now() + 60_000;
      finish();
    };
    sock.onclose = (ev) => {
      if (!done && ev.code !== 1000 && ev.reason) aisError = ev.reason;
      finish();
    };
    sock.onmessage = (ev) => {
      try {
        const text = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
        const msg = JSON.parse(text);
        if (msg.error || msg.Error) {
          aisError = String(msg.error ?? msg.Error); // invalid key, too many connections, ...
          aisBackoffUntil = Date.now() + 120_000;
          return finish();
        }
        const type: string = msg.MessageType;
        const meta = msg.MetaData ?? {};
        const body = msg.Message?.[type] ?? {};
        const mmsi = Number(meta.MMSI ?? body.UserID);
        if (!mmsi) return;
        if (type === "PositionReport" || type === "StandardClassBPositionReport") {
          const lat = Number(meta.Latitude ?? meta.latitude ?? body.Latitude);
          const lon = Number(meta.Longitude ?? meta.longitude ?? body.Longitude);
          if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
          aisFixes.set(mmsi, {
            mmsi,
            lon,
            lat,
            sog: Number(body.Sog),
            cog: course(Number(body.Cog), Number(body.TrueHeading)),
            nav: type === "PositionReport" ? Number(body.NavigationalStatus) : null,
            name: cleanText(meta.ShipName),
            t: Date.now(),
            source: "AISStream",
          });
        } else if (type === "ShipStaticData") {
          const dim = body.Dimension ?? {};
          const len = (Number(dim.A) || 0) + (Number(dim.B) || 0);
          aisStatics.set(mmsi, {
            name: cleanText(body.Name),
            type: Number(body.Type) || null,
            destination: cleanText(body.Destination),
            imo: Number(body.ImoNumber) || null,
            callsign: cleanText(body.CallSign),
            length_m: len > 0 ? len : null,
            draught_m: Number(body.MaximumStaticDraught) > 0 ? Number(body.MaximumStaticDraught) : null,
          });
        }
      } catch {
        /* ignore malformed frames */
      }
    };
  });
}

async function fromAisStream(key: string): Promise<{ fixes: Fix[]; statics: Map<number, Static> }> {
  const now = Date.now();
  if (now >= aisBackoffUntil && now - aisLastPull > 15_000) {
    aisInflight ??= pullAisStream(key).finally(() => { aisInflight = null; });
    await aisInflight;
  }
  const cutoff = Date.now() - FIX_MAX_AGE_MS;
  for (const [k, f] of aisFixes) if (f.t < cutoff) aisFixes.delete(k);
  return { fixes: [...aisFixes.values()], statics: aisStatics };
}

/* ------------------------------------------------------------------ merge */

let lastGood: LiveVesselCollection | null = null;

export async function getLiveVessels(): Promise<LiveVesselCollection> {
  const key = process.env.AISSTREAM_API_KEY;
  const [dt, ais] = await Promise.allSettled([
    fromDigitraffic(),
    key ? fromAisStream(key) : Promise.reject(new Error("AISSTREAM_API_KEY not set")),
  ]);

  const statics = new Map<number, Static>();
  const best = new Map<number, Fix>();
  const take = (r: PromiseSettledResult<{ fixes: Fix[]; statics: Map<number, Static> }>) => {
    if (r.status !== "fulfilled") return;
    for (const [k, s] of r.value.statics) statics.set(k, { ...statics.get(k), ...Object.fromEntries(Object.entries(s).filter(([, v]) => v != null)) });
    for (const f of r.value.fixes) {
      const cur = best.get(f.mmsi);
      if (!cur || f.t > cur.t) best.set(f.mmsi, f);
    }
  };
  take(dt);
  take(ais);

  const cutoff = Date.now() - FIX_MAX_AGE_MS;
  const fixes = [...best.values()]
    .filter((f) => f.t >= cutoff && underWay(f.sog, f.nav))
    .sort((a, b) => b.t - a.t)
    .slice(0, MAX_FEATURES);

  const count = (src: string) => fixes.filter((f) => f.source === src).length;
  const sources: LiveVesselCollection["meta"]["sources"] = [
    {
      name: "AISStream.io",
      coverage: "global (service ends 2026-12-31)",
      vessels: count("AISStream"),
      ok: ais.status === "fulfilled" && !aisError,
      note: ais.status === "rejected" ? (ais.reason as Error).message : aisError ?? undefined,
    },
    {
      name: "Digitraffic Marine (Fintraffic)",
      coverage: "Baltic Sea / Gulf of Finland",
      vessels: count("Digitraffic"),
      ok: dt.status === "fulfilled",
      note: dt.status === "rejected" ? (dt.reason as Error).message : undefined,
    },
  ];
  const anyOk = sources.some((s) => s.ok);

  if (!anyOk && lastGood) {
    return { ...lastGood, meta: { ...lastGood.meta, live: false, stale: true, sources, generated: new Date().toISOString() } };
  }

  const out: LiveVesselCollection = {
    type: "FeatureCollection",
    features: fixes.map((f) => {
      const s = statics.get(f.mmsi) ?? {};
      const flag = flagFromMmsi(f.mmsi);
      return {
        type: "Feature",
        geometry: { type: "Point", coordinates: [+f.lon.toFixed(5), +f.lat.toFixed(5)] },
        properties: {
          id: String(f.mmsi),
          name: s.name || f.name || `MMSI ${f.mmsi}`,
          flag: flag?.country ?? null,
          flag_iso2: flag?.iso2 ?? null,
          type: shipTypeLabel(s.type),
          status: f.nav != null && NAV_STATUS[f.nav] ? NAV_STATUS[f.nav] : null,
          sog: +f.sog.toFixed(1),
          cog: Math.round(f.cog),
          destination: s.destination ?? null,
          imo: s.imo ?? null,
          callsign: s.callsign ?? null,
          length_m: s.length_m ?? null,
          draught_m: s.draught_m ?? null,
          source: f.source,
          ts: f.t,
        },
      };
    }),
    meta: { live: anyOk, stale: false, generated: new Date().toISOString(), poll_after_s: POLL_AFTER_S, sources },
  };
  if (anyOk && out.features.length) lastGood = out;
  return out;
}

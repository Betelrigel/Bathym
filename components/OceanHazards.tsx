"use client";

/**
 * Live Ocean Hazards: the entry view (and logo target).
 * Polls /api/hazards every 10 min and draws active tropical cyclones (wind swaths, forecast cone, track),
 * buoy observations coloured by measured wave height, and a status marker at every choke point.
 */
import { PathLayer, PolygonLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import type { Layer, PickingInfo } from "@deck.gl/core";
import { useEffect, useMemo, useState } from "react";
import type { Buoy, ChokeStatus, Level, OceanHazards, Storm } from "@/lib/ocean-hazards";
import { CLASSES } from "./LiveOverview";

type RGB = [number, number, number];
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

/** Status palette (reserved for state); always shown with a glyph and a label. */
export const LEVELS: Record<Level, { label: string; glyph: string; hex: string }> = {
  calm: { label: "Calm", glyph: "✓", hex: "#0aac23" },
  watch: { label: "Watch", glyph: "!", hex: "#fbb315" },
  rough: { label: "Rough", glyph: "!!", hex: "#f18a59" },
  severe: { label: "Severe", glyph: "⚠", hex: "#dc3c3d" },
};

/** Measured wave height: one-hue blue ramp, brighter = higher on the dark map. */
export const WAVE_STEPS: { max: number; label: string; hex: string }[] = [
  { max: 1, label: "<1", hex: "#1757ac" },
  { max: 2, label: "1–2", hex: "#2370cd" },
  { max: 3, label: "2–3", hex: "#338ced" },
  { max: 4, label: "3–4", hex: "#6aabf1" },
  { max: Infinity, label: "4+ m", hex: "#b6d5f8" },
];
const waveHex = (m: number) => WAVE_STEPS.find((s) => m < s.max)!.hex;

/** Cyclone wind swaths: ordinal tiers in one violet hue, kept apart from the status and ship colours. */
export const SWATHS: { kmh: number; hex: string; alpha: number }[] = [
  { kmh: 60, hex: "#8f6bd8", alpha: 55 },
  { kmh: 90, hex: "#a98bf0", alpha: 85 },
  { kmh: 120, hex: "#d1c2ff", alpha: 125 },
];
const swathStyle = (kmh: number) => SWATHS.reduce((best, s) => (kmh >= s.kmh ? s : best), SWATHS[0]);

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
const fmt = (v: number | null | undefined, unit: string, digits = 0) => (v == null ? "n/a" : `${v.toFixed(digits)}${unit}`);
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const dir = (deg: number | null) => (deg == null ? "" : ` from ${COMPASS[Math.round(deg / 45) % 8]}`);
/** "Strait of Hormuz" -> "Hormuz", "Turkish Straits (Bosporus & Dardanelles)" -> "Turkish Straits" */
const short = (name: string) => name.replace(/^(Strait of|The) /, "").replace(/\s*\(.*\)$/, "");
const ago = (iso: string | number) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};
const TIP_STYLE = {
  background: "rgba(10,15,25,.94)",
  color: "#e6edf5",
  fontSize: "12px",
  lineHeight: "1.45",
  borderRadius: "8px",
  padding: "8px 10px",
  border: "1px solid rgba(255,255,255,.08)",
  maxWidth: "300px",
};
const MUTED = "color:#93a1b3";
const POLL_MS = 10 * 60_000; // default; the server can ask for sooner via poll_after_s

export interface OceanHazardsState {
  data: OceanHazards | null;
  error: string | null;
  layers: Layer[];
  tooltip: (info: PickingInfo) => { html: string; style: Record<string, string> } | null;
}

export function useOceanHazards(active: boolean): OceanHazardsState {
  const [data, setData] = useState<OceanHazards | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    let pending = false;
    let next = POLL_MS;
    const load = async () => {
      if (document.hidden) {
        pending = true;
        return;
      }
      try {
        const r = await fetch("/api/hazards");
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
        next = Math.max(30, (j as OceanHazards).poll_after_s ?? 600) * 1000;
        if (!cancelled) {
          setData(j as OceanHazards);
          setError(null);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) timer = setTimeout(load, next);
      }
    };
    const onVis = () => {
      if (!document.hidden && pending) {
        pending = false;
        clearTimeout(timer);
        load();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const layers = useMemo<Layer[]>(() => {
    if (!active || !data) return [];
    const storms = data.storms;
    const swaths = storms.flatMap((s) => s.swaths.map((w) => ({ ...w, storm: s })));
    const cones = storms.filter((s) => s.cone).map((s) => ({ ring: s.cone!, storm: s }));
    const tracks = storms.flatMap((s) => s.track.map((t) => ({ ...t, storm: s })));
    const withWaves = data.buoys.filter((b) => b.wave_m != null);
    const noWaves = data.buoys.filter((b) => b.wave_m == null);
    return [
      new ScatterplotLayer<Buoy>({
        id: "hz-buoys-other",
        data: noWaves,
        getPosition: (b) => [b.lon, b.lat],
        getFillColor: [120, 130, 145, 170],
        radiusUnits: "pixels",
        getRadius: 2.5,
        pickable: true,
      }),
      new ScatterplotLayer<Buoy>({
        id: "hz-buoys",
        data: withWaves,
        getPosition: (b) => [b.lon, b.lat],
        getFillColor: (b) => hex(waveHex(b.wave_m!)),
        getLineColor: [10, 15, 25, 255],
        stroked: true,
        lineWidthUnits: "pixels",
        getLineWidth: 1.5,
        radiusUnits: "pixels",
        getRadius: 4.5,
        pickable: true,
      }),
      new PolygonLayer<(typeof cones)[number]>({
        id: "hz-cones",
        data: cones,
        getPolygon: (d) => d.ring,
        getFillColor: [255, 255, 255, 14],
        getLineColor: [255, 255, 255, 90],
        lineWidthUnits: "pixels",
        getLineWidth: 1,
        stroked: true,
        pickable: true,
      }),
      new PolygonLayer<(typeof swaths)[number]>({
        id: "hz-swaths",
        data: swaths,
        getPolygon: (d) => d.ring,
        getFillColor: (d) => {
          const s = swathStyle(d.kmh);
          return [...hex(s.hex), s.alpha];
        },
        getLineColor: (d) => [...hex(swathStyle(d.kmh).hex), 200],
        lineWidthUnits: "pixels",
        getLineWidth: 1,
        stroked: true,
        pickable: true,
      }),
      new PathLayer<(typeof tracks)[number]>({
        id: "hz-tracks",
        data: tracks,
        getPath: (d) => d.path,
        getColor: (d) => (d.forecast ? [255, 255, 255, 150] : [255, 255, 255, 230]),
        widthUnits: "pixels",
        getWidth: (d) => (d.forecast ? 1.5 : 2),
        capRounded: true,
        jointRounded: true,
        pickable: true,
      }),
      new ScatterplotLayer<Storm>({
        id: "hz-storm-eye",
        data: storms,
        getPosition: (s) => s.position,
        getFillColor: [255, 255, 255, 255],
        getLineColor: hex("#8f6bd8"),
        stroked: true,
        lineWidthUnits: "pixels",
        getLineWidth: 3,
        radiusUnits: "pixels",
        getRadius: 7,
        pickable: true,
      }),
      new TextLayer<Storm>({
        id: "hz-storm-label",
        data: storms,
        getPosition: (s) => s.position,
        getText: (s) => `${s.name}${s.max_wind_kmh ? ` · ${s.max_wind_kmh} km/h` : ""}`,
        getColor: [236, 241, 247, 255],
        getSize: 12,
        getPixelOffset: [12, 0],
        getTextAnchor: "start",
        getAlignmentBaseline: "center",
        fontFamily: "Inter, system-ui, sans-serif",
        fontWeight: 600,
        fontSettings: { sdf: true },
        outlineWidth: 3,
        outlineColor: [8, 12, 20, 255],
      }),
      new ScatterplotLayer<ChokeStatus>({
        id: "hz-choke",
        data: data.chokepoints,
        getPosition: (c) => c.center,
        getFillColor: (c) => hex(LEVELS[c.level].hex),
        getLineColor: [10, 15, 25, 255],
        stroked: true,
        lineWidthUnits: "pixels",
        getLineWidth: 2,
        radiusUnits: "pixels",
        getRadius: 6,
        pickable: true,
      }),
      new TextLayer<ChokeStatus>({
        id: "hz-choke-label",
        data: data.chokepoints,
        getPosition: (c) => c.center,
        getText: (c) => `${LEVELS[c.level].glyph} ${short(c.name)}`,
        getColor: [214, 222, 232, 255],
        getSize: 11,
        getPixelOffset: [0, -14],
        getTextAnchor: "middle",
        getAlignmentBaseline: "bottom",
        fontFamily: "Inter, system-ui, sans-serif",
        characterSet: "auto",
        fontSettings: { sdf: true },
        outlineWidth: 3,
        outlineColor: [8, 12, 20, 255],
      }),
    ];
  }, [active, data]);

  const tooltip = useMemo(
    () =>
      (info: PickingInfo) => {
        const id = info.layer?.id ?? "";
        if (!info.object || !id.startsWith("hz-")) return null;
        let html = "";
        if (id === "hz-choke") html = chokeTip(info.object as ChokeStatus);
        else if (id.startsWith("hz-buoys")) html = buoyTip(info.object as Buoy);
        else {
          const o = info.object as { storm?: Storm; kmh?: number; forecast?: boolean; category?: string; ring?: unknown };
          const s = (o.storm ?? info.object) as Storm;
          const extra =
            id === "hz-swaths"
              ? `Winds ≥ ${o.kmh} km/h along the past and forecast track`
              : id === "hz-cones"
                ? "Forecast uncertainty cone"
                : id === "hz-tracks"
                  ? `${o.forecast ? "Forecast" : "Observed"} track${o.category ? ` (${o.category})` : ""}`
                  : "";
          html = stormTip(s, extra);
        }
        return { html, style: TIP_STYLE };
      },
    [],
  );

  return { data, error, layers, tooltip };
}

function stormTip(s: Storm, extra: string) {
  const ports =
    s.ports_in_path_count > 0
      ? `${s.ports_in_path_count} port${s.ports_in_path_count === 1 ? "" : "s"} in the forecast wind field: ${s.ports_in_path.map((p) => p.name).join(", ")}${s.ports_in_path_count > s.ports_in_path.length ? "…" : ""}`
      : "No ports in the forecast wind field";
  return (
    `<div style="font-weight:600;font-size:13px">${esc(s.name)}</div>` +
    `<div>${esc(s.severity || "Tropical cyclone")}</div>` +
    (extra ? `<div style="${MUTED};margin-top:4px">${esc(extra)}</div>` : "") +
    `<div style="margin-top:4px">${esc(ports)}</div>` +
    `<div style="${MUTED};margin-top:4px;font-size:11px">${esc(`GDACS alert: ${s.alert} · updated ${ago(s.updated)}`)}</div>`
  );
}

function chokeTip(c: ChokeStatus) {
  const L = LEVELS[c.level];
  const rows = [
    `Waves ${fmt(c.wave_m, " m", 1)}${c.wave_period_s ? ` every ${c.wave_period_s.toFixed(0)} s` : ""}${dir(c.wave_dir)}`,
    `Wind ${fmt(c.wind_kmh, " km/h")}${dir(c.wind_dir)}, gusts ${fmt(c.gust_kmh, " km/h")}`,
    `Visibility ${fmt(c.visibility_km, " km", 1)} · current ${fmt(c.current_kmh, " km/h", 1)} · sea ${fmt(c.sst_c, " °C", 1)}`,
  ];
  const storm = c.nearest_storm
    ? c.nearest_storm.in_forecast_wind
      ? `${c.nearest_storm.name}: inside forecast wind field`
      : `Nearest storm: ${c.nearest_storm.name}, ${c.nearest_storm.km.toLocaleString()} km`
    : "No active tropical cyclones";
  const tr = c.transits
    ? `${Math.round(c.transits.avg_30d)} transits/day (30 d)${c.transits.yoy_pct != null ? `, ${c.transits.yoy_pct > 0 ? "+" : ""}${c.transits.yoy_pct}% vs a year ago` : ""} · PortWatch, to ${c.transits.latest_date}`
    : "";
  return (
    `<div style="font-weight:600;font-size:13px">${esc(c.name)}</div>` +
    `<div><span style="color:${L.hex}">${esc(L.glyph)}</span> ${esc(L.label)}${c.reasons.length ? `: ${esc(c.reasons.join("; "))}` : ""}</div>` +
    rows.map((r) => `<div style="${MUTED}">${esc(r)}</div>`).join("") +
    `<div style="margin-top:4px">${esc(storm)}</div>` +
    (tr ? `<div style="${MUTED};font-size:11px;margin-top:4px">${esc(tr)}</div>` : "") +
    `<div style="${MUTED};font-size:11px">Sea state: Open-Meteo model · click a row in the panel to analyse</div>`
  );
}

function buoyTip(b: Buoy) {
  const rows = [
    b.wave_m != null ? `Waves ${b.wave_m.toFixed(1)} m${b.wave_period_s ? ` every ${b.wave_period_s.toFixed(0)} s` : ""}` : null,
    b.wind_kn != null ? `Wind ${b.wind_kn.toFixed(0)} kn${dir(b.wind_dir)}${b.gust_kn != null ? `, gusts ${b.gust_kn.toFixed(0)} kn` : ""}` : null,
    b.pressure_hpa != null ? `Pressure ${b.pressure_hpa.toFixed(0)} hPa` : null,
    b.water_c != null || b.air_c != null ? `Water ${fmt(b.water_c, " °C", 1)} · air ${fmt(b.air_c, " °C", 1)}` : null,
  ].filter(Boolean) as string[];
  return (
    `<div style="font-weight:600;font-size:13px">${esc(`${b.type} ${b.id}`)}</div>` +
    (b.country ? `<div style="${MUTED}">${esc(b.country)}</div>` : "") +
    rows.map((r) => `<div>${esc(r)}</div>`).join("") +
    `<div style="${MUTED};font-size:11px;margin-top:4px">${esc(`${b.source === "NDBC" ? "NOAA NDBC" : "NOAA OSMC (WMO GTS)"} · measured ${ago(b.t)}`)}</div>`
  );
}

// ---------- panel ----------
export function HazardsPanel({
  state,
  ships,
  onFly,
  onAnalyze,
}: {
  state: OceanHazardsState;
  ships: { count: number; source: string } | null;
  onFly: (lon: number, lat: number, zoom: number) => void;
  onAnalyze: (corridorId: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const d = state.data;
  const flagged = d?.chokepoints.filter((c) => c.level !== "calm").length ?? 0;
  const stale = d?.sources.filter((s) => !s.ok) ?? [];
  return (
    <section
      aria-label="Ocean hazards now"
      className="glass scroll-thin pointer-events-auto absolute bottom-6 left-4 z-10 max-h-[min(62vh,calc(100vh-7.5rem))] w-[320px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl text-[12px] shadow-2xl shadow-black/50"
    >
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <span className="relative flex h-2 w-2">
          <span className={`absolute inline-flex h-full w-full rounded-full ${d ? "animate-ping bg-route/60" : "bg-ink-3"}`} />
          <span className={`relative inline-flex h-2 w-2 rounded-full ${d ? "bg-route" : "bg-ink-3"}`} />
        </span>
        <span className="whitespace-nowrap font-semibold text-ink">Ocean hazards now</span>
        <span className="truncate whitespace-nowrap text-ink-3">
          {d ? `· ${d.storms.length} storm${d.storms.length === 1 ? "" : "s"} · ${flagged} strait${flagged === 1 ? "" : "s"} flagged` : state.error ? "· unavailable" : "· loading"}
        </span>
        <span className="ml-auto text-ink-3" aria-hidden>
          {open ? "▾" : "▴"}
        </span>
      </button>

      {open && (
        <div className="space-y-4 px-4 pb-4">
          {state.error && !d && <p className="text-ink-2">Hazard feeds unavailable: {state.error}</p>}

          {d && (
            <>
              <div>
                <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-ink-3">Active tropical cyclones</h3>
                {d.storms.length === 0 ? (
                  <p className="text-ink-2">None active worldwide right now.</p>
                ) : (
                  <ul className="space-y-1">
                    {d.storms.map((s) => (
                      <li key={s.id}>
                        <button onClick={() => onFly(s.position[0], s.position[1], 4)} className="w-full rounded-lg px-2 py-1.5 text-left hover:bg-white/5">
                          <div className="flex items-baseline gap-2">
                            <span className="font-medium text-ink">{s.name}</span>
                            {s.max_wind_kmh && <span className="text-ink-2">{s.max_wind_kmh} km/h</span>}
                            <span className="ml-auto text-ink-3">GDACS {s.alert}</span>
                          </div>
                          <div className="text-ink-3">
                            {s.ports_in_path_count > 0
                              ? `${s.ports_in_path_count} port${s.ports_in_path_count === 1 ? "" : "s"} in forecast wind field`
                              : "No ports in forecast wind field"}
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-ink-3">Choke points</h3>
                <table className="w-full table-fixed border-separate border-spacing-y-0.5">
                  <colgroup>
                    <col className="w-[68px]" />
                    <col />
                    <col className="w-[42px]" />
                    <col className="w-[60px]" />
                    <col className="w-[22px]" />
                  </colgroup>
                  <thead className="sr-only">
                    <tr>
                      <th>Status</th>
                      <th>Choke point</th>
                      <th>Waves</th>
                      <th>Wind</th>
                      <th>Analyse</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.chokepoints.map((c) => {
                      const L = LEVELS[c.level];
                      return (
                        <tr key={c.id} className="group cursor-pointer" onClick={() => onFly(c.center[0], c.center[1], 5)} title={c.reasons.join("; ") || "No hazards flagged"}>
                          <td className="whitespace-nowrap rounded-l-lg py-1 pl-2 group-hover:bg-white/5">
                            <span style={{ color: L.hex }} aria-hidden>
                              {L.glyph}
                            </span>{" "}
                            <span className="text-ink-2">{L.label}</span>
                          </td>
                          <td className="truncate py-1 pl-1 text-ink group-hover:bg-white/5">{short(c.name)}</td>
                          <td className="whitespace-nowrap py-1 text-right tabular-nums text-ink-2 group-hover:bg-white/5">{fmt(c.wave_m, " m", 1)}</td>
                          <td className="whitespace-nowrap py-1 pl-2 text-right tabular-nums text-ink-2 group-hover:bg-white/5">{fmt(c.wind_kmh, " km/h")}</td>
                          <td className="rounded-r-lg py-1 pl-1 pr-1 text-right group-hover:bg-white/5">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onAnalyze(c.id);
                              }}
                              aria-label={`Analyse ${c.name} in Choke Points`}
                              className="rounded px-1 text-ink-3 hover:text-ink"
                            >
                              →
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="space-y-1.5 border-t border-white/5 pt-3 text-ink-3">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>Measured waves</span>
                  {WAVE_STEPS.map((s) => (
                    <span key={s.label} className="inline-flex items-center gap-1">
                      <span className="inline-block h-2 w-2 rounded-full" style={{ background: s.hex }} />
                      {s.label}
                    </span>
                  ))}
                  <span className="inline-flex items-center gap-1">
                    <span className="inline-block h-1.5 w-1.5 rounded-full bg-[#78828f]" />
                    wind only
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>Storm winds</span>
                  {SWATHS.map((s) => (
                    <span key={s.kmh} className="inline-flex items-center gap-1">
                      <span className="inline-block h-2 w-3 rounded-sm" style={{ background: s.hex, opacity: 0.4 + s.alpha / 255 }} />≥{s.kmh}
                    </span>
                  ))}
                  <span>km/h · ▭ forecast cone</span>
                </div>
                {ships && ships.count > 0 && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span>
                      {ships.count} AIS ships under way ({ships.source})
                    </span>
                    {Object.values(CLASSES).map((c) => (
                      <span key={c.label} className="inline-flex items-center gap-1">
                        <svg width="8" height="8" viewBox="0 0 48 48" aria-hidden>
                          <path d="M24 4 L38 42 L24 33 L10 42 Z" fill={c.hex} />
                        </svg>
                        {c.label}
                      </span>
                    ))}
                  </div>
                )}
                <div>{d.buoys.length.toLocaleString()} buoys, ships and coastal stations reporting in the last 6 h</div>
              </div>

              <div className="text-[11px] leading-relaxed text-ink-3">
                Updated {ago(d.generated)}.{" "}
                {stale.length > 0 && <span className="text-ink-2">Unavailable: {stale.map((s) => s.name).join(", ")}. </span>}
                Sources:{" "}
                {d.sources.map((s, i) => (
                  <span key={s.name}>
                    <a href={s.url} target="_blank" rel="noreferrer" className="underline decoration-white/20 hover:text-ink-2">
                      {s.attribution}
                    </a>
                    {i < d.sources.length - 1 ? "; " : ""}
                  </span>
                ))}
                {ships && ships.count > 0 && (
                  <>
                    ;{" "}
                    <a href="https://www.digitraffic.fi/en/" target="_blank" rel="noreferrer" className="underline decoration-white/20 hover:text-ink-2">
                      AIS: Fintraffic / digitraffic.fi (CC BY 4.0)
                    </a>
                  </>
                )}
                . Choke-point sea state is model data; station dots are measurements.
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

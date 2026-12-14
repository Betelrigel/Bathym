"use client";

/**
 * Live AIS ships, shown as an overlay on the Live Ocean Hazards entry view where a free real feed exists.
 * Polls /api/vessels/live, dead-reckons each vessel forward from SOG + COG between polls,
 * and eases to the next reported fix so ships glide instead of jumping.
 */
import { IconLayer } from "@deck.gl/layers";
import type { Layer, PickingInfo } from "@deck.gl/core";
import { useEffect, useMemo, useRef, useState } from "react";
import type { LiveVesselCollection, LiveVesselProps } from "@/lib/live-vessels";

type LngLat = [number, number];

interface Track {
  p: LiveVesselProps;
  fix: LngLat; // reported position
  fixAt: number; // epoch ms of that position
  from: LngLat | null; // where it was drawn when the new fix arrived
  blendStart: number;
}

const TICK_MS = 500;
const BLEND_MS = 2500;
const MAX_DR_MS = 15 * 60 * 1000; // never extrapolate a stale fix further than 15 min
const M_PER_DEG = 111_320;

/** Categorical, dark-surface steps: three hues + neutral. Identity is also in the tooltip and badge. */
export const CLASSES = {
  cargo: { label: "Cargo", hex: "#338ced", rgb: [51, 140, 237] as [number, number, number] },
  tanker: { label: "Tanker", hex: "#e76624", rgb: [231, 102, 36] as [number, number, number] },
  passenger: { label: "Passenger", hex: "#00a888", rgb: [0, 168, 136] as [number, number, number] },
  other: { label: "Other", hex: "#9c9c9c", rgb: [156, 156, 156] as [number, number, number] },
};
type Cls = keyof typeof CLASSES;
function cls(type: string): Cls {
  const t = type.toLowerCase();
  if (t.includes("tanker") || t.includes("lng")) return "tanker";
  if (/(cargo|container|bulk|ro-ro)/.test(t)) return "cargo";
  if (/(passenger|ferry|cruise)/.test(t)) return "passenger";
  return "other";
}

// arrow pointing north; rotated by COG
const ARROW = {
  url: `data:image/svg+xml;utf8,${encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' width='48' height='48' viewBox='0 0 48 48'><path d='M24 4 L38 42 L24 33 L10 42 Z' fill='white'/></svg>",
  )}`,
  width: 48,
  height: 48,
  anchorY: 24,
  mask: true,
};

/** Dead reckoning on a local flat approximation (fine over minutes). */
function advance([lon, lat]: LngLat, sog: number, cog: number, ms: number): LngLat {
  const d = sog * 0.514444 * (Math.min(Math.max(ms, 0), MAX_DR_MS) / 1000);
  const r = (cog * Math.PI) / 180;
  const dLat = (d * Math.cos(r)) / M_PER_DEG;
  const dLon = (d * Math.sin(r)) / (M_PER_DEG * Math.max(0.05, Math.cos((lat * Math.PI) / 180)));
  return [lon + dLon, lat + dLat];
}

function positionAt(t: Track, now: number): LngLat {
  const target = advance(t.fix, t.p.sog, t.p.cog, now - t.fixAt);
  if (!t.from) return target;
  const k = Math.min(1, (now - t.blendStart) / BLEND_MS);
  if (k >= 1) return target;
  const e = k * k * (3 - 2 * k); // smoothstep
  let dLon = target[0] - t.from[0];
  if (dLon > 180) dLon -= 360;
  if (dLon < -180) dLon += 360;
  return [t.from[0] + dLon * e, t.from[1] + (target[1] - t.from[1]) * e];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export interface LiveOverviewState {
  layers: Layer[];
  tooltip: (info: PickingInfo) => { html: string; style: Record<string, string> } | null;
  count: number;
  live: boolean | null;
  meta: LiveVesselCollection["meta"] | null;
}

export function useLiveOverview(active: boolean): LiveOverviewState {
  const tracks = useRef(new Map<string, Track>());
  const [list, setList] = useState<Track[]>([]);
  const [meta, setMeta] = useState<LiveVesselCollection["meta"] | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // polling: immediately on activation, then every poll_after_s while active and visible
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout>;
    let cancelled = false;
    const poll = async () => {
      let next = 25;
      try {
        if (document.visibilityState === "visible") {
          const res = await fetch("/api/vessels/live");
          const fc: LiveVesselCollection = await res.json();
          if (cancelled) return;
          next = fc.meta.poll_after_s || 25;
          const t = Date.now();
          const map = tracks.current;
          const seen = new Set<string>();
          for (const f of fc.features) {
            const id = f.properties.id;
            seen.add(id);
            const prev = map.get(id);
            map.set(id, {
              p: f.properties,
              fix: f.geometry.coordinates,
              fixAt: Math.min(f.properties.ts, t),
              from: prev ? positionAt(prev, t) : null,
              blendStart: t,
            });
          }
          for (const id of map.keys()) if (!seen.has(id)) map.delete(id);
          setList([...map.values()]);
          setMeta(fc.meta);
        }
      } catch (e) {
        console.warn("live vessels poll failed", e);
      }
      if (!cancelled) timer = setTimeout(poll, next * 1000);
    };
    // a poll skipped while the page was hidden runs as soon as it becomes visible again
    const onVisible = () => {
      if (document.visibilityState !== "visible" || cancelled) return;
      clearTimeout(timer);
      poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active]);

  // animation clock (only while the overview is on screen)
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [active]);

  const layers = useMemo<Layer[]>(() => {
    if (!active || !list.length) return [];
    const common = {
      data: list,
      getIcon: () => ARROW,
      getPosition: (t: Track) => positionAt(t, now),
      getAngle: (t: Track) => -t.p.cog, // deck rotates counter-clockwise
      sizeUnits: "pixels" as const,
      billboard: false,
      updateTriggers: { getPosition: now },
    };
    return [
      // dark halo underneath keeps overlapping arrows separable
      new IconLayer<Track>({ ...common, id: "live-vessels-halo", getSize: 17, getColor: [4, 7, 13, 220] }),
      new IconLayer<Track>({
        ...common,
        id: "live-vessels",
        getSize: 13,
        getColor: (t) => [...CLASSES[cls(t.p.type)].rgb, 255] as [number, number, number, number],
        pickable: true,
        autoHighlight: true,
        highlightColor: [255, 255, 255, 255],
      }),
    ];
  }, [active, list, now]);

  const tooltip = (info: PickingInfo) => {
    if (info.layer?.id !== "live-vessels" || !info.object) return null;
    const p = (info.object as Track).p;
    const muted = "color:#93a1b3";
    const ageMin = Math.max(0, Math.round((Date.now() - p.ts) / 60000));
    const ids = [
      p.imo ? `IMO ${p.imo}` : null,
      p.callsign ? `Call sign ${p.callsign}` : null,
      `MMSI ${p.id}`,
    ].filter(Boolean).join(" · ");
    const dims = [p.length_m ? `${p.length_m} m long` : null, p.draught_m ? `draught ${p.draught_m} m` : null].filter(Boolean).join(" · ");
    return {
      html:
        `<div style="font-weight:600;font-size:13px">${esc(p.name)}</div>` +
        `<div>${esc(p.flag ? `${p.flag} flag${p.flag_iso2 ? ` (${p.flag_iso2})` : ""}` : "Flag unknown")}</div>` +
        `<div style="${muted};margin-top:4px">${esc([p.type, p.status].filter(Boolean).join(" · "))}</div>` +
        `<div style="${muted}">${esc(`${p.sog} kn · course ${p.cog}°`)}</div>` +
        `<div style="margin-top:4px">→ ${esc(p.destination ?? "destination not reported")}</div>` +
        (dims ? `<div style="${muted}">${esc(dims)}</div>` : "") +
        `<div style="${muted};margin-top:4px;font-size:11px">${esc(ids)}</div>` +
        `<div style="${muted};font-size:11px">${esc(`${p.source} · fix ${ageMin ? `${ageMin} min` : "<1 min"} ago`)}</div>`,
      style: { background: "rgba(10,15,25,.94)", color: "#e6edf5", fontSize: "12px", lineHeight: "1.45", borderRadius: "8px", padding: "8px 10px", border: "1px solid rgba(255,255,255,.08)", maxWidth: "280px" },
    };
  };

  return { layers, tooltip, count: list.length, live: meta ? meta.live : null, meta };
}

"use client";

import { useEffect, useId, useRef, useState } from "react";
import { api, type ChokeAnalysis, type ChokeList, type GapsOk, type PortHit, type RouteOk, type VesselsData } from "@/lib/api";
import { TIER_HEX, TIER_LABEL, VESSEL_COLORS, vesselClass, vulnTier, type VesselClass } from "./theme";

/* ================================================================== atoms */

function Header({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <header className="mb-5">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      {children && <p className="mt-1 text-[13px] leading-relaxed text-ink-2">{children}</p>}
    </header>
  );
}

function Stat({ label, value, unit }: { label: string; value: React.ReactNode; unit?: string }) {
  return (
    <div className="rounded-xl bg-white/[0.04] px-3 py-2.5">
      <div className="text-[11px] uppercase tracking-wider text-ink-3">{label}</div>
      <div className="tabular mt-0.5 text-lg font-semibold">
        {value}
        {unit && <span className="ml-1 text-xs font-normal text-ink-2">{unit}</span>}
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-5">
      <h3 className="mb-2 text-[11px] font-medium uppercase tracking-wider text-ink-3">{title}</h3>
      {children}
    </section>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="mt-4 text-[11px] leading-relaxed text-ink-3">{children}</p>;
}

function TierBadge({ score }: { score: number }) {
  const t = vulnTier(score);
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] text-ink">
      <svg width="8" height="8" aria-hidden>
        <circle cx="4" cy="4" r="4" fill={TIER_HEX[t]} />
      </svg>
      {TIER_LABEL[t]}
    </span>
  );
}

function Button({ children, onClick, disabled, variant = "primary" }: { children: React.ReactNode; onClick?: () => void; disabled?: boolean; variant?: "primary" | "ghost" }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`w-full rounded-xl px-4 py-2.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
        variant === "primary" ? "bg-route text-abyss hover:brightness-110" : "bg-white/[0.06] text-ink hover:bg-white/10"
      }`}
    >
      {children}
    </button>
  );
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 py-1.5 text-sm">
      <span>{label}</span>
      <button
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative h-5 w-9 rounded-full transition-colors ${checked ? "bg-route" : "bg-white/15"}`}
      >
        <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${checked ? "left-[18px]" : "left-0.5"}`} />
      </button>
    </label>
  );
}

/** Single-series line with a hover crosshair + tooltip. */
function Sparkline({ data, xLabel, yLabel, color = "#22d3ee", height = 64, formatX = (x: number | string) => String(x) }: {
  data: [number | string, number][];
  xLabel: string;
  yLabel: string;
  color?: string;
  height?: number;
  formatX?: (x: number | string) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 340, H = height, pad = 2;
  if (data.length < 2) return null;
  const ys = data.map((d) => d[1]);
  const max = Math.max(...ys, 1);
  const x = (i: number) => pad + (i / (data.length - 1)) * (W - pad * 2);
  const y = (v: number) => H - pad - (v / max) * (H - pad * 2 - 4);
  const path = data.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d[1]).toFixed(1)}`).join("");
  const h = hover != null ? data[hover] : null;
  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label={`${yLabel} by ${xLabel}`}
        onMouseMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const i = Math.round(((e.clientX - r.left) / r.width) * (data.length - 1));
          setHover(Math.max(0, Math.min(data.length - 1, i)));
        }}
        onMouseLeave={() => setHover(null)}
      >
        <line x1={0} x2={W} y1={H - pad} y2={H - pad} stroke="rgba(255,255,255,.08)" />
        <path d={`${path}L${x(data.length - 1)},${H - pad}L${x(0)},${H - pad}Z`} fill={color} opacity={0.08} />
        <path d={path} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" />
        {hover != null && (
          <>
            <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} stroke="rgba(255,255,255,.3)" />
            <circle cx={x(hover)} cy={y(data[hover][1])} r={4} fill={color} stroke="#04070d" strokeWidth={2} />
          </>
        )}
      </svg>
      <div className="tabular mt-1 flex justify-between text-[10px] text-ink-3">
        <span>{h ? `${formatX(h[0])}` : formatX(data[0][0])}</span>
        <span className="text-ink-2">{h ? `${yLabel}: ${h[1]}` : `max ${max}`}</span>
        <span>{h ? "" : formatX(data[data.length - 1][0])}</span>
      </div>
    </div>
  );
}

function PortInput({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const id = useId();
  const [hits, setHits] = useState<PortHit[]>([]);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <div className="relative">
      <label htmlFor={id} className="text-[11px] uppercase tracking-wider text-ink-3">{label}</label>
      <input
        id={id}
        value={value}
        autoComplete="off"
        onChange={(e) => {
          const v = e.target.value;
          onChange(v);
          clearTimeout(timer.current);
          if (v.length >= 2 && !/^-?\d/.test(v))
            timer.current = setTimeout(() => api.ports(v).then((h) => { setHits(h); setOpen(true); }).catch(() => setHits([])), 180);
          else setOpen(false);
        }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        placeholder="Port, UN/LOCODE or lon,lat"
        className="mt-1 w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-sm outline-none placeholder:text-ink-3 focus:border-route/60"
      />
      {open && hits.length > 0 && (
        <ul className="glass absolute z-30 mt-1 max-h-56 w-full overflow-auto rounded-xl py-1 text-sm">
          {hits.map((h) => (
            <li key={h.locode}>
              <button
                onMouseDown={() => { onChange(h.name); setOpen(false); }}
                className="flex w-full justify-between px-3 py-1.5 text-left hover:bg-white/5"
              >
                <span>{h.name}</span>
                <span className="text-xs text-ink-3">{h.locode} · {h.country}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ================================================================== Safe Routes */

export function RoutesPanel({ route, vessels, selection, onRoute }: {
  route: RouteOk | null;
  vessels: VesselsData | null;
  selection: VesselsData["vessels"][number] | null;
  onRoute: (r: RouteOk | null) => void;
}) {
  const [origin, setOrigin] = useState("Shanghai");
  const [destination, setDestination] = useState("Rotterdam");
  const [avoid, setAvoid] = useState(false);
  const [congestion, setCongestion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.route({ origin, destination, avoid_choke_points: avoid, congestion_weight: congestion });
      if (!r.ok) { setError(r.message); onRoute(null); }
      else onRoute(r);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const counts = vessels?.vessels.reduce<Record<VesselClass, number>>(
    (acc, v) => ((acc[vesselClass(v.type)] += 1), acc),
    { container: 0, tanker: 0, bulk: 0, other: 0 },
  );

  return (
    <div>
      <Header title="Safe Routes">Shortest sea route on the global lane graph, with optional choke-point and congestion avoidance.</Header>
      <div className="space-y-3">
        <PortInput label="Origin" value={origin} onChange={setOrigin} />
        <PortInput label="Destination" value={destination} onChange={setDestination} />
        <Toggle label="Avoid choke points" checked={avoid} onChange={setAvoid} />
        <div>
          <div className="flex justify-between text-sm">
            <label htmlFor="cw">Avoid congestion</label>
            <span className="tabular text-ink-2">{congestion === 0 ? "off" : congestion.toFixed(1)}</span>
          </div>
          <input id="cw" type="range" min={0} max={1} step={0.1} value={congestion} onChange={(e) => setCongestion(+e.target.value)} className="mt-1 w-full accent-[#22d3ee]" />
        </div>
        <Button onClick={run} disabled={busy || !origin || !destination}>{busy ? "Routing…" : "Plot route"}</Button>
        {error && <p className="rounded-lg bg-[#dc3c3d]/15 px-3 py-2 text-sm text-[#ffb4b4]">{error}</p>}
      </div>

      {route && (
        <>
          <Section title={`${route.origin.name} → ${route.destination.name}`}>
            <div className="grid grid-cols-3 gap-2">
              <Stat label="Distance" value={route.distance_nm.toLocaleString()} unit="nm" />
              <Stat label="Transit" value={route.est_days} unit={`d @${route.speed_knots}kn`} />
              <Stat label="Traffic" value={route.traffic.level} />
            </div>
            {route.comparison && route.comparison.extra_km > 0 && (
              <p className="mt-2 text-[13px] text-ink-2">
                +{Math.round(route.comparison.extra_km / 1.852).toLocaleString()} nm (+{route.comparison.extra_days} d) versus the shortest route
                {route.comparison.shortest_crosses.length > 0 && <> via {route.comparison.shortest_crosses.join(", ")}</>}.
              </p>
            )}
          </Section>
          <Section title="Choke points crossed">
            {route.choke_points_crossed.length ? (
              <div className="flex flex-wrap gap-1.5">
                {route.choke_points_crossed.map((c) => (
                  <span key={c.id} className="rounded-full bg-white/[0.06] px-2.5 py-1 text-xs">{c.name}</span>
                ))}
              </div>
            ) : (
              <p className="text-sm text-ink-2">None</p>
            )}
          </Section>
          <Section title="Traffic density along route (index 0–100)">
            <Sparkline data={route.traffic.profile as [number, number][]} xLabel="km from origin" yLabel="index" formatX={(x) => `${Number(x).toLocaleString()} km`} />
          </Section>
        </>
      )}

      <Section title="Vessels">
        {vessels && counts && (
          <>
            <ul className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              {(Object.keys(VESSEL_COLORS) as VesselClass[]).map((k) => (
                <li key={k} className="flex items-center justify-between">
                  <span className="flex items-center gap-2">
                    <svg width="10" height="10" aria-hidden><circle cx="5" cy="5" r="4" fill={VESSEL_COLORS[k].hex} stroke="#04070d" strokeWidth="1" /></svg>
                    {VESSEL_COLORS[k].label}
                  </span>
                  <span className="tabular text-ink-2">{counts[k]}</span>
                </li>
              ))}
            </ul>
            {vessels.simulated && (
              <p className="mt-2 rounded-lg bg-[#fbb315]/10 px-3 py-2 text-[12px] text-[#fcd27a]">
                Simulated positions. Add an AISStream.io key to the data workflow for a real AIS snapshot.
              </p>
            )}
          </>
        )}
        {selection && (
          <div className="mt-3 rounded-xl bg-white/[0.04] p-3 text-sm">
            <div className="font-medium">{selection.name || selection.id}</div>
            <div className="tabular mt-1 text-ink-2">
              {selection.type} · {selection.sog ?? "–"} kn · {selection.cog ?? "–"}° · {selection.lat.toFixed(2)}, {selection.lon.toFixed(2)}
            </div>
          </div>
        )}
      </Section>
      <Note>Planning-grade routes on the searoute marnet network. Not for navigation. Density: {route?.traffic.source ?? "modelled lane volumes"}.</Note>
    </div>
  );
}

/* ================================================================== Bathymetry */

const PRESETS: { name: string; bbox: [number, number, number, number] }[] = [
  { name: "MH370 search corridor", bbox: [84, -42, 104, -29] },
  { name: "Mid-Atlantic Ridge", bbox: [-45, 10, -20, 40] },
  { name: "Southern Ocean (Pacific)", bbox: [-170, -68, -100, -50] },
  { name: "South China Sea", bbox: [105, 2, 122, 23] },
  { name: "Gulf of Mexico", bbox: [-98, 18, -80, 31] },
];

export function GapsPanel(p: {
  gaps: GapsOk | null;
  selection: Record<string, number> | null;
  relief3d: boolean;
  setRelief3d: (v: boolean) => void;
  exaggeration: number;
  setExaggeration: (v: number) => void;
  getBounds: () => { min_lon: number; min_lat: number; max_lon: number; max_lat: number } | null;
  onGaps: (g: GapsOk | null, fit?: [number, number, number, number]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState<string>("");

  const analyze = async (bbox: { min_lon: number; min_lat: number; max_lon: number; max_lat: number }, name: string, fit?: [number, number, number, number]) => {
    setBusy(true);
    setError(null);
    try {
      const g = await api.gaps(bbox);
      if (!g.ok) { setError(g.message); p.onGaps(null); }
      else { setLabel(name); p.onGaps(g, fit); }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const g = p.gaps;
  return (
    <div>
      <Header title="Bathymetry Gaps">Seafloor relief and where it is still unmapped or only known at low resolution.</Header>

      <Toggle label="3D seafloor relief" checked={p.relief3d} onChange={p.setRelief3d} />
      {p.relief3d && (
        <div className="mb-2">
          <div className="flex justify-between text-sm">
            <label htmlFor="ex">Vertical exaggeration</label>
            <span className="tabular text-ink-2">×{p.exaggeration}</span>
          </div>
          <input id="ex" type="range" min={1} max={40} step={1} value={p.exaggeration} onChange={(e) => p.setExaggeration(+e.target.value)} className="mt-1 w-full accent-[#22d3ee]" />
          <p className="text-[11px] text-ink-3">Tilt the map with right-drag or Ctrl+drag.</p>
        </div>
      )}

      <div className="mt-3 space-y-2">
        <Button onClick={() => { const b = p.getBounds(); if (b) analyze(b, "Current view"); }} disabled={busy}>
          {busy ? "Analysing…" : "Analyse current view"}
        </Button>
        <div className="flex flex-wrap gap-1.5">
          {PRESETS.map((pr) => (
            <button
              key={pr.name}
              onClick={() => analyze({ min_lon: pr.bbox[0], min_lat: pr.bbox[1], max_lon: pr.bbox[2], max_lat: pr.bbox[3] }, pr.name, pr.bbox)}
              className="rounded-full bg-white/[0.06] px-3 py-1 text-xs text-ink-2 hover:bg-white/10 hover:text-ink"
            >
              {pr.name}
            </button>
          ))}
        </div>
        {error && <p className="rounded-lg bg-[#dc3c3d]/15 px-3 py-2 text-sm text-[#ffb4b4]">{error}</p>}
      </div>

      {g && (
        <>
          <Section title={label}>
            <div className="mb-1 flex items-baseline justify-between">
              <span className="tabular text-3xl font-semibold">{g.unmapped_pct}%</span>
              <span className="text-sm text-ink-2">unmapped or low-resolution</span>
            </div>
            {/* two-segment bar: mapped vs unmapped, 2px surface gap */}
            <div className="flex h-2.5 w-full gap-[2px] overflow-hidden rounded-full" role="img" aria-label={`${g.coverage_pct}% mapped, ${g.unmapped_pct}% unmapped`}>
              <div className="h-full rounded-l-full bg-[#338ced]" style={{ width: `${g.coverage_pct}%` }} />
              <div className="h-full flex-1 rounded-r-full bg-gap/80" />
            </div>
            <div className="mt-1.5 flex justify-between text-[11px] text-ink-2">
              <span className="flex items-center gap-1.5"><i className="inline-block h-2 w-2 rounded-full bg-[#338ced]" />Mapped {g.coverage_pct}%</span>
              <span className="flex items-center gap-1.5"><i className="inline-block h-2 w-2 rounded-full bg-gap" />Gap cells {g.gap_area_pct}% of area</span>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Stat label="Mean depth" value={Math.abs(g.depth.mean_m).toLocaleString()} unit="m" />
              <Stat label="Deepest" value={Math.abs(g.depth.deepest_m).toLocaleString()} unit="m" />
              <Stat label="Roughness" value={g.terrain.roughness_m} unit="m σ" />
              <Stat label="Area" value={(g.area_km2 / 1e6).toFixed(2)} unit="M km²" />
            </div>
            <p className="mt-3 text-sm"><span className="text-ink-3">Survey status:</span> {g.survey_status}</p>
            <p className="text-sm"><span className="text-ink-3">Terrain:</span> {g.terrain.class}</p>
          </Section>
          {g.areas_of_interest.length > 0 && (
            <Section title="Areas of interest">
              {g.areas_of_interest.map((a) => (
                <div key={a.id} className="rounded-xl border border-[#f472b6]/30 bg-[#f472b6]/5 p-3 text-[13px]">
                  <div className="font-medium text-[#f9a8d4]">{a.name}</div>
                  <div className="mt-1 text-ink-2">{a.note}</div>
                </div>
              ))}
            </Section>
          )}
        </>
      )}

      {p.selection && (
        <Section title="Selected gap cell">
          <div className="grid grid-cols-3 gap-2">
            <Stat label="Mapped" value={p.selection.mapped_pct} unit="%" />
            <Stat label="Depth" value={Math.abs(p.selection.mean_depth_m).toLocaleString()} unit="m" />
            <Stat label="Rough." value={p.selection.roughness_m} unit="m" />
          </div>
        </Section>
      )}

      <Note>
        Relief: AWS Terrain Tiles (ETOPO1/GEBCO). Coverage: {g?.source ?? "see data/bathymetry-grid.json"}. Without a GEBCO TID grid
        the mapped fraction is a modelled proxy calibrated to Seabed 2030&apos;s ~26% global figure.
      </Note>
    </div>
  );
}

/* ================================================================== Choke Points */

export function ChokePanel(p: {
  corridors: ChokeList["corridors"];
  selected: string | null;
  analysis: ChokeAnalysis | null;
  simulation: { baseline: RouteOk | null; detour: RouteOk | null; lane: string } | null;
  onSelect: (id: string) => void;
  onBack: () => void;
  onSimulate: (s: { baseline: RouteOk | null; detour: RouteOk | null; lane: string } | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [simMsg, setSimMsg] = useState<string | null>(null);
  const a = p.selected && p.analysis?.id === p.selected ? p.analysis : null;

  useEffect(() => setSimMsg(null), [p.selected]);

  if (!a) {
    const sorted = [...p.corridors].sort((x, y) => y.vulnerability - x.vulnerability);
    return (
      <div>
        <Header title="Choke Points">Critical maritime bottlenecks ranked by modelled vulnerability. Select one to analyse.</Header>
        <ul className="space-y-1.5">
          {sorted.map((c) => (
            <li key={c.id}>
              <button onClick={() => p.onSelect(c.id)} className="w-full rounded-xl bg-white/[0.03] p-3 text-left transition hover:bg-white/[0.07]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">{c.name}</span>
                  <TierBadge score={c.vulnerability} />
                </div>
                <div className="mt-2 flex items-center gap-3">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
                    <div className="h-full rounded-full" style={{ width: `${c.vulnerability}%`, background: TIER_HEX[vulnTier(c.vulnerability)] }} />
                  </div>
                  <span className="tabular w-7 text-right text-sm">{c.vulnerability}</span>
                </div>
                <div className="tabular mt-1.5 flex justify-between text-[11px] text-ink-3">
                  <span>{c.lane_share_pct}% of modelled lanes</span>
                  <span>
                    {c.transits_30d != null ? `${c.transits_30d}/day` : "–"}
                    {c.transits_change_pct != null && ` (${c.transits_change_pct > 0 ? "+" : ""}${c.transits_change_pct}% y/y)`}
                  </span>
                </div>
              </button>
            </li>
          ))}
        </ul>
        <Note>Vulnerability blends lane centrality, detour penalty, lack of alternatives and live transit disruption (IMF PortWatch).</Note>
      </div>
    );
  }

  const simulate = async () => {
    setBusy(true);
    setSimMsg(null);
    const top = a.closure_simulation.top_rerouted[0];
    const lane = top?.lane ?? a.closure_simulation.unreachable_examples[0];
    if (!lane) { setBusy(false); return; }
    const [o, d] = lane.split(" - ");
    try {
      const [baseline, detour] = await Promise.all([
        api.route({ origin: o, destination: d }),
        api.route({ origin: o, destination: d, avoid_corridors: [a.id] }),
      ]);
      p.onSimulate({ baseline: baseline.ok ? baseline : null, detour: detour.ok ? detour : null, lane });
      if (!detour.ok) setSimMsg(detour.message);
    } catch (e) {
      setSimMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const lt = a.live_transits;
  const comp = a.vulnerability.components;
  return (
    <div>
      <button onClick={p.onBack} className="mb-3 text-sm text-ink-2 hover:text-ink">← All choke points</button>
      <Header title={a.name}>{a.region} · narrowest ~{a.min_width_km} km</Header>

      <div className="flex items-end justify-between">
        <div>
          <div className="text-[11px] uppercase tracking-wider text-ink-3">Vulnerability</div>
          <div className="tabular text-4xl font-semibold">{a.vulnerability.score}<span className="text-base text-ink-3">/100</span></div>
        </div>
        <TierBadge score={a.vulnerability.score} />
      </div>
      <ul className="mt-3 space-y-1.5 text-[12px]">
        {([
          ["Lane centrality", comp.centrality],
          ["Detour penalty", comp.detour_penalty],
          ["No sea alternative", comp.no_alternative],
          ["Live disruption", comp.live_disruption],
        ] as [string, number][]).map(([k, v]) => (
          <li key={k} className="flex items-center gap-3">
            <span className="w-32 text-ink-2">{k}</span>
            <div className="h-1.5 flex-1 rounded-full bg-white/[0.06]">
              <div className="h-full rounded-full bg-[#338ced]" style={{ width: `${Math.max(2, v * 100)}%` }} />
            </div>
            <span className="tabular w-8 text-right">{v.toFixed(2)}</span>
          </li>
        ))}
      </ul>

      {lt && (
        <Section title="Daily transits, last 90 days">
          <div className="mb-2 flex items-baseline justify-between text-sm">
            <span><span className="tabular text-xl font-semibold">{lt.avg_daily_30d}</span> <span className="text-ink-2">/day (30-day avg)</span></span>
            {lt.change_vs_year_ago_pct != null && (
              <span className={lt.change_vs_year_ago_pct < -20 ? "text-[#f18a59]" : "text-ink-2"}>
                {lt.change_vs_year_ago_pct > 0 ? "+" : ""}{lt.change_vs_year_ago_pct}% y/y
              </span>
            )}
          </div>
          <Sparkline data={lt.series_90d} xLabel="date" yLabel="transits" color="#338ced" />
          <p className="mt-2 text-[12px] text-ink-2">Status: {lt.status}. Year-ago 30-day avg {lt.avg_daily_30d_year_ago}/day. IMF PortWatch, to {lt.latest_date}.</p>
        </Section>
      )}

      <Section title="Closure simulation">
        <p className="text-[13px] leading-relaxed">{a.closure_simulation.headline}</p>
        {a.closure_simulation.top_rerouted.length > 0 && (
          <table className="tabular mt-2 w-full text-[12px]">
            <thead>
              <tr className="text-left text-ink-3"><th className="font-normal">Lane</th><th className="text-right font-normal">+days</th><th className="text-right font-normal">+nm</th></tr>
            </thead>
            <tbody>
              {a.closure_simulation.top_rerouted.slice(0, 5).map((l) => (
                <tr key={l.lane} className="border-t border-white/5">
                  <td className="py-1 pr-2">{l.lane}</td>
                  <td className="py-1 text-right">{l.extra_days}</td>
                  <td className="py-1 text-right">{Math.round(l.extra_km / 1.852).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {a.closure_simulation.unreachable_examples.length > 0 && (
          <p className="mt-2 text-[12px] text-ink-2">Cut off: {a.closure_simulation.unreachable_examples.slice(0, 4).join("; ")}</p>
        )}
        <div className="mt-3">
          <Button variant="ghost" onClick={simulate} disabled={busy}>{busy ? "Simulating…" : "Show detour on map"}</Button>
        </div>
        {p.simulation && (
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-2">
            <span>{p.simulation.lane}</span>
            <span className="flex items-center gap-1.5"><i className="inline-block h-0.5 w-4 bg-[#93a1b3]" />Normal {p.simulation.baseline?.distance_nm.toLocaleString()} nm</span>
            {p.simulation.detour && <span className="flex items-center gap-1.5"><i className="inline-block h-0.5 w-4 bg-[#e76624]" />Closed {p.simulation.detour.distance_nm.toLocaleString()} nm</span>}
          </div>
        )}
        {simMsg && <p className="mt-2 text-[12px] text-[#f18a59]">{simMsg}</p>}
      </Section>

      <Section title="Detours">
        <p className="text-[13px] text-ink-2">{a.detours.summary}</p>
        {a.detours.modelled_detour_corridors.length > 0 && (
          <p className="mt-1 text-[12px] text-ink-3">Modelled: {a.detours.modelled_detour_corridors.join(", ")}</p>
        )}
      </Section>

      <Section title="Key commodities">
        <ul className="space-y-2">
          {a.commodities.map((c) => (
            <li key={c.name} className="text-[13px]"><span className="font-medium">{c.name}</span> <span className="text-ink-2">— {c.note}</span></li>
          ))}
        </ul>
      </Section>

      <Section title="Most exposed economies (container port traffic)">
        <ul className="grid grid-cols-2 gap-x-4 gap-y-1 text-[12px]">
          {a.exposed_economies.map((e) => (
            <li key={e.iso3} className="tabular flex justify-between">
              <span>{e.country ?? e.iso3}</span>
              <span className="text-ink-3">{e.teu ? `${(e.teu / 1e6).toFixed(1)}M TEU` : "–"}</span>
            </li>
          ))}
        </ul>
      </Section>
      <Note>{a.centrality.explanation} Commodity notes are indicative (EIA, UNCTAD). Sources: {a.sources.join("; ")}.</Note>
    </div>
  );
}

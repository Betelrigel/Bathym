"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type ChokeAnalysis, type ChokeList, type DensityData, type GapsOk, type RouteOk, type VesselsData, type BathyCells } from "@/lib/api";
import type { MapViewHandle } from "./MapView";
import { GapsPanel, RoutesPanel } from "./panels";
import { ChokeLegend, ChokePanel } from "./ChokeStory";
import { TABS, type Tab, type View } from "./theme";
import { useLiveOverview } from "./LiveOverview";
import { HazardsPanel, useOceanHazards } from "./OceanHazards";

const MapView = dynamic(() => import("./MapView"), { ssr: false });

export type Selection =
  | { kind: "vessel"; object: VesselsData["vessels"][number] }
  | { kind: "gap"; object: { properties: Record<string, number> } }
  | null;

export default function BathymApp() {
  const mapRef = useRef<MapViewHandle>(null);
  const [tab, setTab] = useState<View>("live-overview");
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [selection, setSelection] = useState<Selection>(null);

  // layer data
  const [density, setDensity] = useState<DensityData | null>(null);
  const [vessels, setVessels] = useState<VesselsData | null>(null);
  const [corridors, setCorridors] = useState<ChokeList["corridors"]>([]);
  const [aoi, setAoi] = useState<BathyCells["areas_of_interest"]>([]);

  // tool results
  const [route, setRoute] = useState<RouteOk | null>(null);
  const [gaps, setGaps] = useState<GapsOk | null>(null);
  const [relief3d, setRelief3d] = useState(true);
  const [exaggeration, setExaggeration] = useState(12);
  const [selectedCorridor, setSelectedCorridor] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<ChokeAnalysis | null>(null);
  const [simulation, setSimulation] = useState<{ baseline: RouteOk | null; detour: RouteOk | null; lane: string } | null>(null);

  useEffect(() => {
    api.density().then(setDensity).catch(console.error);
    api.vessels().then(setVessels).catch(console.error);
    api.chokeList().then((l) => setCorridors(l.corridors)).catch(console.error);
    fetch("/api/tools/bathymetry_cells")
      .then((r) => r.json())
      .then((b: BathyCells) => setAoi(b.areas_of_interest))
      .catch(console.error);
  }, []);

  const selectCorridor = useCallback(async (id: string) => {
    setSelectedCorridor(id);
    setSimulation(null);
    setDrawerOpen(true);
    const a = await api.choke(id);
    setAnalysis(a);
    mapRef.current?.flyTo(a.center[0], a.center[1], 4.2);
  }, []);

  const onPick = useCallback(
    (kind: "vessel" | "corridor" | "gap", object: unknown) => {
      if (kind === "corridor") return void selectCorridor((object as { id: string }).id);
      setSelection({ kind, object } as Selection);
      setDrawerOpen(true);
    },
    [selectCorridor],
  );

  // entry view: live ocean hazards worldwide, with real AIS ships overlaid where a free feed exists
  const home = tab === "live-overview";
  const hazards = useOceanHazards(home);
  const live = useLiveOverview(home);
  const overlayLayers = useMemo(() => [...hazards.layers, ...live.layers], [hazards.layers, live.layers]);
  const overlayTooltip = useCallback(
    (info: Parameters<typeof live.tooltip>[0]) => hazards.tooltip(info) ?? live.tooltip(info),
    [hazards, live],
  );
  const shipSummary = live.count
    ? { count: live.count, source: live.meta?.sources.filter((s) => s.vessels > 0).map((s) => s.coverage).join(", ") || "AIS" }
    : null;

  const goHome = () => {
    setTab("live-overview");
    setSelection(null);
    mapRef.current?.flyTo(62, 14, 1.9);
  };

  const switchTab = (t: Tab) => {
    setTab(t);
    setSelection(null);
    setDrawerOpen(true);
  };

  return (
    <main className="relative h-screen w-screen overflow-hidden bg-abyss">
      <MapView
        ref={mapRef}
        tab={tab}
        relief3d={relief3d}
        exaggeration={exaggeration}
        density={density}
        vessels={vessels}
        route={route}
        gaps={gaps}
        aoi={aoi}
        corridors={corridors}
        selectedCorridor={selectedCorridor}
        simulation={simulation}
        onPick={onPick}
        extraLayers={overlayLayers}
        extraTooltip={overlayTooltip}
      />

      {home && (
        <HazardsPanel
          state={hazards}
          ships={shipSummary}
          // shift the camera west so the target lands to the right of the ~340 px panel
          onFly={(lon, lat, zoom) => mapRef.current?.flyTo(lon - 170 / ((512 * 2 ** zoom) / 360), lat, zoom)}
          onAnalyze={(id) => {
            switchTab("chokepoints");
            selectCorridor(id);
          }}
        />
      )}

      {tab === "chokepoints" && <ChokeLegend jammed={!!simulation} hasDetour={!!simulation?.detour} />}

      {/* floating top navigation */}
      <nav className="glass pointer-events-auto absolute left-1/2 top-4 z-20 flex w-max -translate-x-1/2 items-center gap-1 rounded-full p-1 pl-4 shadow-2xl shadow-black/40">
        <button
          onClick={goHome}
          aria-label="Bathym: live ocean hazards"
          aria-current={tab === "live-overview" ? "page" : undefined}
          className="mr-2 flex items-center gap-2 rounded-full text-sm font-semibold tracking-wide transition-opacity hover:opacity-80"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden className="text-route">
            <path d="M2 15c3 0 3-2 6-2s3 2 6 2 3-2 6-2M2 19c3 0 3-2 6-2s3 2 6 2 3-2 6-2" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            <path d="M12 3v7m0 0-3-3m3 3 3-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
          Bathym
        </button>
        <div role="tablist" className="flex gap-1">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => switchTab(t.id)}
              className={`rounded-full px-4 py-1.5 text-sm transition-colors ${
                tab === t.id ? "bg-white/12 text-ink shadow-inner" : "text-ink-2 hover:bg-white/5 hover:text-ink"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        {tab !== "live-overview" && (
        <button
          onClick={() => setDrawerOpen((o) => !o)}
          aria-label={drawerOpen ? "Close panel" : "Open panel"}
          className="ml-1 rounded-full p-2 text-ink-2 hover:bg-white/5 hover:text-ink"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden>
            <rect x="3" y="4" width="18" height="16" rx="2" fill="none" stroke="currentColor" strokeWidth="2" />
            <path d="M15 4v16" stroke="currentColor" strokeWidth="2" />
          </svg>
        </button>
        )}
      </nav>

      {/* collapsible right drawer (tabs only; the entry view has its own hazards panel) */}
      {tab !== "live-overview" && (
      <aside
        className={`glass scroll-thin absolute bottom-4 right-4 top-20 z-10 w-[380px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl shadow-2xl shadow-black/50 transition-transform duration-300 ${
          drawerOpen ? "translate-x-0" : "translate-x-[calc(100%+2rem)]"
        }`}
      >
        <div className="p-5">
          {tab === "routes" && (
            <RoutesPanel
              route={route}
              vessels={vessels}
              selection={selection?.kind === "vessel" ? selection.object : null}
              onRoute={(r) => {
                setRoute(r);
                if (r) {
                  const xs = r.route.geometry.coordinates.map((c) => c[0]);
                  const ys = r.route.geometry.coordinates.map((c) => c[1]);
                  mapRef.current?.fitBounds([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
                }
              }}
            />
          )}
          {tab === "bathymetry" && (
            <GapsPanel
              gaps={gaps}
              selection={selection?.kind === "gap" ? selection.object.properties : null}
              relief3d={relief3d}
              setRelief3d={setRelief3d}
              exaggeration={exaggeration}
              setExaggeration={setExaggeration}
              getBounds={() => mapRef.current?.bounds() ?? null}
              onGaps={(g, fit) => {
                setGaps(g);
                setSelection(null);
                if (fit) mapRef.current?.fitBounds(fit);
              }}
            />
          )}
          {tab === "chokepoints" && (
            <ChokePanel
              corridors={corridors}
              selected={selectedCorridor}
              analysis={analysis}
              simulation={simulation}
              onSelect={selectCorridor}
              onBack={() => {
                setSelectedCorridor(null);
                setAnalysis(null);
                setSimulation(null);
              }}
              onSimulate={(sim) => {
                setSimulation(sim);
                const coords = [...(sim?.baseline?.route.geometry.coordinates ?? []), ...(sim?.detour?.route.geometry.coordinates ?? [])];
                if (coords.length) {
                  const xs = coords.map((c) => c[0]), ys = coords.map((c) => c[1]);
                  mapRef.current?.fitBounds([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
                }
              }}
            />
          )}
        </div>
      </aside>
      )}
    </main>
  );
}

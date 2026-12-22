"use client";

import "maplibre-gl/dist/maplibre-gl.css";
import { MapboxOverlay, type MapboxOverlayProps } from "@deck.gl/mapbox";
import { GeoJsonLayer, PathLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import type { Layer, PickingInfo } from "@deck.gl/core";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import MapGL, { useControl, type MapRef } from "react-map-gl/maplibre";
import type { StyleSpecification } from "maplibre-gl";
import type { DensityData, GapsOk, RouteOk, VesselsData, ChokeList } from "@/lib/api";
import { VESSEL_COLORS, vesselClass, vulnTier, TIER_RGB, type View } from "./theme";
import { TROUBLE } from "./choke-story";

export interface MapViewHandle {
  bounds(): { min_lon: number; min_lat: number; max_lon: number; max_lat: number } | null;
  flyTo(lon: number, lat: number, zoom?: number): void;
  fitBounds(b: [number, number, number, number]): void;
}

export interface MapViewProps {
  tab: View;
  relief3d: boolean;
  exaggeration: number;
  density: DensityData | null;
  vessels: VesselsData | null;
  route: RouteOk | null;
  gaps: GapsOk | null;
  aoi: { name: string; polygon: [number, number][] }[];
  corridors: ChokeList["corridors"];
  selectedCorridor: string | null;
  simulation: { baseline: RouteOk | null; detour: RouteOk | null } | null;
  onPick: (kind: "vessel" | "corridor" | "gap", object: unknown) => void;
  /** Extra deck.gl layers drawn on top (used by the Live Vessel Overview). */
  extraLayers?: Layer[];
  /** Tooltip for extraLayers; return null to fall through to the built-in tooltips. */
  extraTooltip?: (info: PickingInfo) => { html: string; style: Record<string, string> } | null;
}

const TERRARIUM = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

function buildStyle(showRelief: boolean): StyleSpecification {
  const vis = showRelief ? "visible" : "none";
  return {
    version: 8,
    glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
    sources: {
      omt: {
        type: "vector",
        url: "https://tiles.openfreemap.org/planet",
        attribution: '<a href="https://openfreemap.org">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/">OpenMapTiles</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      },
      dem: {
        type: "raster-dem",
        tiles: [TERRARIUM],
        encoding: "terrarium",
        tileSize: 256,
        maxzoom: 12,
        attribution: 'Relief: <a href="https://registry.opendata.aws/terrain-tiles/">AWS Terrain Tiles</a> (ETOPO1, GEBCO, SRTM)',
      },
    },
    layers: [
      // land is the background; water polygons paint the dark ocean canvas over it
      { id: "land", type: "background", paint: { "background-color": "#141a23" } },
      { id: "water", type: "fill", source: "omt", "source-layer": "water", paint: { "fill-color": "#04070d" } },
      {
        // sequential depth ramp: one hue, lighter = shallower; land is transparent
        id: "relief",
        type: "color-relief",
        source: "dem",
        layout: { visibility: vis },
        paint: {
          "color-relief-opacity": 0.95,
          "color-relief-color": [
            "interpolate", ["linear"], ["elevation"],
            -10000, "#030a17", -6000, "#0a1d3b", -4500, "#0f3060", -3000, "#16477f",
            -1500, "#1d5f9c", -200, "#3b82c4", -1, "#6aabf1", 0, "rgba(0,0,0,0)",
          ],
        },
      },
      {
        id: "hillshade",
        type: "hillshade",
        source: "dem",
        layout: { visibility: vis },
        paint: {
          "hillshade-exaggeration": 0.55,
          "hillshade-shadow-color": "#000000",
          "hillshade-highlight-color": "#bcd7ff",
          "hillshade-accent-color": "#02060d",
        },
      },
      {
        id: "borders",
        type: "line",
        source: "omt",
        "source-layer": "boundary",
        filter: ["all", ["==", ["get", "admin_level"], 2], ["!=", ["get", "maritime"], 1]],
        paint: { "line-color": "#2a3442", "line-width": 0.6 },
      },
      {
        id: "ocean-names",
        type: "symbol",
        source: "omt",
        "source-layer": "water_name",
        layout: {
          "text-field": ["coalesce", ["get", "name:en"], ["get", "name"]],
          "text-font": ["Noto Sans Italic"],
          "text-size": 11,
          "text-letter-spacing": 0.15,
          "symbol-placement": "point",
        },
        paint: { "text-color": "#2c4a69" },
      },
      {
        id: "countries",
        type: "symbol",
        source: "omt",
        "source-layer": "place",
        minzoom: 2,
        filter: ["==", ["get", "class"], "country"],
        layout: {
          "text-field": ["coalesce", ["get", "name:en"], ["get", "name"]],
          "text-font": ["Noto Sans Regular"],
          "text-size": 10,
          "text-transform": "uppercase",
          "text-letter-spacing": 0.1,
        },
        paint: { "text-color": "#4b5868", "text-halo-color": "#141a23", "text-halo-width": 1 },
      },
      {
        id: "cities",
        type: "symbol",
        source: "omt",
        "source-layer": "place",
        minzoom: 4,
        filter: ["==", ["get", "class"], "city"],
        layout: { "text-field": ["coalesce", ["get", "name:en"], ["get", "name"]], "text-font": ["Noto Sans Regular"], "text-size": 11 },
        paint: { "text-color": "#6b7889", "text-halo-color": "#141a23", "text-halo-width": 1 },
      },
    ],
  } as StyleSpecification;
}

function DeckOverlay(props: MapboxOverlayProps) {
  const overlay = useControl<MapboxOverlay>(() => new MapboxOverlay(props));
  overlay.setProps(props);
  return null;
}

const MapView = forwardRef<MapViewHandle, MapViewProps>(function MapView(p, ref) {
  const mapRef = useRef<MapRef>(null);

  useImperativeHandle(ref, () => ({
    bounds() {
      const m = mapRef.current;
      if (!m) return null;
      const b = m.getBounds();
      const clampLon = (x: number) => Math.max(-180, Math.min(180, x));
      let min_lon = b.getWest(), max_lon = b.getEast();
      if (max_lon - min_lon >= 360) { min_lon = -180; max_lon = 180; }
      else { min_lon = ((min_lon + 540) % 360) - 180; max_lon = ((max_lon + 540) % 360) - 180; }
      return {
        min_lon: clampLon(min_lon), max_lon: clampLon(max_lon),
        min_lat: Math.max(-85, b.getSouth()), max_lat: Math.min(85, b.getNorth()),
      };
    },
    flyTo(lon, lat, zoom = 4) {
      mapRef.current?.flyTo({ center: [lon, lat], zoom, duration: 1600, essential: true });
    },
    fitBounds(b) {
      const m = mapRef.current;
      m?.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: { top: 90, bottom: 40, left: 40, right: 420 }, duration: 1400, pitch: m.getPitch(), bearing: m.getBearing() });
    },
  }));

  const showRelief = p.tab === "bathymetry";
  const style = useMemo(() => buildStyle(showRelief), [showRelief]);

  // tilt into 3D when relief is on, flatten otherwise
  const tilted = showRelief && p.relief3d;
  useEffect(() => {
    mapRef.current?.easeTo({ pitch: tilted ? 55 : 0, bearing: tilted ? -12 : 0, duration: 1200 });
  }, [tilted]);

  const layers = useMemo(() => {
    const L: Layer[] = [];
    const densityLayer = (opacity: number) =>
      p.density &&
      new ScatterplotLayer<[number, number, number]>({
        id: "density",
        data: p.density.cells,
        getPosition: (d) => [d[0] + 0.5, d[1] + 0.5],
        getRadius: 52000,
        radiusMinPixels: 1,
        radiusMaxPixels: 7,
        // sequential blue ramp
        getFillColor: (d) => {
          const t = d[2] / 100;
          return [Math.round(36 + 70 * t), Math.round(90 + 110 * t), Math.round(170 + 85 * t), Math.round(255 * opacity * t)];
        },
        stroked: false,
        updateTriggers: { getFillColor: opacity },
      });

    if (p.tab === "routes") {
      const d = densityLayer(0.55);
      if (d) L.push(d);
      if (p.vessels)
        L.push(
          new ScatterplotLayer({
            id: "vessels",
            data: p.vessels.vessels,
            getPosition: (v) => [v.lon, v.lat],
            getRadius: 3,
            radiusUnits: "pixels",
            getFillColor: (v) => VESSEL_COLORS[vesselClass(v.type)].rgb,
            stroked: true,
            getLineColor: [4, 7, 13, 255],
            lineWidthMinPixels: 1,
            pickable: true,
            autoHighlight: true,
            highlightColor: [255, 255, 255, 255],
          }),
        );
      if (p.route) {
        const path = p.route.route.geometry.coordinates;
        L.push(
          new PathLayer({ id: "route-glow", data: [path], getPath: (d) => d, getColor: [34, 211, 238, 60], getWidth: 10, widthUnits: "pixels", capRounded: true, jointRounded: true }),
          new PathLayer({ id: "route", data: [path], getPath: (d) => d, getColor: [34, 211, 238, 255], getWidth: 2.5, widthUnits: "pixels", capRounded: true, jointRounded: true }),
          new ScatterplotLayer({
            id: "endpoints",
            data: [path[0], path[path.length - 1]],
            getPosition: (d) => d,
            getRadius: 6,
            radiusUnits: "pixels",
            getFillColor: [230, 237, 245, 255],
            stroked: true,
            getLineColor: [34, 211, 238, 255],
            lineWidthMinPixels: 2,
          }),
        );
      }
    }

    if (p.tab === "bathymetry") {
      if (p.gaps)
        L.push(
          new GeoJsonLayer({
            id: "gaps",
            data: p.gaps.gaps as never,
            filled: true,
            stroked: true,
            // amber: stronger fill = less mapped
            getFillColor: (f: { properties: { mapped_pct: number } }) => [245, 158, 11, Math.round(25 + 75 * (1 - f.properties.mapped_pct / 100))],
            getLineColor: [245, 158, 11, 150],
            lineWidthMinPixels: 0.75,
            pickable: true,
            autoHighlight: true,
            highlightColor: [255, 214, 140, 200],
          }),
        );
      L.push(
        new PathLayer({
          id: "aoi",
          data: p.aoi,
          getPath: (a) => a.polygon,
          getColor: [244, 114, 182, 230],
          getWidth: 2,
          widthUnits: "pixels",
        }),
        new TextLayer({
          id: "aoi-label",
          data: p.aoi,
          getPosition: (a) => a.polygon[3],
          getText: (a) => a.name,
          getSize: 12,
          getColor: [244, 114, 182, 255],
          getTextAnchor: "start",
          getPixelOffset: [8, 0],
          fontFamily: "system-ui, sans-serif",
          outlineWidth: 3,
          outlineColor: [4, 7, 13, 255],
          fontSettings: { sdf: true },
        }),
      );
    }

    if (p.tab === "chokepoints") {
      const d = densityLayer(0.35);
      if (d) L.push(d);
      if (p.simulation?.baseline)
        L.push(new PathLayer({ id: "sim-base", data: [p.simulation.baseline.route.geometry.coordinates], getPath: (x) => x, getColor: [147, 161, 179, 200], getWidth: 2, widthUnits: "pixels" }));
      if (p.simulation?.detour)
        L.push(
          new PathLayer({ id: "sim-detour-glow", data: [p.simulation.detour.route.geometry.coordinates], getPath: (x) => x, getColor: [231, 102, 36, 60], getWidth: 10, widthUnits: "pixels" }),
          new PathLayer({ id: "sim-detour", data: [p.simulation.detour.route.geometry.coordinates], getPath: (x) => x, getColor: [231, 102, 36, 255], getWidth: 2.5, widthUnits: "pixels" }),
        );
      L.push(
        new ScatterplotLayer({
          id: "corridors",
          data: p.corridors,
          getPosition: (c) => c.center,
          getRadius: (c) => 7 + c.lane_share_pct / 2.2,
          radiusUnits: "pixels",
          getFillColor: (c) => [...TIER_RGB[vulnTier(c.vulnerability)], c.id === p.selectedCorridor ? 255 : 190] as [number, number, number, number],
          stroked: true,
          getLineColor: (c) => (c.id === p.selectedCorridor ? [255, 255, 255, 255] : [4, 7, 13, 255]),
          lineWidthMinPixels: 2,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 80],
          updateTriggers: { getFillColor: p.selectedCorridor, getLineColor: p.selectedCorridor },
        }),
        new TextLayer({
          id: "corridor-labels",
          data: p.corridors,
          getPosition: (c) => c.center,
          getText: (c) => c.name.replace(/ \(.*\)/, ""),
          getSize: 12,
          getColor: [230, 237, 245, 255],
          getTextAnchor: "start",
          getPixelOffset: (c) => [12 + c.lane_share_pct / 2.2, 0],
          fontFamily: "system-ui, sans-serif",
          outlineWidth: 3,
          outlineColor: [4, 7, 13, 255],
          fontSettings: { sdf: true },
        }),
      );
    }
    return L;
  }, [p.tab, p.density, p.vessels, p.route, p.gaps, p.aoi, p.corridors, p.selectedCorridor, p.simulation]);

  const onClick = (info: PickingInfo) => {
    if (!info.object || !info.layer) return;
    const id = info.layer.id;
    if (id === "vessels") p.onPick("vessel", info.object);
    else if (id === "corridors") p.onPick("corridor", info.object);
    else if (id === "gaps") p.onPick("gap", info.object);
  };

  const getTooltip = (info: PickingInfo) => {
    const extra = p.extraTooltip?.(info);
    if (extra) return extra;
    const o = info.object as Record<string, unknown> | undefined;
    if (!o || !info.layer) return null;
    const style = { background: "rgba(10,15,25,.92)", color: "#e6edf5", fontSize: "12px", borderRadius: "8px", padding: "6px 8px", border: "1px solid rgba(255,255,255,.08)" };
    if (info.layer.id === "vessels") return { html: `<b>${o.name || o.id}</b><br/>${o.type} · ${o.sog ?? "–"} kn`, style };
    if (info.layer.id === "corridors") return { html: `<b>${String(o.name).replace(/ \(.*\)/, "")}</b><br/>${TROUBLE[vulnTier(o.vulnerability as number)]}`, style };
    if (info.layer.id === "gaps") {
      const pr = (o as { properties: { mapped_pct: number; mean_depth_m: number } }).properties;
      return { html: `<b>${pr.mapped_pct}% mapped</b><br/>mean depth ${pr.mean_depth_m.toLocaleString()} m`, style };
    }
    return null;
  };

  return (
    <MapGL
      ref={mapRef}
      initialViewState={{ longitude: 62, latitude: 14, zoom: 1.9 }}
      mapStyle={style}
      style={{ position: "absolute", inset: 0, width: "100vw", height: "100vh" }}
      terrain={showRelief && p.relief3d ? { source: "dem", exaggeration: p.exaggeration } : undefined}
      maxPitch={75}
      renderWorldCopies
      attributionControl={{ compact: true }}
    >
      <DeckOverlay interleaved layers={p.extraLayers?.length ? [...layers, ...p.extraLayers] : layers} onClick={onClick} getTooltip={getTooltip} />
    </MapGL>
  );
});

export default MapView;

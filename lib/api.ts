/** Browser-side client for /api/tools/*. Types come from the shared library (type-only import). */
import type {
  analyzeChokePoint,
  getBathymetryCells,
  getBathymetryGaps,
  getSafeRoute,
  getTrafficDensity,
  getVessels,
  listChokePoints,
  searchPorts,
} from "./maritime-tools";

export type RouteResult = ReturnType<typeof getSafeRoute>;
export type RouteOk = Extract<RouteResult, { ok: true }>;
export type GapsResult = ReturnType<typeof getBathymetryGaps>;
export type GapsOk = Extract<GapsResult, { ok: true }>;
export type ChokeAnalysis = ReturnType<typeof analyzeChokePoint>;
export type ChokeList = ReturnType<typeof listChokePoints>;
export type VesselsData = ReturnType<typeof getVessels>;
export type DensityData = ReturnType<typeof getTrafficDensity>;
export type BathyCells = ReturnType<typeof getBathymetryCells>;
export type PortHit = ReturnType<typeof searchPorts>[number];

async function call<T>(tool: string, body?: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api/tools/${tool}`, body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : undefined);
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ?? res.statusText);
  return json as T;
}

export const api = {
  route: (b: { origin: string; destination: string; avoid_choke_points?: boolean; avoid_corridors?: string[]; congestion_weight?: number }) =>
    call<RouteResult>("get_safe_route", b),
  gaps: (b: { min_lon: number; min_lat: number; max_lon: number; max_lat: number }) => call<GapsResult>("get_bathymetry_gaps", b),
  choke: (corridor_id: string) => call<ChokeAnalysis>("analyze_choke_point", { corridor_id }),
  chokeList: () => call<ChokeList>("list_choke_points"),
  ports: (q: string) => call<PortHit[]>(`search_ports?q=${encodeURIComponent(q)}`),
  vessels: () => call<VesselsData>("vessels"),
  density: () => call<DensityData>("traffic_density"),
};

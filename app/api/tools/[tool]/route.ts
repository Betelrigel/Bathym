/**
 * Thin JSON bridge for the browser UI. Calls exactly the same functions as the MCP server.
 *   POST /api/tools/get_safe_route        { origin, destination, avoid_choke_points, ... }
 *   POST /api/tools/get_bathymetry_gaps   { min_lon, min_lat, max_lon, max_lat }
 *   POST /api/tools/analyze_choke_point   { corridor_id }
 *   GET  /api/tools/list_choke_points | search_ports?q= | vessels | traffic_density | bathymetry_cells
 */
import { NextResponse } from "next/server";
import {
  analyzeChokePoint,
  getBathymetryCells,
  getBathymetryGaps,
  getSafeRoute,
  getTrafficDensity,
  getVessels,
  listChokePoints,
  searchPorts,
} from "@/lib/maritime-tools";

export const runtime = "nodejs";

type Handler = (args: Record<string, unknown>) => unknown;

const TOOLS: Record<string, Handler> = {
  get_safe_route: (a) => getSafeRoute(a as unknown as Parameters<typeof getSafeRoute>[0]),
  get_bathymetry_gaps: (a) =>
    getBathymetryGaps(
      { min_lon: +a.min_lon!, min_lat: +a.min_lat!, max_lon: +a.max_lon!, max_lat: +a.max_lat! },
      { gap_threshold: a.gap_threshold != null ? +a.gap_threshold : undefined },
    ),
  analyze_choke_point: (a) => analyzeChokePoint({ corridor_id: String(a.corridor_id ?? "") }),
  list_choke_points: () => listChokePoints(),
  search_ports: (a) => searchPorts(String(a.q ?? ""), Number(a.limit ?? 8)),
  vessels: () => getVessels(),
  traffic_density: () => getTrafficDensity(),
  bathymetry_cells: () => getBathymetryCells(),
};

async function run(tool: string, args: Record<string, unknown>) {
  const fn = TOOLS[tool];
  if (!fn) return NextResponse.json({ error: `Unknown tool "${tool}"` }, { status: 404 });
  try {
    return NextResponse.json(fn(args), {
      headers: ["vessels", "traffic_density", "bathymetry_cells", "list_choke_points"].includes(tool)
        ? { "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400" }
        : {},
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}

export async function GET(req: Request, ctx: { params: Promise<{ tool: string }> }) {
  const { tool } = await ctx.params;
  return run(tool, Object.fromEntries(new URL(req.url).searchParams));
}

export async function POST(req: Request, ctx: { params: Promise<{ tool: string }> }) {
  const { tool } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  return run(tool, body);
}

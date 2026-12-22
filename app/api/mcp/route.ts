/**
 * Bathym MCP server: stateless Streamable HTTP endpoint at /api/mcp.
 * Every tool calls the same function the browser UI uses (lib/maritime-tools.ts).
 *
 * Connect: { "bathym": { "url": "https://<your-app>.vercel.app/api/mcp" } }
 */
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import {
  analyzeChokePoint,
  getBathymetryGaps,
  getSafeRoute,
  listChokePoints,
  searchPorts,
} from "@/lib/maritime-tools";
import { getOceanHazards } from "@/lib/ocean-hazards";

export const runtime = "nodejs";
export const maxDuration = 60;

function result(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data as Record<string, unknown>,
  };
}
function failure(e: unknown) {
  return { content: [{ type: "text" as const, text: (e as Error).message }], isError: true };
}

const place = z
  .string()
  .min(2)
  .describe('Port name ("Rotterdam"), UN/LOCODE ("NLRTM") or "lon,lat" ("103.8,1.25")');

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "get_safe_route",
      {
        title: "Safe maritime route",
        description:
          "Shortest sea route between two places on a global shipping-lane graph, optionally avoiding choke points " +
          "(Malacca, Hormuz, Bab el-Mandeb, Suez, Panama, Turkish Straits, Gibraltar, Dover) or congested water. " +
          "Returns a GeoJSON LineString, distance, transit time and traffic density along the route.",
        inputSchema: z.object({
          origin: place,
          destination: place,
          avoid_choke_points: z.boolean().default(false).describe("Avoid every modelled choke point"),
          avoid_corridors: z
            .array(z.string())
            .optional()
            .describe('Avoid only these corridor ids, e.g. ["suez","bab_el_mandeb"]. Overrides avoid_choke_points.'),
          congestion_weight: z.number().min(0).max(1).optional().describe("0 = shortest, 1 = strongly prefer quieter lanes"),
          speed_knots: z.number().min(4).max(30).optional().describe("Service speed for the time estimate (default 14)"),
          include_geometry: z.boolean().default(true).describe("Include the GeoJSON route geometry"),
        }),
      },
      async ({ include_geometry, ...args }) => {
        try {
          const r = getSafeRoute(args);
          if (r.ok && !include_geometry) {
            const { route, ...rest } = r;
            return result({ ...rest, route: { ...route, geometry: null } });
          }
          return result(r);
        } catch (e) {
          return failure(e);
        }
      },
    );

    server.registerTool(
      "get_bathymetry_gaps",
      {
        title: "Bathymetry survey gaps",
        description:
          "Seafloor mapping coverage inside a bounding box: share unmapped / low-resolution, gap polygons, depth, " +
          "terrain roughness and survey status. Use min_lon > max_lon for boxes crossing the antimeridian.",
        inputSchema: z.object({
          min_lon: z.number().min(-180).max(180),
          min_lat: z.number().min(-90).max(90),
          max_lon: z.number().min(-180).max(180),
          max_lat: z.number().min(-90).max(90),
          gap_threshold: z.number().min(0).max(1).optional().describe("Cells with mapped fraction below this are gaps (default 0.3)"),
          max_polygons: z.number().int().min(0).max(5000).default(300).describe("Cap on returned gap polygons (coarsened above this)"),
        }),
      },
      async ({ min_lon, min_lat, max_lon, max_lat, gap_threshold, max_polygons }) => {
        try {
          const r = getBathymetryGaps({ min_lon, min_lat, max_lon, max_lat }, { gap_threshold, max_polygons: Math.max(1, max_polygons) });
          if (r.ok && max_polygons === 0) return result({ ...r, gaps: { type: "FeatureCollection", features: [] } });
          return result(r);
        } catch (e) {
          return failure(e);
        }
      },
    );

    server.registerTool(
      "analyze_choke_point",
      {
        title: "Choke point analysis",
        description:
          "Vulnerability / centrality score, live transit trend (IMF PortWatch), key commodities, exposed economies, " +
          "detour corridors and a closure simulation for a maritime choke point.",
        inputSchema: z.object({
          corridor_id: z
            .string()
            .describe("malacca, hormuz, bab_el_mandeb, suez, panama, turkish_straits, gibraltar or dover (names also accepted)"),
        }),
      },
      async ({ corridor_id }) => {
        try {
          const r = analyzeChokePoint({ corridor_id });
          // keep the payload compact for LLM context: drop the 90-day series
          const live = r.live_transits ? { ...r.live_transits, series_90d: undefined } : null;
          return result({ ...r, live_transits: live });
        } catch (e) {
          return failure(e);
        }
      },
    );

    server.registerTool(
      "list_choke_points",
      {
        title: "List choke points",
        description: "All modelled choke points with ids, vulnerability scores and current transit trend.",
        inputSchema: z.object({}),
      },
      async () => result(listChokePoints()),
    );

    server.registerTool(
      "search_ports",
      {
        title: "Search ports",
        description: "Find ports by name or UN/LOCODE, to use as route origins or destinations.",
        inputSchema: z.object({ query: z.string().min(2), limit: z.number().int().min(1).max(25).default(8) }),
      },
      async ({ query, limit }) => result({ ports: searchPorts(query, limit) }),
    );

    server.registerTool(
      "get_ocean_hazards",
      {
        title: "Live ocean hazards",
        description:
          "Current hazards to shipping: active tropical cyclones (GDACS) with ports in their forecast wind field, " +
          "and the status of each choke point (calm/watch/rough/severe) from Open-Meteo waves, wind and visibility plus storm proximity. " +
          "Set include_buoys for the latest measured observations from buoys, ships and coastal stations worldwide (NOAA OSMC + NDBC).",
        inputSchema: z.object({ include_buoys: z.boolean().default(false) }),
      },
      async ({ include_buoys }) => {
        try {
          const h = await getOceanHazards();
          const storms = h.storms.map(({ swaths, cone, track, ...s }) => ({
            ...s,
            forecast_track: track.filter((t) => t.forecast).flatMap((t) => t.path),
            has_wind_swaths: swaths.length > 0,
            has_cone: cone != null,
          }));
          return result({ generated: h.generated, storms, chokepoints: h.chokepoints, ...(include_buoys ? { buoys: h.buoys } : { buoy_count: h.buoys.length }), sources: h.sources });
        } catch (e) {
          return failure(e);
        }
      },
    );
  },
  { serverInfo: { name: "bathym", version: "0.1.0" } },
);

export { handler as GET, handler as POST, handler as DELETE };

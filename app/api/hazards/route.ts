/**
 * GET /api/hazards -> active tropical cyclones, sea state and status at each choke point, and latest buoy observations.
 * The feeds update every 15-60 min, so a 5 min CDN cache keeps the 10 min browser polling cheap.
 */
import { NextResponse } from "next/server";
import { getOceanHazards } from "@/lib/ocean-hazards";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET() {
  try {
    const data = await getOceanHazards();
    return NextResponse.json(data, {
      headers: { "Cache-Control": "public, s-maxage=300, stale-while-revalidate=900" },
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "hazard feeds unavailable" }, { status: 502 });
  }
}

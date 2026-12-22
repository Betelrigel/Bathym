/**
 * GET /api/hazards -> active tropical cyclones, sea state and status at each choke point, and latest buoy observations.
 * The feeds update every 15-60 min, so a 5 min CDN cache keeps the 10 min browser polling cheap. While a storm's shape
 * is still downloading (poll_after_s < 600) the answer is incomplete, so it is cached only briefly.
 */
import { NextResponse } from "next/server";
import { getOceanHazards } from "@/lib/ocean-hazards";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// the response itself takes seconds; the rest is headroom for storm downloads that finish after it (40 s timeout)
export const maxDuration = 60;

export async function GET() {
  try {
    const data = await getOceanHazards();
    const complete = data.poll_after_s >= 600;
    return NextResponse.json(data, {
      headers: { "Cache-Control": complete ? "public, s-maxage=300, stale-while-revalidate=900" : "public, s-maxage=15" },
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "hazard feeds unavailable" }, { status: 502 });
  }
}

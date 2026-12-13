/**
 * GET /api/vessels/live -> GeoJSON FeatureCollection of vessels currently under way.
 * CDN-cached briefly so the browser's 25 s polling stays cheap on the Vercel free tier.
 */
import { NextResponse } from "next/server";
import { getLiveVessels } from "@/lib/live-vessels";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 10;

export async function GET() {
  const data = await getLiveVessels();
  return NextResponse.json(data, {
    headers: { "Cache-Control": "public, s-maxage=20, stale-while-revalidate=40" },
  });
}

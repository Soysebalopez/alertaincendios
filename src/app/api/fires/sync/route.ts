import { NextResponse } from "next/server";
import { syncFiresFromFirms } from "@/lib/firms";
import { isCronAuthorized } from "@/lib/cron-auth";

/**
 * GET /api/fires/sync
 *
 * Fetches fire data from NASA FIRMS and caches in Supabase.
 * Must be called from a residential IP (FIRMS blocks datacenters).
 *
 * Call this every 15 min from your local machine or a non-blocked server:
 *   curl -H "Authorization: Bearer $CRON_SECRET" https://yoursite.vercel.app/api/fires/sync
 */
export async function GET(request: Request) {
  if (!isCronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await syncFiresFromFirms();
    return NextResponse.json({
      synced: true,
      ...result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Fire sync error:", error);
    return NextResponse.json(
      { error: "Sync failed" },
      { status: 500 }
    );
  }
}

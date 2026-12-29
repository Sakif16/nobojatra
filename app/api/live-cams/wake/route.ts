import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import { LIVE_CAMS_ORIGIN } from "@/lib/live-cams";
import { wakeService } from "@/lib/wake-service";
import { NextRequest, NextResponse } from "next/server";

// POST /api/live-cams/wake — someone is about to open the live cams page.
// Done from here, so pointing at a link tells the other site nothing about
// who did it.
async function handlePost(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) {
    return NextResponse.json({ success: false, message: "Authentication required." }, { status: 401 });
  }

  wakeService(LIVE_CAMS_ORIGIN);
  return NextResponse.json({ success: true });
}

export const POST = withRequestLogging("live-cams", "traffic_punk", handlePost, { onlySlow: true });

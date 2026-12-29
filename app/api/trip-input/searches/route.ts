import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import { getTripHistoryActivityData } from "@/lib/trip-history";
import { NextRequest, NextResponse } from "next/server";

// GET /api/trip-input/searches — the route searches tab of the history page:
// the last seven days, and each recent month.
async function handleGet(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) {
    return NextResponse.json(
      { success: false, message: "Authentication required." },
      { status: 401 },
    );
  }

  return NextResponse.json({ success: true, ...(await getTripHistoryActivityData(session.user.id)) });
}

export const GET = withRequestLogging("route-searches", "mongodb", handleGet);

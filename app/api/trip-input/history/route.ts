import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import { getHistoryPlans } from "@/lib/history-plans";
import { NextRequest, NextResponse } from "next/server";

// GET /api/trip-input/history?from=&to=&provider=&vehicleType=&vehicles=0
// Reverse-chronological trip history, filterable by date range and/or
// vehicle, plus a summary header (total cost, most-used vehicle, average
// cost) computed over the filtered set, and the vehicle list to populate the
// filter dropdown, unless vehicles=0 says the page already has it.
async function handleGet(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) {
    return NextResponse.json(
      { success: false, message: "Authentication required." },
      { status: 401 }
    );
  }

  const { searchParams } = new URL(req.url);
  const from = searchParams.get("from")?.trim() || undefined;
  const to = searchParams.get("to")?.trim() || undefined;
  const provider = searchParams.get("provider")?.trim() || undefined;
  const vehicleType = searchParams.get("vehicleType")?.trim() || undefined;

  const plans = await getHistoryPlans(session.user.id, { from, to, provider, vehicleType }, {
    withVehicles: searchParams.get("vehicles") !== "0",
  });

  return NextResponse.json({ success: true, ...plans });
}

export const GET = withRequestLogging("trip-history", "mongodb", handleGet);

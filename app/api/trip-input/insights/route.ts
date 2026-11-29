import { auth } from "@/lib/auth";
import { getCountryConfig } from "@/lib/country-config";
import { withRequestLogging } from "@/lib/error-reporting";
import { getSummaryMonths, MAX_SUMMARY_PLANS } from "@/lib/trip-insights";
import { getMonthlySummary } from "@/lib/trip-insights-loader";
import { getUserCountry } from "@/lib/user-country";
import { NextRequest, NextResponse } from "next/server";

// It describes one person's trips, so nothing in between may keep a copy.
const HEADERS = { "Cache-Control": "private, no-store" };

// GET /api/trip-input/insights?month=YYYY-MM
// A summary of the signed-in user's saved plans for one month: this month, if
// none is given, or one of the five before it.
async function handleGet(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) {
    return NextResponse.json(
      { success: false, message: "Authentication required." },
      { status: 401, headers: HEADERS },
    );
  }

  const now = new Date();
  // Which month it is now depends on where the user is.
  const { timeZone } = getCountryConfig(await getUserCountry(session.user.id));
  const months = getSummaryMonths(now, timeZone);
  const month = new URL(req.url).searchParams.get("month") ?? months[0];

  if (!months.includes(month)) {
    return NextResponse.json(
      { success: false, message: `Choose this month or one of the previous ${months.length - 1}.` },
      { status: 400, headers: HEADERS },
    );
  }

  const summary = await getMonthlySummary(session.user.id, month, now, timeZone);

  return NextResponse.json(
    { success: true, months, month, summary, planLimit: MAX_SUMMARY_PLANS },
    { headers: HEADERS },
  );
}

export const GET = withRequestLogging("monthly-summary", "mongodb", handleGet);

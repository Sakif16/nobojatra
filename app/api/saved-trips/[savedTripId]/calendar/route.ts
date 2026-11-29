import { auth } from "@/lib/auth";
import { buildWeeklyTripFile, parseWeeklyTimes } from "@/lib/calendar";
import { calendarError, calendarFile, getAppLink } from "@/lib/calendar-response";
import { withRequestLogging } from "@/lib/error-reporting";
import { getSavedTrip } from "@/lib/saved-trips";
import type { NextRequest } from "next/server";

// GET /api/saved-trips/:savedTripId/calendar?days=MO,WE&time=08:30
// A weekly calendar file for one of the signed-in user's saved trips. The time
// is on a clock where the trip starts; its zone comes from the saved trip,
// never from the browser.
async function handleGet(
  req: NextRequest,
  { params }: { params: Promise<{ savedTripId: string }> },
) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) return calendarError("Authentication required.", 401);

  const { searchParams } = new URL(req.url);
  const times = parseWeeklyTimes(searchParams.get("days"), searchParams.get("time"));

  if (!times.ok) return calendarError(times.message, 400);

  const { savedTripId } = await params;
  const trip = await getSavedTrip(session.user.id, savedTripId);

  if (!trip) return calendarError("Saved trip not found.", 404);

  const file = buildWeeklyTripFile(
    {
      id: trip.id,
      name: trip.name,
      originLabel: trip.origin.label,
      destinationLabel: trip.destination.label,
      timeZone: trip.timeZone,
    },
    times.value,
    getAppLink(`/?savedTrip=${trip.id}`),
    new Date(),
  );

  return file
    ? calendarFile(file)
    : calendarError("Weekly events aren't available for this trip's time zone.", 422);
}

export const GET = withRequestLogging("saved-trip-calendar", "mongodb", handleGet);

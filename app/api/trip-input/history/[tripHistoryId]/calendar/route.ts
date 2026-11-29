import { auth } from "@/lib/auth";
import { buildScheduledTripFile } from "@/lib/calendar";
import { calendarError, calendarFile, getAppLink } from "@/lib/calendar-response";
import { withRequestLogging } from "@/lib/error-reporting";
import { getTripSummary } from "@/lib/trip-history";
import type { NextRequest } from "next/server";

// GET /api/trip-input/history/:tripHistoryId/calendar
// A calendar file for one of the signed-in user's upcoming scheduled trips.
async function handleGet(
  req: NextRequest,
  { params }: { params: Promise<{ tripHistoryId: string }> },
) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) return calendarError("Authentication required.", 401);

  const { tripHistoryId } = await params;
  const trip = await getTripSummary(session.user.id, tripHistoryId);

  if (!trip) return calendarError("Trip was not found.", 404);

  if (trip.departureMode !== "scheduled" || !trip.estimatedDepartureAt) {
    return calendarError("Only scheduled trips can be added to a calendar.", 400);
  }

  const now = new Date();
  const departureAt = new Date(trip.estimatedDepartureAt);

  if (departureAt <= now) {
    return calendarError("This trip's departure time has passed, so there is nothing to add.", 400);
  }

  return calendarFile(
    buildScheduledTripFile(
      {
        id: trip.id,
        originLabel: trip.originLabel,
        destinationLabel: trip.destinationLabel,
        vehicleName: trip.vehicle?.displayName ?? null,
        departureAt,
        arrivalAt: trip.estimatedArrivalAt ? new Date(trip.estimatedArrivalAt) : null,
      },
      getAppLink(`/trip-summary?tripHistoryId=${trip.id}&source=history`),
      now,
    ),
  );
}

export const GET = withRequestLogging("trip-calendar", "mongodb", handleGet);

import "server-only";

import { claimWeatherCheck, getAlert, setWeatherNote, type AlertView, type WeatherCheck } from "@/lib/alerts";
import { getTripTimeZone } from "@/lib/country-config";
import { reportFailure } from "@/lib/error-reporting";
import dbConnect from "@/lib/mongodb";
import { spendProviderBudget } from "@/lib/provider-budget";
import { buildWeatherNote } from "@/lib/weather-note";
import { fetchWeatherForDeparture } from "@/lib/weather";
import SavedTrip from "@/models/SavedTrip";
import TripHistory from "@/models/TripHistory";

/**
 * Adds the weather to a reminder that has already been sent.
 *
 * The open page asks for this separately, after it has the reminder. It is
 * kept apart from lib/reminders.ts on purpose: the notification check, which
 * runs every minute for everyone, must never call a provider.
 */

/** Where the trip starts now. Null if it has gone, or isn't this user's. */
async function findStart(userId: string, { kind, targetId }: WeatherCheck) {
  const query =
    kind === "saved"
      ? SavedTrip.findOne({ _id: targetId, userId })
      : TripHistory.findOne({ _id: targetId, userId });
  const trip = (await query.select("origin country timeZone").lean()) as {
    origin?: { lat?: unknown; lng?: unknown };
    country?: unknown;
    timeZone?: unknown;
  } | null;
  const { lat, lng } = trip?.origin ?? {};

  return trip && typeof lat === "number" && typeof lng === "number"
    ? { point: { lat, lng }, timeZone: getTripTimeZone(trip.timeZone, trip.country) }
    : null;
}

/**
 * Makes a reminder's one weather check, if it still needs it, and returns the
 * notification. Null only if it isn't this user's.
 *
 * The check is marked as done before it starts. If it fails there is no note
 * and no second try, so one reminder can never use more than one call.
 */
export async function addReminderWeather(
  userId: string,
  alertId: string,
  clock: () => Date = () => new Date(),
): Promise<AlertView | null> {
  await dbConnect();

  const check = await claimWeatherCheck(userId, alertId, clock());

  if (check) {
    try {
      const start = await findStart(userId, check);

      if (start) {
        // Its own limit first. The call itself also counts towards
        // OpenWeather's. If this can't be counted, it isn't made.
        await spendProviderBudget("weather_notes", 1, { required: true });

        const reading = await fetchWeatherForDeparture(
          start.point,
          { mode: "scheduled", scheduledAt: check.departureAt.toISOString() },
          clock().getTime(),
        );
        const note = buildWeatherNote(reading, start.timeZone);

        if (note) await setWeatherNote(userId, alertId, note);
      }
    } catch (error) {
      reportFailure("reminder-weather", "openweather", error);
    }
  }

  return getAlert(userId, alertId);
}

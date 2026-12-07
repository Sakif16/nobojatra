import "server-only";

import { listAlerts } from "@/lib/alerts";
import type { CountryCode } from "@/lib/country-config";
import { getFareTripTraffic, getFareTripWeather, loadFareTripContext } from "@/lib/fare-trip-context";
import { listReminders } from "@/lib/reminders";
import { listSavedTrips } from "@/lib/saved-trips";
import { getRoadTraffic, getTrafficForTrip, type DepartureOptions } from "@/lib/traffic-service";
import { getScheduledTrips, getTripHistoryActivityData, getTripHistoryPage } from "@/lib/trip-history";
import { fetchForecastForPeriod, fetchForecastForPoint, fetchWeatherForPoint } from "@/lib/weather";

type Account = { id: string; name: string; email: string; emailVerified?: boolean; createdAt?: Date };
export type Conditions = "weather" | "traffic" | "both";

/** Account reads are bound to the signed-in user before the model is called. */
export function createInformationSources(account: Account, signal: AbortSignal) {
  return {
    account: { name: account.name, email: account.email, emailVerified: account.emailVerified, createdAt: account.createdAt },
    scheduledTrips: () => getScheduledTrips(account.id),
    savedTrips: (country: CountryCode) => listSavedTrips(account.id, country),
    history: (filters: { from?: string; to?: string }) => getTripHistoryPage(account.id, filters),
    recentSearches: (now: Date) => getTripHistoryActivityData(account.id, now),
    notifications: () => listAlerts(account.id, { limit: 6 }),
    reminders: (now: Date) => listReminders(account.id, now, { cleanup: false }),
    currentWeather: fetchWeatherForPoint,
    timedForecast: fetchForecastForPoint,
    periodForecast: fetchForecastForPeriod,
    roadTraffic: (point: { lat: number; lng: number }, country: CountryCode) => getRoadTraffic(point, country, signal),
    routeTraffic: (points: Parameters<typeof getTrafficForTrip>[0], departure: DepartureOptions, country: CountryCode) =>
      getTrafficForTrip(points, departure, country, true),
    async tripConditions(tripId: string, routeId: string, conditions: Conditions, departure?: DepartureOptions) {
      const loaded = await loadFareTripContext(account.id, tripId, routeId);
      if (!loaded.ok) return null;
      const context = departure ? { ...loaded.context, departure } : loaded.context;
      const [weather, traffic] = await Promise.all([
        conditions === "traffic" || !context.routeMidpoint ? null : getFareTripWeather(context),
        conditions === "weather" ? null : getFareTripTraffic(context),
      ]);
      return { weather: weather?.weather ?? null, traffic: traffic?.traffic ?? null, routeCoords: context.routeCoords };
    },
  };
}

export type InformationSources = ReturnType<typeof createInformationSources>;

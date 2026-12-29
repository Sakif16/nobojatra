import "server-only";

import { getTripHistoryPage, type TripHistoryFilters } from "@/lib/trip-history";
import { getUserCountry } from "@/lib/user-country";
import { getActiveVehicleRates } from "@/lib/vehicle-rates";

/**
 * The saved plans tab of the history page: the plans that match, their totals,
 * and the vehicles the filter offers. Those are the same whatever is filtered,
 * so they can be left out. The page and its API route both use it.
 */
export async function getHistoryPlans(userId: string, filters: TripHistoryFilters = {}, { withVehicles = true } = {}) {
  if (!withVehicles) return getTripHistoryPage(userId, filters);

  const [page, vehicles, country] = await Promise.all([
    getTripHistoryPage(userId, filters),
    // Deliberately NOT scoped to the user's current country. History is
    // append-only and can span countries — someone who planned trips in Dhaka and
    // then switched to the US still needs the Pathao and CNG options here to
    // filter their older trips. Since the same provider/vehicleType can exist in
    // several markets (UberX is seeded for both US and UK), the list is deduped
    // on the fields the filter actually queries by.
    getActiveVehicleRates(),
    // When the same provider/vehicleType exists in several markets, prefer the
    // user's own country's name for it. The filter queries on provider and
    // vehicleType alone, so any label would return the right trips — but showing
    // a BD user "Uber Black" for the rides their history calls "Uber Premier"
    // makes the dropdown look like it belongs to someone else's account.
    getUserCountry(userId),
  ]);

  const byKey = new Map<string, (typeof vehicles)[number]>();
  for (const v of vehicles.toSorted((a, b) => (a.displayName < b.displayName ? -1 : 1))) {
    const key = `${v.provider}:${v.vehicleType}`;
    const existing = byKey.get(key);

    if (!existing || (v.country === country && existing.country !== country)) {
      byKey.set(key, v);
    }
  }

  const uniqueVehicles = [...byKey.values()]
    .map((v) => ({
      provider: v.provider,
      vehicleType: v.vehicleType,
      displayName: v.displayName,
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  return {
    trips: page.trips,
    truncated: page.truncated,
    limit: page.limit,
    summary: page.summary,
    vehicles: uniqueVehicles,
  };
}

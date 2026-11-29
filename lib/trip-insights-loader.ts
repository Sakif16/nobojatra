import "server-only";

import { getTripTimeZone, resolveCountry } from "@/lib/country-config";
import { findSavedPlans, type StoredPlan } from "@/lib/saved-plans";
import { getTripDate } from "@/lib/trip-date";
import {
  buildMonthlySummary,
  getSummaryPeriod,
  MAX_SUMMARY_PLANS,
  type MonthlySummary,
  type PlanPlace,
  type PlanRow,
} from "@/lib/trip-insights";
import { normalizeTripLocation } from "@/lib/trip-input";

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const positive = (value: unknown) => (isNumber(value) && value > 0 ? value : null);

function toPlace(value: unknown): PlanPlace | null {
  const place = normalizeTripLocation(value);
  return place ? { label: place.label, lat: place.lat, lng: place.lng } : null;
}

/** A stored plan with every unusable value as null. Null if it has no date. */
export function toPlanRow(record: StoredPlan): PlanRow | null {
  const date = getTripDate(record);
  if (!date) return null;

  const country = resolveCountry(record.country);
  const vehicle = record.selectedVehicle;
  const low = vehicle?.estimatedFareLow;
  const high = vehicle?.estimatedFareHigh;

  return {
    date: date.toISOString(),
    timeZone: getTripTimeZone(record.timeZone, country),
    country,
    distanceKm: positive(record.distanceKm),
    durationMin: positive(record.durationMin),
    fare: isNumber(low) && isNumber(high) && low >= 0 && high >= low && high > 0 ? { low, high } : null,
    vehicle:
      vehicle?.provider && vehicle.vehicleType && vehicle.displayName
        ? { provider: vehicle.provider, vehicleType: vehicle.vehicleType, label: vehicle.displayName }
        : null,
    origin: toPlace(record.origin),
    destination: toPlace(record.destination),
  };
}

/** One month's summary, or null when there are too many plans to add up. */
export async function getMonthlySummary(
  userId: string,
  month: string,
  now: Date,
  timeZone: string,
): Promise<MonthlySummary | null> {
  const { plans, limitReached } = await findSavedPlans(userId, {
    ...getSummaryPeriod(now, timeZone),
    limit: MAX_SUMMARY_PLANS,
  });

  // Totals from some of the plans would look like totals from all of them.
  if (limitReached) return null;

  return buildMonthlySummary(plans.flatMap((plan) => toPlanRow(plan) ?? []), month, now, timeZone);
}

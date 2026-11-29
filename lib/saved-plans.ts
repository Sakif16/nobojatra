import "server-only";

import dbConnect from "@/lib/mongodb";
import { getTripDate, getTripDay } from "@/lib/trip-date";
import TripHistory from "@/models/TripHistory";

/**
 * The one way saved plans are read for a period, so the list and the monthly
 * summary can't disagree about which plans are in it. A saved plan is a search
 * that a vehicle was chosen for.
 */

/** Everything the list and summary use. Never the route lines. */
const SAVED_PLAN_FIELDS =
  "origin destination selectedVehicle distanceKm durationMin country timeZone departureMode scheduledAt selectedAt createdAt";

const DAY_MS = 24 * 60 * 60 * 1000;

export type StoredPlan = {
  _id: unknown;
  origin?: unknown;
  destination?: unknown;
  selectedVehicle?: {
    provider?: string | null;
    vehicleType?: string | null;
    displayName?: string | null;
    estimatedFareLow?: number | null;
    estimatedFareHigh?: number | null;
  } | null;
  distanceKm?: number | null;
  durationMin?: number | null;
  country?: unknown;
  timeZone?: unknown;
  departureMode?: unknown;
  scheduledAt?: Date | string | null;
  selectedAt?: Date | string | null;
  createdAt?: Date | string | null;
};

export type PlanPeriod = {
  /** First and last calendar days ("2026-11-30"), each read where a trip starts. */
  from?: string | null;
  to?: string | null;
};

/**
 * Narrows the query to a period. It only has to include every plan that could
 * be in it; each plan's exact day is checked afterwards.
 *
 * A day either side covers every time zone. A plan is included if either its
 * search or its scheduled departure is in range, so it doesn't matter how far
 * ahead trips can be scheduled. That limit has changed before, from 7 days
 * to 5, and older records keep the longer one.
 */
function getPeriodFilter({ from, to }: PlanPeriod): Record<string, unknown> {
  const range: Record<string, Date> = {};
  if (from) range.$gte = new Date(Date.parse(`${from}T00:00:00.000Z`) - DAY_MS);
  if (to) range.$lt = new Date(Date.parse(`${to}T00:00:00.000Z`) + 2 * DAY_MS);

  return Object.keys(range).length === 0
    ? {}
    : { $or: [{ createdAt: range }, { departureMode: "scheduled", scheduledAt: range }] };
}

/**
 * Saved plans in a period, latest trip date first.
 *
 * `limit` is the most records to read, before their exact days are checked.
 * `limitReached` means there were more, so the result may be missing plans.
 */
export async function findSavedPlans(
  userId: string,
  {
    limit,
    provider,
    vehicleType,
    ...period
  }: PlanPeriod & { limit: number; provider?: string; vehicleType?: string },
): Promise<{ plans: StoredPlan[]; limitReached: boolean }> {
  await dbConnect();

  // One past the limit says whether there were more.
  const records = (await TripHistory.find({
    userId,
    selectedVehicle: { $ne: null },
    ...(provider ? { "selectedVehicle.provider": provider } : {}),
    ...(vehicleType ? { "selectedVehicle.vehicleType": vehicleType } : {}),
    ...getPeriodFilter(period),
  })
    .select(SAVED_PLAN_FIELDS)
    .sort({ createdAt: -1 })
    .limit(limit + 1)
    .lean()) as StoredPlan[];

  const { from, to } = period;
  const time = (plan: StoredPlan) => getTripDate(plan)?.getTime() ?? Number.NEGATIVE_INFINITY;
  const plans = records
    .slice(0, limit)
    .filter((plan) => {
      if (!from && !to) return true;

      const day = getTripDay(plan);
      return day !== null && (!from || day >= from) && (!to || day <= to);
    })
    // Comparing, not subtracting: two undated plans would give NaN.
    .sort((a, b) => (time(a) === time(b) ? 0 : time(a) < time(b) ? 1 : -1));

  return { plans, limitReached: records.length > limit };
}

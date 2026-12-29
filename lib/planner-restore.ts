import "server-only";

import { Types } from "mongoose";
import connectMongoDB from "@/lib/mongodb";
import TripHistory from "@/models/TripHistory";
import { getTripTimeZone, resolveCountry, type CountryCode } from "@/lib/country-config";
import { formatLocalDateTime } from "@/lib/trip-time";
import { normalizeRouteLegs } from "@/lib/fare-trip-context";
import { readRouteCoords } from "@/lib/route-line";
import { normalizeTripLocation, normalizeTripStop } from "@/lib/trip-input";
import type { RouteResult } from "@/lib/routing";
import type { RouteFormValues } from "@/components/map/RouteFinderForm";

export type RestoredPlannerTrip = {
  country: CountryCode;
  tripHistoryId: string;
  selectedRouteId: string;
  values: RouteFormValues;
  routes: RouteResult[];
  scheduledAt: string | null;
  timeZone: string;
};

type StoredPlace = { label: string; lat: number; lng: number; dwellMinutes?: number | null };
type StoredPlannerTrip = {
  country?: unknown; timeZone?: unknown; origin?: StoredPlace; destination?: StoredPlace;
  stops?: StoredPlace[]; passengerCount?: number; avoidTolls?: unknown; departureMode?: string; scheduledAt?: Date | null;
  routeOptions?: Array<{ routeId: string; rank: number; distanceKm: number; durationMin: number;
    travelDurationMin?: number | null; dwellDurationMin?: number | null; line?: unknown; coords?: unknown; legs?: unknown; tollShare?: unknown }>;
};

function getDeparture(record: StoredPlannerTrip, timeZone: string) {
  const scheduledAt = record.departureMode === "scheduled" && record.scheduledAt ? new Date(record.scheduledAt).toISOString() : null;
  return {
    scheduledAt,
    departureMode: scheduledAt ? "scheduled" as const : "now" as const,
    scheduledLocal: scheduledAt ? formatLocalDateTime(scheduledAt, timeZone) : null,
  };
}

/**
 * A stored trip's details for the planner form, without its routes: "Plan
 * again" on a trip that has none to restore. Null if any of its places can't
 * be used, rather than filling the form with a different trip.
 */
export async function getPlannerTripValues(userId: string, tripHistoryId: string): Promise<{ country: CountryCode; values: RouteFormValues } | null> {
  if (!Types.ObjectId.isValid(tripHistoryId)) return null;
  await connectMongoDB();
  const record = await TripHistory.findOne({ _id: tripHistoryId, userId })
    .select("country timeZone origin destination stops passengerCount avoidTolls departureMode scheduledAt")
    .lean() as StoredPlannerTrip | null;
  if (!record) return null;

  const origin = normalizeTripLocation(record.origin);
  const destination = normalizeTripLocation(record.destination);
  const stops = (record.stops ?? []).flatMap((stop) => normalizeTripStop(stop) ?? []);
  if (!origin || !destination || stops.length !== (record.stops ?? []).length) return null;

  const country = resolveCountry(record.country);
  const { departureMode, scheduledLocal } = getDeparture(record, getTripTimeZone(record.timeZone, country));
  return {
    country,
    values: { origin, destination, stops, passengerCount: record.passengerCount ?? 1, avoidTolls: record.avoidTolls === true, departureMode, scheduledLocal },
  };
}

export async function getPlannerTrip(userId: string, tripHistoryId: string, routeId: string): Promise<RestoredPlannerTrip | null> {
  if (!Types.ObjectId.isValid(tripHistoryId) || !routeId) return null;
  await connectMongoDB();
  const record = await TripHistory.findOne({ _id: tripHistoryId, userId })
    .select("country timeZone origin destination stops passengerCount avoidTolls departureMode scheduledAt routeOptions")
    .lean() as StoredPlannerTrip | null;
  if (!record) return null;

  const routes: RouteResult[] = (record.routeOptions ?? []).flatMap((route) => {
    const coords = readRouteCoords(route);
    if (!route.routeId || coords.length < 2 || !Number.isFinite(route.rank) || !Number.isFinite(route.distanceKm) || !Number.isFinite(route.durationMin)) return [];
    return [{ id: route.routeId, rank: route.rank, coords, distanceKm: route.distanceKm, durationMin: route.durationMin,
      travelDurationMin: route.travelDurationMin ?? route.durationMin, dwellDurationMin: route.dwellDurationMin ?? 0,
      legs: normalizeRouteLegs(route.legs),
      // Left out when it isn't known, so nothing is said about tolls.
      ...(typeof route.tollShare === "number" && Number.isFinite(route.tollShare) ? { tollShare: route.tollShare } : {}) }];
  });
  if (!routes.some((route) => route.id === routeId) || !record.origin || !record.destination) return null;
  const country = resolveCountry(record.country);
  const timeZone = getTripTimeZone(record.timeZone, country);
  const { scheduledAt, departureMode, scheduledLocal } = getDeparture(record, timeZone);
  const place = (value: StoredPlace) => ({
    label: value.label, lat: value.lat, lng: value.lng,
    ...(typeof value.dwellMinutes === "number" ? { dwellMinutes: value.dwellMinutes } : {}),
  });
  return {
    country, tripHistoryId, selectedRouteId: routeId, routes, scheduledAt, timeZone,
    values: { origin: place(record.origin), destination: place(record.destination), stops: (record.stops ?? []).map(place),
      passengerCount: record.passengerCount ?? 1, avoidTolls: record.avoidTolls === true, departureMode, scheduledLocal },
  };
}

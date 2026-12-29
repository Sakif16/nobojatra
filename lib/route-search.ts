import "server-only";

import { reportFailure } from "@/lib/error-reporting";
import {
  fetchRouteSuggestions,
  RouteServiceError,
} from "@/lib/route-service";
import { hasTollInfo } from "@/lib/country-config";
import { getUserCountry } from "@/lib/user-country";
import { createTripHistoryRecord } from "@/lib/trip-history";
import {
  validateTripInput,
  type TripValidationPayload,
  type ValidatedTripInput,
} from "@/lib/trip-input";
import { resolveTripTimeZone } from "@/lib/trip-time-zone";
import { createRateLimiter, getRateLimitHeaders } from "@/lib/rate-limit";
import { createLoadingCache } from "@/lib/ttl-cache";
import type { RouteLeg, RouteResult } from "@/lib/routing";
import { refuse, type ServiceResult } from "@/lib/service-result";

const checkRateLimit = createRateLimiter({ windowMs: 60_000, max: 20 });
// Roads rarely change in this time, and traffic is asked for separately.
const ROUTE_CACHE_TTL_MS = 15 * 60 * 1000;
// One route may only mean that the alternatives took too long this time
// (lib/route-service), so the next try for them comes sooner.
const SINGLE_ROUTE_CACHE_TTL_MS = 2 * 60 * 1000;
const ROUTE_CACHE_MAX_ENTRIES = 200;

type CachedRoute = Omit<RouteResult, "legs"> & {
  legs: Omit<RouteLeg, "fromLabel" | "toLabel">[];
};

// Two people searching the same trip at once share one request.
const routeCache = createLoadingCache<CachedRoute[]>({
  ttlMs: ROUTE_CACHE_TTL_MS,
  maxEntries: ROUTE_CACHE_MAX_ENTRIES,
  keepFor: (routes) => (routes.length > 1 ? ROUTE_CACHE_TTL_MS : SINGLE_ROUTE_CACHE_TTL_MS),
});

function getRoundedCoordinate(value: number) {
  return Number(value.toFixed(5));
}

function getRouteCacheKey(data: ValidatedTripInput, includeTolls: boolean) {
  return JSON.stringify({
    // Without these, someone avoiding tolls could be given a cached route
    // with them, or one that doesn't say whether it has any.
    avoidTolls: data.avoidTolls,
    includeTolls,
    origin: [
      getRoundedCoordinate(data.origin.lat),
      getRoundedCoordinate(data.origin.lng),
    ],
    destination: [
      getRoundedCoordinate(data.destination.lat),
      getRoundedCoordinate(data.destination.lng),
    ],
    stops: data.stops.map((stop) => [
      getRoundedCoordinate(stop.lat),
      getRoundedCoordinate(stop.lng),
      stop.dwellMinutes,
    ]),
  });
}

function stripRouteLabels(routes: RouteResult[]): CachedRoute[] {
  return routes.map((route) => ({
    ...route,
    legs: route.legs.map((leg) => {
      const cachedLeg = { ...leg };
      delete cachedLeg.fromLabel;
      delete cachedLeg.toLabel;
      return cachedLeg;
    }),
  }));
}

function labelRoutes(routes: CachedRoute[], trip: ValidatedTripInput): RouteResult[] {
  const waypoints = [trip.origin, ...trip.stops, trip.destination];

  return routes.map((route) => ({
    ...route,
    legs: route.legs.map((leg, index) => ({
      ...leg,
      fromLabel: waypoints[index]?.label ?? `Point ${index + 1}`,
      toLabel: waypoints[index + 1]?.label ?? `Point ${index + 2}`,
    })),
  }));
}

/** Finds a trip's routes and records the search in this user's history. */
export async function searchRoutes(userId: string, payload: TripValidationPayload): Promise<ServiceResult> {
  // The user's chosen country decides which service area their origin,
  // destination and stops are validated against, and is snapshotted onto the
  // trip record so the fare and weather stages downstream agree with it.
  const country = await getUserCountry(userId);

  const validation = validateTripInput(payload, new Date(), country, resolveTripTimeZone);

  if (!validation.success) {
    return { status: 400, body: { success: false, errors: validation.errors } };
  }

  const now = Date.now();
  // Counted per account, not per IP address: the address comes from a header
  // the caller can set, and this route already knows who is signed in.
  const rateLimit = checkRateLimit(userId, now);

  if (!rateLimit.allowed) {
    return refuse(429, "Too many route requests. Please wait a moment and try again.", {
      ...getRateLimitHeaders(rateLimit),
      "Retry-After": String(rateLimit.retryAfter),
    });
  }

  const includeTolls = hasTollInfo(country);
  const cacheKey = getRouteCacheKey(validation.data, includeTolls);
  let fetched = false;

  try {
    const cachedRoutes = await routeCache.load(cacheKey, async () => {
      fetched = true;
      return stripRouteLabels(await fetchRouteSuggestions(
        validation.data.origin,
        validation.data.destination,
        validation.data.stops,
        { avoidTolls: validation.data.avoidTolls, includeTolls }
      ));
    }, now);
    const routes = labelRoutes(cachedRoutes, validation.data);

    const tripHistoryId = await createTripHistoryRecord({
      userId: userId,
      trip: validation.data,
      routes,
      country,
    });

    return {
      status: 200,
      body: { success: true, data: { routes, tripHistoryId, trip: validation.data } },
      headers: {
        ...getRateLimitHeaders(rateLimit),
        "Cache-Control": "no-store",
        "X-Route-Cache": fetched ? "MISS" : "HIT",
      },
    };
  } catch (error) {
    reportFailure("route", "openrouteservice", error);

    const message =
      error instanceof RouteServiceError
        ? error.userMessage
        : "Unable to find routes right now.";
    const status = error instanceof RouteServiceError ? error.statusCode : 502;

    return refuse(status, message, getRateLimitHeaders(rateLimit));
  }
}

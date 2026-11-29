import "server-only";

import {
  ACCESS_GAP_THRESHOLD_METERS,
  describeWaypointRole,
} from "@/lib/route-access";
import { ROUTE_COLORS, type LatLng, type RouteLeg, type RouteResult } from "@/lib/routing";
import {
  budgetReachedMessage,
  ProviderBudgetError,
  spendProviderBudget,
} from "@/lib/provider-budget";
import { calculateDistanceMeters } from "@/lib/trip-input";

// HeiGIT, which runs OpenRouteService, shut down api.openrouteservice.org on
// 2026-11-24. This is its replacement.
const ORS_BASE = "https://api.heigit.org/openrouteservice/v2/directions/driving-car/geojson";
const ORS_TIMEOUT_MS = 12_000;

/**
 * How long to wait for alternatives before asking for one route instead.
 *
 * Alternatives can take far longer to find than one route. A 76 km trip in
 * New Jersey took 14 to 17 s with them and 0.9 s without. Avoiding tolls can
 * make it worse, by turning a short trip into a very long one: Staten Island
 * to Brooklyn (5 km apart) is 527 km without tolls, which took 2.8 s for one
 * route, and alternatives hadn't arrived after 60 s. Without the retry, both
 * looked like an outage.
 *
 * Searches of up to about 64 km that don't avoid tolls took up to 8.8 s, so
 * this leaves them room to finish.
 */
const ALTERNATIVES_TIMEOUT_MS = 10_000;

/**
 * ORS caps its alternative-routes algorithm at a 100 km routed distance. Roads
 * wander, so a straight line always understates the routed distance — 70 km of
 * straight line can easily route to over 100. The margin keeps us clear of the
 * limit rather than discovering it as a 400.
 */
const ALTERNATIVE_ROUTES_MAX_STRAIGHT_LINE_METERS = 70_000;
const MAX_ROUTE_SUGGESTIONS = 3;
const DUPLICATE_DISTANCE_TOLERANCE_KM = 0.25;
const DUPLICATE_DURATION_TOLERANCE_MIN = 3;
const DUPLICATE_AVERAGE_POINT_TOLERANCE_METERS = 220;
const DUPLICATE_MAX_POINT_TOLERANCE_METERS = 650;
const ROUTE_SAMPLE_COUNT = 12;

type OrsFeature = {
  geometry: { coordinates: [number, number][] };
  properties: {
    summary: { distance: number; duration: number };
    segments: Array<{ distance: number; duration: number; steps: unknown[] }>;
    way_points: number[];
    /** Present only when asked for with `extra_info`. */
    extras?: { tollways?: { summary?: unknown } };
  };
};

export type RouteOptions = {
  /** Ask for routes without toll roads. They may still have some. */
  avoidTolls?: boolean;
  /** Ask how much of each route is on toll roads. */
  includeTolls?: boolean;
};

type RouteWaypoint = LatLng & {
  label?: string;
  dwellMinutes?: number;
};

type OrsErrorPayload = {
  error?: string | { code?: number; message?: string };
  message?: string;
};

export class RouteServiceError extends Error {
  statusCode: number;
  userMessage: string;
  /** The service took too long, rather than failing. */
  timedOut: boolean;

  constructor(message: string, statusCode: number, userMessage: string, timedOut = false) {
    super(message);
    this.name = "RouteServiceError";
    this.statusCode = statusCode;
    this.userMessage = userMessage;
    this.timedOut = timedOut;
  }
}

function getOrsApiKey() {
  return process.env.ORS_API_KEY;
}

function getOrsErrorDetail(details: string) {
  try {
    const payload = JSON.parse(details) as OrsErrorPayload;

    if (typeof payload.error === "string") {
      return payload.error;
    }

    if (
      typeof payload.error === "object" &&
      typeof payload.error.message === "string"
    ) {
      return payload.error.message;
    }

    if (typeof payload.message === "string") {
      return payload.message;
    }
  } catch {
    return details;
  }

  return details;
}

/** ORS's own error number, when the body carries one. */
function getOrsErrorCode(details: string) {
  try {
    const payload = JSON.parse(details) as OrsErrorPayload;

    return typeof payload.error === "object" && typeof payload.error.code === "number"
      ? payload.error.code
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether a refusal is ORS's answer about the trip. Its errors are JSON with
 * an `error`; a web page, or a 410 for an address that has been retired, comes
 * from in front of it, and never looked at the trip.
 */
function isOrsAnswer(status: number, details: string) {
  if (status === 410) return false;

  try {
    return Boolean((JSON.parse(details) as OrsErrorPayload | null)?.error);
  } catch {
    return false;
  }
}

/**
 * ORS refuses a point with no drivable road within its search radius, and its
 * message says which one by position ("…of specified coordinate 2: …"). Naming
 * the place lets the user move that pin instead of guessing among several.
 */
function getUnroutablePointMessage(detail: string, waypointCount: number) {
  const match = /routable point[\s\S]*?specified coordinate (\d+)/i.exec(detail);

  if (!match) return null;

  const waypointIndex = Number(match[1]);

  if (!Number.isInteger(waypointIndex) || waypointIndex >= waypointCount) return null;

  return `${describeWaypointRole(waypointIndex, waypointCount)} is not near a road a car can use. Pick a nearby point on a road.`;
}

const NO_ROUTE_MESSAGE = "No drivable route was found between these places.";

function getFriendlyOrsMessage(status: number, detail: string, answered: boolean) {
  if (status === 401 || status === 403) {
    return "Routing service credentials need attention.";
  }

  if (status === 429) {
    return "Routing is busy right now. Please wait a moment and try again.";
  }

  // Not a problem with the user's places, so they must not be blamed.
  if (status >= 500 || !answered) {
    return "Routing service is temporarily unavailable.";
  }

  if (status === 404) {
    return NO_ROUTE_MESSAGE;
  }

  if (detail.toLowerCase().includes("point")) {
    return "One of the selected places cannot be routed by car.";
  }

  return "Unable to find routes for these places.";
}

function distanceMeters(first: [number, number], second: [number, number]) {
  const earthRadiusMeters = 6_371_000;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRadians(second[0] - first[0]);
  const dLng = toRadians(second[1] - first[1]);
  const lat1 = toRadians(first[0]);
  const lat2 = toRadians(second[0]);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return earthRadiusMeters * c;
}

function getCumulativeRouteDistances(coords: [number, number][]) {
  const distances = [0];

  for (let index = 1; index < coords.length; index += 1) {
    const previous = coords[index - 1];
    const current = coords[index];

    if (!previous || !current) continue;

    distances[index] = distances[index - 1] + distanceMeters(previous, current);
  }

  return distances;
}

function interpolatePoint(
  first: [number, number],
  second: [number, number],
  ratio: number
): [number, number] {
  return [
    first[0] + (second[0] - first[0]) * ratio,
    first[1] + (second[1] - first[1]) * ratio,
  ];
}

function getRoutePointAtDistance(
  coords: [number, number][],
  cumulativeDistances: number[],
  targetDistance: number
): [number, number] | null {
  if (coords.length === 0) return null;
  if (coords.length === 1) return coords[0] ?? null;

  for (let index = 1; index < cumulativeDistances.length; index += 1) {
    const previousDistance = cumulativeDistances[index - 1];
    const currentDistance = cumulativeDistances[index];

    if (
      previousDistance === undefined ||
      currentDistance === undefined ||
      targetDistance > currentDistance
    ) {
      continue;
    }

    const previous = coords[index - 1];
    const current = coords[index];

    if (!previous || !current) return null;

    const segmentDistance = currentDistance - previousDistance;
    const ratio =
      segmentDistance === 0
        ? 0
        : (targetDistance - previousDistance) / segmentDistance;

    return interpolatePoint(previous, current, ratio);
  }

  return coords[coords.length - 1] ?? null;
}

function sampleRoutePoints(coords: [number, number][]) {
  if (coords.length <= 1) {
    return coords;
  }

  const cumulativeDistances = getCumulativeRouteDistances(coords);
  const totalDistance = cumulativeDistances[cumulativeDistances.length - 1] ?? 0;

  if (totalDistance === 0) {
    return [coords[0]].filter((coord): coord is [number, number] =>
      Boolean(coord)
    );
  }

  return Array.from({ length: ROUTE_SAMPLE_COUNT }, (_, index) => {
    const targetDistance = (index * totalDistance) / (ROUTE_SAMPLE_COUNT - 1);
    return getRoutePointAtDistance(coords, cumulativeDistances, targetDistance);
  }).filter((coord): coord is [number, number] => Boolean(coord));
}

/**
 * How much of a route is on toll roads, from 0 to 1. The summary gives each
 * kind of road's share as a percentage, where a value of 0 means no toll.
 * Undefined unless it covers the whole route: part of an answer could leave
 * out the part with the tolls.
 */
function getTollShare(feature: OrsFeature): number | undefined {
  const summary = feature.properties.extras?.tollways?.summary;
  if (!Array.isArray(summary) || summary.length === 0) return undefined;

  let total = 0;
  let tolls = 0;

  for (const entry of summary as Array<{ value?: unknown; amount?: unknown } | null>) {
    const value = entry?.value;
    const amount = entry?.amount;

    if (
      typeof value !== "number" || !Number.isFinite(value) ||
      typeof amount !== "number" || !Number.isFinite(amount) || amount < 0
    ) {
      return undefined;
    }

    total += amount;
    if (value !== 0) tolls += amount;
  }

  // The percentages are rounded, so they can be slightly off 100.
  if (total < 99 || total > 101) return undefined;

  return Math.min(1, Math.round((tolls / total) * 10_000) / 10_000);
}

function areDuplicateRoutes(first: RouteResult, second: RouteResult) {
  // A route with tolls and one without are a real choice, however alike.
  if (Boolean(first.tollShare) !== Boolean(second.tollShare)) {
    return false;
  }

  const distanceDelta = Math.abs(first.distanceKm - second.distanceKm);
  const durationDelta = Math.abs(first.durationMin - second.durationMin);

  if (
    distanceDelta > DUPLICATE_DISTANCE_TOLERANCE_KM ||
    durationDelta > DUPLICATE_DURATION_TOLERANCE_MIN
  ) {
    return false;
  }

  const firstSamples = sampleRoutePoints(first.coords);
  const secondSamples = sampleRoutePoints(second.coords);
  const sampleCount = Math.min(firstSamples.length, secondSamples.length);

  if (sampleCount === 0) {
    return false;
  }

  const pointDistances = Array.from({ length: sampleCount }, (_, index) =>
    distanceMeters(firstSamples[index], secondSamples[index])
  );
  const averageDistance =
    pointDistances.reduce((sum, distance) => sum + distance, 0) / sampleCount;
  const maxDistance = Math.max(...pointDistances);

  return (
    averageDistance <= DUPLICATE_AVERAGE_POINT_TOLERANCE_METERS &&
    maxDistance <= DUPLICATE_MAX_POINT_TOLERANCE_METERS
  );
}

function limitUniqueRoutes(routes: RouteResult[]) {
  const uniqueRoutes: RouteResult[] = [];

  for (const route of routes) {
    const isDuplicate = uniqueRoutes.some((uniqueRoute) =>
      areDuplicateRoutes(route, uniqueRoute)
    );

    if (!isDuplicate) {
      uniqueRoutes.push(route);
    }

    if (uniqueRoutes.length >= MAX_ROUTE_SUGGESTIONS) {
      break;
    }
  }

  return uniqueRoutes.map((route, index) => {
    const primaryColor = ROUTE_COLORS[index % ROUTE_COLORS.length];

    return {
      ...route,
      id: `route-${index}`,
      rank: index + 1,
      legs:
        route.legs.length === 1
          ? [{ ...route.legs[0], color: primaryColor }]
          : route.legs,
    };
  });
}

function roundKm(meters: number) {
  return Math.round((meters / 1000) * 10) / 10;
}

function roundMinutes(seconds: number) {
  return Math.max(1, Math.round(seconds / 60));
}

function clampRouteIndex(value: number, maxIndex: number) {
  return Math.max(0, Math.min(maxIndex, value));
}

function getWaypointIndices(feature: OrsFeature, segmentCount: number, maxIndex: number) {
  const wayPoints = feature.properties.way_points;

  if (!Array.isArray(wayPoints) || wayPoints.length < segmentCount + 1) {
    return null;
  }

  const normalized = wayPoints
    .slice(0, segmentCount + 1)
    .map((point) => clampRouteIndex(Math.round(point), maxIndex));

  return normalized.every((point, pointIndex) => {
    const previous = normalized[pointIndex - 1];
    return pointIndex === 0 || previous === undefined || point >= previous;
  })
    ? normalized
    : null;
}

function getWaypointLabel(waypoint: RouteWaypoint | undefined, fallback: string) {
  if (!waypoint) return fallback;

  const label = waypoint.label ?? waypoint.name;
  return typeof label === "string" && label.trim() ? label.trim() : fallback;
}

function getStopDwellMinutes(stop: RouteWaypoint | undefined) {
  if (
    stop &&
    typeof stop.dwellMinutes === "number" &&
    Number.isFinite(stop.dwellMinutes) &&
    stop.dwellMinutes > 0
  ) {
    return Math.round(stop.dwellMinutes);
  }

  return 0;
}

function mapOrsFeatureToRoute(
  feature: OrsFeature,
  index: number,
  waypoints: RouteWaypoint[],
) {
  const coords: [number, number][] = feature.geometry.coordinates.map(
    ([lng, lat]) => [lat, lng]
  );

  const maxIndex = Math.max(0, coords.length - 1);
  const segments =
    feature.properties.segments.length > 0
      ? feature.properties.segments
      : [
          {
            distance: feature.properties.summary.distance,
            duration: feature.properties.summary.duration,
            steps: [],
          },
        ];
  const waypointIndices = getWaypointIndices(feature, segments.length, maxIndex);
  const hasStops = waypoints.length > 2;

  const legs: RouteLeg[] = segments.map((segment, legIndex) => {
    const fallbackStart = Math.round((legIndex * maxIndex) / segments.length);
    const fallbackEnd = Math.round(((legIndex + 1) * maxIndex) / segments.length);
    const startIndex = waypointIndices?.[legIndex] ?? fallbackStart;
    const endIndex = waypointIndices?.[legIndex + 1] ?? fallbackEnd;
    const dwellAfterMin =
      legIndex < waypoints.length - 2
        ? getStopDwellMinutes(waypoints[legIndex + 1])
        : 0;

    return {
      startIndex: clampRouteIndex(startIndex, maxIndex),
      endIndex: Math.max(
        clampRouteIndex(startIndex, maxIndex),
        clampRouteIndex(endIndex, maxIndex),
      ),
      color: hasStops
        ? ROUTE_COLORS[legIndex % ROUTE_COLORS.length]
        : ROUTE_COLORS[index % ROUTE_COLORS.length],
      distanceKm: roundKm(segment.distance),
      durationMin: roundMinutes(segment.duration),
      fromLabel: getWaypointLabel(waypoints[legIndex], `Point ${legIndex + 1}`),
      toLabel: getWaypointLabel(waypoints[legIndex + 1], `Point ${legIndex + 2}`),
      dwellAfterMin,
    };
  });

  // Where the route actually touches the road for each place, against where
  // the place's pin is. Without the provider's waypoint positions only the two
  // ends are known, which are the route's first and last points.
  const routedIndices =
    waypointIndices ?? waypoints.map((_, waypointIndex) =>
      waypointIndex === 0 ? 0 : waypointIndex === waypoints.length - 1 ? maxIndex : null,
    );
  const accessGaps = waypoints.flatMap((waypoint, waypointIndex) => {
    const routedIndex = routedIndices[waypointIndex];
    const routedPoint = routedIndex == null ? undefined : coords[routedIndex];

    if (!routedPoint) return [];

    const gapMeters = Math.round(distanceMeters([waypoint.lat, waypoint.lng], routedPoint));

    return gapMeters > ACCESS_GAP_THRESHOLD_METERS ? [{ waypointIndex, gapMeters }] : [];
  });

  const tollShare = getTollShare(feature);
  const travelDurationMin = roundMinutes(feature.properties.summary.duration);
  const dwellDurationMin = legs.reduce(
    (total, leg) => total + (leg.dwellAfterMin ?? 0),
    0,
  );

  return {
    id: `route-${index}`,
    rank: index + 1,
    coords,
    distanceKm: roundKm(feature.properties.summary.distance),
    travelDurationMin,
    dwellDurationMin,
    durationMin: travelDurationMin + dwellDurationMin,
    legs,
    ...(accessGaps.length > 0 ? { accessGaps } : {}),
    ...(tollShare === undefined ? {} : { tollShare }),
  };
}

/** ORS error 2004: the route is too long for `alternative_routes`. */
const ORS_ALTERNATIVES_LIMIT_ERROR = 2004;

type DirectionsResult =
  | { ok: true; features: OrsFeature[] }
  | { ok: false; status: number; detail: string; code: number | null; answered: boolean };

function isAlternativesRefusal(result: Extract<DirectionsResult, { ok: false }>) {
  return (
    result.code === ORS_ALTERNATIVES_LIMIT_ERROR ||
    // The number is the contract; the wording is a fallback for a body that
    // arrives without it.
    (result.status === 400 && result.detail.toLowerCase().includes("alternative"))
  );
}

const isTimeout = (error: unknown) => (error as { name?: unknown } | null)?.name === "TimeoutError";

function unreachable(error: unknown) {
  return new RouteServiceError(
    error instanceof Error ? error.message : "OpenRouteService request failed",
    503,
    "Routing service is temporarily unavailable.",
    isTimeout(error)
  );
}

/**
 * Reads an answer's body. The time limit covers this too, so it can run out
 * after the answer has started: that is the same as never getting one.
 */
async function readBody<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw isTimeout(error) ? unreachable(error) : error;
  }
}

/**
 * One directions request. A refusal from ORS comes back as a value, so the
 * caller can tell which refusal it was; failing to reach ORS at all, or having
 * no budget left to try, throws.
 */
async function requestDirections(
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs = ORS_TIMEOUT_MS
): Promise<DirectionsResult> {
  // Counted per request, so a retry is paid for like any other call.
  try {
    await spendProviderBudget("openrouteservice");
  } catch (error) {
    if (!(error instanceof ProviderBudgetError)) throw error;

    throw new RouteServiceError(error.message, 429, budgetReachedMessage("route searches"));
  }

  let response: Response;

  try {
    response = await fetch(ORS_BASE, {
      method: "POST",
      headers: {
        Authorization: apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw unreachable(error);
  }

  if (!response.ok) {
    const details = await readBody(() => response.text());

    return {
      ok: false,
      status: response.status,
      detail: getOrsErrorDetail(details),
      code: getOrsErrorCode(details),
      answered: isOrsAnswer(response.status, details),
    };
  }

  const geojson = await readBody(() => response.json() as Promise<{ features?: OrsFeature[] }>);

  return { ok: true, features: geojson.features ?? [] };
}

export async function fetchRouteSuggestions(
  origin: LatLng,
  destination: LatLng,
  stops: RouteWaypoint[] = [],
  { avoidTolls = false, includeTolls = false }: RouteOptions = {}
) {
  const apiKey = getOrsApiKey();

  if (!apiKey) {
    throw new RouteServiceError(
      "Missing ORS_API_KEY in .env.local",
      503,
      "Routing service is not configured."
    );
  }

  const waypoints: RouteWaypoint[] = [origin, ...stops, destination];
  const coordinates = waypoints.map((p) => [p.lng, p.lat]);
  const hasStops = stops.length > 0;
  // What every request for this trip must keep, including a retry: dropping
  // the toll options there would bring the toll roads back.
  const baseBody: Record<string, unknown> = {
    coordinates,
    ...(avoidTolls ? { options: { avoid_features: ["tollways"] } } : {}),
    ...(includeTolls ? { extra_info: ["tollways"] } : {}),
  };
  const body = { ...baseBody };

  // ORS rejects alternative_routes outright once the approximate route distance
  // passes 100 km ("error code 2004"), and it judges that on its own routed
  // distance rather than the straight line — so the check below uses a margin
  // rather than the raw limit. Trips beyond it ask for the single best route
  // straight away, which saves a request that is certain to be refused. A trip
  // inside the margin that is still refused is retried without alternatives
  // further down.
  //
  // This mattered little when every trip was inside Dhaka Division, but the
  // service area is now per-country and the US box alone spans thousands of
  // kilometres.
  const straightLineMeters = calculateDistanceMeters(origin, destination);
  const canRequestAlternatives =
    straightLineMeters <= ALTERNATIVE_ROUTES_MAX_STRAIGHT_LINE_METERS;

  if (!hasStops && canRequestAlternatives) {
    body.alternative_routes = {
      target_count: MAX_ROUTE_SUGGESTIONS,
      weight_factor: 1.6,
      share_factor: 0.6,
    };
  }

  let result: DirectionsResult;

  if ("alternative_routes" in body) {
    try {
      result = await requestDirections(apiKey, body, ALTERNATIVES_TIMEOUT_MS);
    } catch (error) {
      // One route is better than an error. Only for taking too long, though:
      // anything else would fail the same way again.
      if (!(error instanceof RouteServiceError && error.timedOut)) throw error;
      result = await requestDirections(apiKey, baseBody);
    }
  } else {
    result = await requestDirections(apiKey, body);
  }

  // The margin above is a straight line; ORS applies its 100 km limit to the
  // road distance, so a winding trip can still be refused alternatives. That
  // refusal says nothing about the trip itself, which routes fine on its own —
  // so ask again for just the one route rather than fail a valid journey.
  // Nothing else is retried: an outage, a bad key or an unroutable point would
  // only fail the same way twice.
  if (!result.ok && "alternative_routes" in body && isAlternativesRefusal(result)) {
    result = await requestDirections(apiKey, baseBody);
  }

  if (!result.ok) {
    const message =
      getUnroutablePointMessage(result.detail, waypoints.length) ??
      getFriendlyOrsMessage(result.status, result.detail, result.answered);

    throw new RouteServiceError(
      `Routing request failed: ${result.status} ${result.detail}`,
      result.status === 429 ? 429 : 502,
      // Only when the service looked at the trip and found no way through.
      avoidTolls && message === NO_ROUTE_MESSAGE
        ? `${NO_ROUTE_MESSAGE} Try turning off “Avoid tolls”.`
        : message
    );
  }

  const routes = result.features.map((feature, index) =>
    mapOrsFeatureToRoute(feature, index, waypoints)
  );

  return limitUniqueRoutes(routes);
}

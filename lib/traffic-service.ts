
import "server-only";
import { isConfigured } from "@/lib/env";

import {
  getCountryConfig,
  hasLiveTraffic,
  liveTrafficUnavailableMessage,
  type CountryCode,
} from "@/lib/country-config";
import {
  budgetReachedMessage,
  ProviderBudgetError,
  spendProviderBudget,
} from "@/lib/provider-budget";
import { getLocalClock, parseInstant } from "@/lib/trip-time";
import { resolveTripTimeZone } from "@/lib/trip-time-zone";
import { limitRoutePoints, TRAFFIC_TTL_MS } from "@/lib/routing";
import { createTtlCache } from "@/lib/ttl-cache";

type TomTomRouteSummary = {
  lengthInMeters?: number;
  travelTimeInSeconds?: number;
  noTrafficTravelTimeInSeconds?: number;
  trafficDelayInSeconds?: number;
};

type TomTomRouteResponse = {
  routes?: Array<{
    summary?: TomTomRouteSummary;
    legs?: Array<{ summary?: TomTomRouteSummary; points?: Array<{ latitude: number; longitude: number }> }>;
  }>;
};

const TOMTOM_ROUTING_URL =
  "https://api.tomtom.com/routing/1/calculateRoute";
const TOMTOM_FLOW_URL = "https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json";

const TOMTOM_TIMEOUT_MS = 10_000;

const CONGESTION_CUTOFFS = {
  low: 20,
  moderate: 50,
  high: 100,
};

export type CongestionLevel =
  | "low"
  | "moderate"
  | "high"
  | "severe";

export type TrafficPoint = {
  lat: number;
  lng: number;
};

export type DepartureOptions =
  | {
      mode: "now";
    }
  | {
      mode: "scheduled";
      scheduledAt: string;
    };

export type TrafficLegResult = {
  coords?: [number, number][];
  legIndex: number;

  from: TrafficPoint;

  to: TrafficPoint;

  distanceMeters: number;

  durationInTrafficSec: number;

  baselineDurationSec: number;

  congestionIndexPercent: number;

  congestionLevel: CongestionLevel;
};

export type TripTrafficResult = {
  departureTime: string;
  checkedAt: number;

  isPeakHour: boolean;

  /**
   * The country whose peak-hour windows `isPeakHour` was judged against.
   * Carried on the result so the UI can name it — a stored trip keeps the
   * country it was planned in, which is not necessarily the viewer's current
   * one.
   */
  country: CountryCode;

  /**
   * The IANA zone at the start of the trip, which the departure was read in
   * before being tested against those windows.
   */
  timeZone: string;

  legs: TrafficLegResult[];

  totals: {
    distanceMeters: number;

    durationInTrafficSec: number;

    baselineDurationSec: number;

    congestionIndexPercent: number;

    congestionLevel: CongestionLevel;
  };
};

type RoadTraffic = {
  currentSpeedKmh: number;
  freeFlowSpeedKmh: number;
  roadClosed: boolean | null;
  confidence: number | null;
  checkedAt: number;
};

const roadTrafficCache = createTtlCache<RoadTraffic>({ ttlMs: TRAFFIC_TTL_MS, maxEntries: 500 });

// Keep one cache across the planner and fare route-handler bundles in the
// same Node server. Keys carry only the inputs of the provider lookup.
const scope = globalThis as typeof globalThis & {
  nobojatraTraffic?: {
    readings: ReturnType<typeof createTtlCache<TripTrafficResult>>;
    pending: Map<string, Promise<TripTrafficResult>>;
  };
};
const trafficCache = scope.nobojatraTraffic ??= {
  readings: createTtlCache<TripTrafficResult>({ ttlMs: TRAFFIC_TTL_MS, maxEntries: 500 }),
  pending: new Map<string, Promise<TripTrafficResult>>(),
};

export class TrafficServiceError extends Error {
  statusCode: number;

  userMessage: string;

  constructor(
    message: string,
    statusCode: number,
    userMessage: string
  ) {
    super(message);

    this.name = "TrafficServiceError";

    this.statusCode = statusCode;

    this.userMessage = userMessage;
  }
}

/**
 * Gets the TomTom API key from environment variables.
 */
function getTomTomApiKey(): string | undefined {
  const value = process.env.TOMTOM_API_KEY;
  return isConfigured(value) ? value?.trim() : undefined;
}

/** A reading for the road segment TomTom matches near the point. */
export async function getRoadTraffic(point: TrafficPoint, country: CountryCode, signal?: AbortSignal): Promise<RoadTraffic> {
  if (!hasLiveTraffic(country)) {
    throw new TrafficServiceError(`No live traffic coverage in ${country}.`, 422, liveTrafficUnavailableMessage(country));
  }
  const key = getTomTomApiKey();
  if (!key) {
    throw new TrafficServiceError("TOMTOM_API_KEY is not set.", 503, "Traffic service is not configured.");
  }
  if (!Number.isFinite(point.lat) || Math.abs(point.lat) > 90 || !Number.isFinite(point.lng) || Math.abs(point.lng) > 180) {
    throw new TrafficServiceError("Invalid road location.", 400, "Choose a valid location for traffic.");
  }

  const coordinates = `${point.lat.toFixed(5)},${point.lng.toFixed(5)}`;
  const cacheKey = `${country}:${coordinates}`;
  const cached = roadTrafficCache.get(cacheKey);
  if (cached) return cached;

  const unavailable = "Live traffic for the road near that location is unavailable right now.";
  const url = new URL(TOMTOM_FLOW_URL);
  url.search = new URLSearchParams({ point: coordinates, unit: "kmph", key }).toString();

  try {
    signal?.throwIfAborted();
    await spendProviderBudget("tomtom_routing");
    const timeout = AbortSignal.timeout(TOMTOM_TIMEOUT_MS);
    const response = await fetch(url, { cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) throw new TrafficServiceError(`TomTom road flow returned ${response.status}.`, 502, unavailable);

    const { flowSegmentData } = await response.json() as {
      flowSegmentData?: { currentSpeed?: unknown; freeFlowSpeed?: unknown; roadClosure?: unknown; confidence?: unknown };
    };
    const { currentSpeed, freeFlowSpeed, roadClosure, confidence } = flowSegmentData ?? {};
    if (typeof currentSpeed !== "number" || !Number.isFinite(currentSpeed) || currentSpeed < 0 ||
        typeof freeFlowSpeed !== "number" || !Number.isFinite(freeFlowSpeed) || freeFlowSpeed <= 0) {
      throw new TrafficServiceError("TomTom road flow returned invalid speeds.", 502, unavailable);
    }

    const reading = {
      currentSpeedKmh: currentSpeed,
      freeFlowSpeedKmh: freeFlowSpeed,
      roadClosed: typeof roadClosure === "boolean" ? roadClosure : null,
      confidence: typeof confidence === "number" && confidence >= 0 && confidence <= 1 ? confidence : null,
      checkedAt: Date.now(),
    };
    roadTrafficCache.set(cacheKey, reading, reading.checkedAt);
    return reading;
  } catch (error) {
    if (signal?.aborted || error instanceof TrafficServiceError) throw error;
    if (error instanceof ProviderBudgetError) {
      throw new TrafficServiceError(error.message, 429, budgetReachedMessage("live traffic"));
    }
    throw new TrafficServiceError("TomTom road flow failed.", 502, unavailable);
  }
}

/**
 * Rounds a number to one decimal place.
 */
function round1(value: number): number {
  return Number(value.toFixed(1));
}

/**
 * Calculates congestion percentage.
 *
 * Example:
 *
 * traffic duration = 900 sec
 * baseline duration = 600 sec
 *
 * congestion =
 * ((900 - 600) / 600) * 100
 *
 * = 50%
 */
export function calculateCongestionIndex(
  durationInTrafficSec: number,
  baselineDurationSec: number
): number {
  if (baselineDurationSec <= 0) {
    return 0;
  }

  return round1(
    ((durationInTrafficSec - baselineDurationSec) /
      baselineDurationSec) *
      100
  );
}

/**
 * Converts congestion percentage into a congestion level.
 */
export function getCongestionLevel(
  congestionIndexPercent: number
): CongestionLevel {
  if (
    congestionIndexPercent <
    CONGESTION_CUTOFFS.low
  ) {
    return "low";
  }

  if (
    congestionIndexPercent <
    CONGESTION_CUTOFFS.moderate
  ) {
    return "moderate";
  }

  if (
    congestionIndexPercent <
    CONGESTION_CUTOFFS.high
  ) {
    return "high";
  }

  return "severe";
}

/**
 * Whether a departure falls inside one of a country's peak-hour windows.
 *
 * The windows are local times, so the instant is read in the trip's own zone
 * before it is tested. The country says which windows apply; the zone says
 * what the clock at the pickup point reads. Both are required rather than
 * defaulted: this used to be `isDhakaPeakHour(date)` for every trip in every
 * country, and then one zone per country, which judged a Los Angeles departure
 * on New York's clock. A default would let either bug back in the moment a new
 * caller forgot an argument.
 */
export function isPeakHour(
  date: Date,
  country: CountryCode,
  timeZone: string
): boolean {
  const { peakWindows, nonPeakWeekdays } = getCountryConfig(country);
  const { minuteOfDay, weekdayIndex } = getLocalClock(date, timeZone);

  if (nonPeakWeekdays.includes(weekdayIndex)) {
    return false;
  }

  return peakWindows.some(
    (window) =>
      minuteOfDay >= window.startMinute &&
      minuteOfDay <= window.endMinute
  );
}

/**
 * Converts DepartureOptions into a JavaScript Date.
 */
function getDepartureDate(
  departure: DepartureOptions
): Date {
  if (departure.mode === "now") {
    return new Date();
  }

  // An instant with its own offset, never a bare local time: `new Date` would
  // read that in the server's zone.
  const scheduled = parseInstant(
    departure.scheduledAt
  );

  if (!scheduled) {
    throw new TrafficServiceError(
      "Invalid scheduledAt value.",
      400,
      "Scheduled departure time is invalid."
    );
  }

  return scheduled;
}

/**
 * Whether a trip's departure falls in a peak-hour window, read on the clock
 * where the trip starts.
 *
 * This needs no traffic data, so it is available in every country — including
 * those with no live traffic, where the peak-hour fare adjustment still
 * applies.
 */
export function isDeparturePeakHour(
  start: TrafficPoint | null,
  departure: DepartureOptions,
  country: CountryCode
): boolean {
  const timeZone = start
    ? resolveTripTimeZone(start, country)
    : getCountryConfig(country).timeZone;

  return isPeakHour(getDepartureDate(departure), country, timeZone);
}

/**
 * Converts TomTom HTTP status codes into
 * user-friendly messages.
 */
function getFriendlyTomTomMessage(
  status: number
): string {
  if (
    status === 401 ||
    status === 403
  ) {
    return "Traffic service credentials need attention.";
  }

  if (status === 429) {
    return "Traffic lookups are busy right now. Please try again shortly.";
  }

  if (status >= 500) {
    return "Traffic service is temporarily unavailable.";
  }

  return "Unable to fetch live traffic for this route.";
}

/** One TomTom route request returns a separate summary for each sampled leg. */
export async function fetchLiveTrafficForLegs(
  points: TrafficPoint[],
  departure: DepartureOptions,
  includeGeometry = false,
): Promise<TrafficLegResult[]> {
  if (points.length < 2) {
    throw new TrafficServiceError(
      "At least an origin and destination are required.",
      400,
      "A route needs at least two points.",
    );
  }

  const apiKey = getTomTomApiKey();
  if (!apiKey) {
    throw new TrafficServiceError("TOMTOM_API_KEY is not set.", 500, "Traffic service is not configured.");
  }

  const locations = points.map(({ lat, lng }) => `${lat},${lng}`).join(":");
  const url = new URL(`${TOMTOM_ROUTING_URL}/${locations}/json`);
  url.search = new URLSearchParams({
    key: apiKey,
    traffic: "true",
    computeTravelTimeFor: "all",
    routeType: "fastest",
    travelMode: "car",
    routeRepresentation: includeGeometry ? "polyline" : "summaryOnly",
    departAt: departure.mode === "now" ? "now" : getDepartureDate(departure).toISOString(),
  }).toString();

  try {
    await spendProviderBudget("tomtom_routing");
  } catch (error) {
    if (!(error instanceof ProviderBudgetError)) throw error;
    throw new TrafficServiceError(error.message, 429, budgetReachedMessage("live traffic"));
  }

  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: "GET",
      signal: AbortSignal.timeout(TOMTOM_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (error) {
    console.error("TomTom Calculate Route request failed:", error);
    throw new TrafficServiceError(
      error instanceof Error ? `Unable to contact TomTom: ${error.message}` : "Unable to contact TomTom.",
      502,
      "Unable to reach the traffic service.",
    );
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    console.error("TomTom Routing API Error:", response.status);
    throw new TrafficServiceError(
      `TomTom Routing API returned ${response.status}.`,
      response.status,
      getFriendlyTomTomMessage(response.status),
    );
  }

  let data: TomTomRouteResponse;
  try {
    data = await response.json();
  } catch {
    throw new TrafficServiceError("TomTom response was not valid JSON.", 502, "Traffic service returned an invalid response.");
  }

  const route = data?.routes?.[0];
  const summaries = Array.isArray(route?.legs)
    ? route.legs.map((leg) => leg?.summary)
    : [route?.summary];
  if (summaries.length !== points.length - 1) {
    throw new TrafficServiceError("TomTom returned a different number of legs.", 502, "Traffic service returned an invalid route response.");
  }

  return summaries.map((summary, legIndex) => {
    const durationInTrafficSec = summary?.travelTimeInSeconds;
    if (!summary || typeof durationInTrafficSec !== "number" || !Number.isFinite(durationInTrafficSec)) {
      throw new TrafficServiceError("TomTom route leg summary is missing.", 502, "Traffic service returned an invalid route response.");
    }
    const baselineDurationSec = summary.noTrafficTravelTimeInSeconds
      ?? Math.max(0, durationInTrafficSec - (summary.trafficDelayInSeconds ?? 0));
    const congestionIndexPercent = calculateCongestionIndex(durationInTrafficSec, baselineDurationSec);
    const geometry = includeGeometry ? route?.legs?.[legIndex]?.points : undefined;
    const coords = Array.isArray(geometry) && geometry.every((point) =>
      point && Number.isFinite(point.latitude) && Math.abs(point.latitude) <= 90
      && Number.isFinite(point.longitude) && Math.abs(point.longitude) <= 180
    ) ? limitRoutePoints(geometry.map(({ latitude, longitude }) => [latitude, longitude]), 1800) : undefined;
    return {
      legIndex,
      from: points[legIndex],
      to: points[legIndex + 1],
      distanceMeters: summary.lengthInMeters ?? 0,
      durationInTrafficSec,
      baselineDurationSec,
      congestionIndexPercent,
      congestionLevel: getCongestionLevel(congestionIndexPercent),
      ...(coords && coords.length >= 2 ? { coords } : {}),
    };
  });
}

/**
 * Gets traffic information for the entire trip.
 */
export async function getTrafficForTrip(
  points: TrafficPoint[],
  departure: DepartureOptions,
  country: CountryCode,
  includeGeometry = false,
): Promise<TripTrafficResult> {
  /*
   * No provider call where there is nothing live to read. TomTom would answer
   * with a route and no delay, which every caller would take for light
   * traffic.
   */
  if (!hasLiveTraffic(country)) {
    throw new TrafficServiceError(
      `No live traffic coverage in ${country}.`,
      422,
      liveTrafficUnavailableMessage(country)
    );
  }

  const departureDate = getDepartureDate(departure);
  const key = JSON.stringify([
    country,
    departure.mode === "scheduled" ? departureDate.toISOString() : "now",
    points.map(({ lat, lng }) => [lat, lng]),
    includeGeometry,
  ]);
  const cached = trafficCache.readings.get(key);
  if (cached) return cached;

  const pending = trafficCache.pending.get(key);
  if (pending) return pending;

  const lookup = readTripTraffic(points, departure, country, departureDate, includeGeometry)
    .then((reading) => {
      trafficCache.readings.set(key, reading, reading.checkedAt);
      return reading;
    })
    .finally(() => trafficCache.pending.delete(key));
  trafficCache.pending.set(key, lookup);
  return lookup;
}

async function readTripTraffic(
  points: TrafficPoint[],
  departure: DepartureOptions,
  country: CountryCode,
  departureDate: Date,
  includeGeometry: boolean,
): Promise<TripTrafficResult> {
  /*
   * Peak hours are judged on the clock where the trip starts.
   */
  const timeZone = points[0]
    ? resolveTripTimeZone(points[0], country)
    : getCountryConfig(country).timeZone;

  /*
   * Get traffic information for
   * every route leg.
   */
  const legs =
    await fetchLiveTrafficForLegs(
      points,
      departure,
      includeGeometry,
    );

  /*
   * Total distance.
   */
  const distanceMeters =
    legs.reduce(
      (sum, leg) =>
        sum + leg.distanceMeters,

      0
    );

  /*
   * Total traffic travel time.
   */
  const durationInTrafficSec =
    legs.reduce(
      (sum, leg) =>
        sum +
        leg.durationInTrafficSec,

      0
    );

  /*
   * Total baseline/free-flow time.
   */
  const baselineDurationSec =
    legs.reduce(
      (sum, leg) =>
        sum +
        leg.baselineDurationSec,

      0
    );

  /*
   * Overall congestion percentage.
   */
  const congestionIndexPercent =
    calculateCongestionIndex(
      durationInTrafficSec,

      baselineDurationSec
    );

  /*
   * Return complete trip result.
   */
  return {
    departureTime:
      departureDate.toISOString(),

    checkedAt: Date.now(),

    isPeakHour: isPeakHour(
      departureDate,
      country,
      timeZone
    ),

    country,

    timeZone,

    legs,

    totals: {
      distanceMeters,

      durationInTrafficSec,

      baselineDurationSec,

      congestionIndexPercent,

      congestionLevel:
        getCongestionLevel(
          congestionIndexPercent
        ),
    },
  };
}

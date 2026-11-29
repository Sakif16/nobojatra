import {
  DEFAULT_COUNTRY,
  getCountryConfig,
  getNominatimViewbox,
  hasTollInfo,
  type CountryCode,
} from "@/lib/country-config";
import { localDateTimeToInstant, parseInstant } from "@/lib/trip-time";

/**
 * The service area is no longer one fixed box. Each country in ./country-config
 * carries its own bounds and name, and every check below takes the country the
 * trip is being planned in.
 *
 * Every entry is a rectangle rather than the country's true outline, because
 * Nominatim's viewbox only accepts a rectangle and validating against a tighter
 * polygon would let someone pick a suggestion that then failed to validate.
 * Erring wide is the safe direction: the box is a coarse gate, and the
 * `countrycodes` filter on the autocomplete does the precise work.
 */
export function isInsideServiceArea(
  location: Pick<TripLocation, "lat" | "lng">,
  country: CountryCode = DEFAULT_COUNTRY,
) {
  const bounds = getCountryConfig(country).bounds;

  return (
    location.lat >= bounds.south &&
    location.lat <= bounds.north &&
    location.lng >= bounds.west &&
    location.lng <= bounds.east
  );
}

export function outsideServiceAreaMessage(
  field: string,
  country: CountryCode = DEFAULT_COUNTRY,
) {
  return `${field} must be inside the ${getCountryConfig(country).serviceAreaName} service area.`;
}

/**
 * Keeps only the saved shortcuts that belong to the country being planned in.
 *
 * Saved places carry no country of their own, and they do not need one: the
 * three service areas are disjoint boxes, so a place's coordinates already say
 * which one it belongs to. That also means this works on places saved before
 * the app knew about countries, with no migration.
 *
 * Without it, a user who switches to the UK is offered their Dhaka "Home" as a
 * one-tap shortcut — which then fails validation as outside the service area.
 */
export function filterPlacesInServiceArea<
  T extends { place: Pick<TripLocation, "lat" | "lng"> },
>(places: T[], country: CountryCode = DEFAULT_COUNTRY): T[] {
  return places.filter((entry) => isInsideServiceArea(entry.place, country));
}

export function getServiceAreaName(country: CountryCode = DEFAULT_COUNTRY) {
  return getCountryConfig(country).serviceAreaName;
}

/** Re-exported so callers do not need to reach into country-config directly. */
export function getNominatimServiceAreaViewbox(country: CountryCode = DEFAULT_COUNTRY) {
  return getNominatimViewbox(country);
}

export const MIN_AUTOCOMPLETE_QUERY_LENGTH = 2;
export const MAX_AUTOCOMPLETE_RESULTS = 8;
export const MAX_STOPS = 6;
export const DEFAULT_STOP_DWELL_MINUTES = 5;
export const MIN_STOP_DWELL_MINUTES = 0;
export const MAX_STOP_DWELL_MINUTES = 60;
export const MIN_TRIP_DISTANCE_METERS = 500;
export const MIN_PASSENGER_COUNT = 1;
export const MAX_PASSENGER_COUNT = 8;
// As far ahead as the weather forecast reaches, so every scheduled trip can be
// shown a forecast for its departure. See fetchForecastForPoint in ./weather.
export const SCHEDULE_WINDOW_DAYS = 5;

export type TripLocation = {
  id?: string;
  label: string;
  lat: number;
  lng: number;
};

export type TripStop = TripLocation & {
  dwellMinutes: number;
};

export type DepartureMode = "now" | "scheduled";

export type TripValidationPayload = {
  origin?: unknown;
  destination?: unknown;
  stops?: unknown;
  passengerCount?: unknown;
  departureMode?: unknown;
  /**
   * A scheduled departure as the form collects it: a wall-clock time at the
   * origin ("2026-09-20T09:00"), with no zone of its own.
   */
  scheduledLocal?: unknown;
  /**
   * A scheduled departure that is already an instant, so it must say which
   * offset it is in ("…Z" or "…+06:00"). Used when `scheduledLocal` is absent.
   */
  scheduledAt?: unknown;
  /** Absent means false. Ignored where there is no toll information. */
  avoidTolls?: unknown;
};

/**
 * Finds the IANA zone a trip is in from its origin. Passed in rather than
 * imported because the lookup table behind it is server-only — see
 * ./trip-time-zone — while this module is also loaded by the planner form.
 */
export type TripTimeZoneResolver = (
  origin: Pick<TripLocation, "lat" | "lng">,
  country: CountryCode,
) => string;

export type TripValidationErrors = {
  origin?: string;
  destination?: string;
  stops?: string[];
  passengerCount?: string;
  departureMode?: string;
  scheduledAt?: string;
  avoidTolls?: string;
};

export type ValidatedTripInput = {
  origin: TripLocation;
  destination: TripLocation;
  stops: TripStop[];
  passengerCount: number;
  departureMode: DepartureMode;
  /** The departure instant, as an ISO string in UTC. */
  scheduledAt?: string;
  /** The IANA zone at the origin, which every time on this trip is read in. */
  timeZone: string;
  /** Always false in a country without toll information. */
  avoidTolls: boolean;
  /** Straight-line length of the itinerary: origin, each stop in order, destination. */
  distanceMeters: number;
};

export type TripValidationResult =
  | { success: true; data: ValidatedTripInput }
  | { success: false; errors: TripValidationErrors };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown) {
  const numberValue = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numberValue) ? numberValue : null;
}

export function isValidLatitude(value: unknown) {
  const lat = toFiniteNumber(value);
  return lat !== null && lat >= -90 && lat <= 90;
}

export function isValidLongitude(value: unknown) {
  const lng = toFiniteNumber(value);
  return lng !== null && lng >= -180 && lng <= 180;
}

export function normalizeTripLocation(value: unknown): TripLocation | null {
  if (!isRecord(value)) {
    return null;
  }

  const label = typeof value.label === "string" ? value.label.trim() : "";
  const lat = toFiniteNumber(value.lat);
  const lng = toFiniteNumber(value.lng);

  if (!label || lat === null || lng === null || !isValidLatitude(lat) || !isValidLongitude(lng)) {
    return null;
  }

  return {
    ...(typeof value.id === "string" && value.id.trim() ? { id: value.id.trim() } : {}),
    label,
    lat,
    lng,
  };
}

function normalizeStopDwellMinutes(value: unknown) {
  const dwellMinutes = value === undefined ? DEFAULT_STOP_DWELL_MINUTES : Number(value);

  if (
    !Number.isInteger(dwellMinutes) ||
    dwellMinutes < MIN_STOP_DWELL_MINUTES ||
    dwellMinutes > MAX_STOP_DWELL_MINUTES
  ) {
    return null;
  }

  return dwellMinutes;
}

export function normalizeTripStop(value: unknown): TripStop | null {
  const location = normalizeTripLocation(value);

  if (!location || !isRecord(value)) {
    return null;
  }

  const dwellMinutes = normalizeStopDwellMinutes(value.dwellMinutes);

  if (dwellMinutes === null) {
    return null;
  }

  return {
    ...location,
    dwellMinutes,
  };
}

export function calculateDistanceMeters(
  first: Pick<TripLocation, "lat" | "lng">,
  second: Pick<TripLocation, "lat" | "lng">,
) {
  const earthRadiusMeters = 6_371_000;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRadians(second.lat - first.lat);
  const dLng = toRadians(second.lng - first.lng);
  const lat1 = toRadians(first.lat);
  const lat2 = toRadians(second.lat);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(earthRadiusMeters * c);
}

export function getScheduleWindow(now = new Date()) {
  return {
    min: now,
    max: new Date(now.getTime() + SCHEDULE_WINDOW_DAYS * 24 * 60 * 60 * 1000),
  };
}

export function validateTripInput(
  payload: TripValidationPayload,
  now: Date,
  country: CountryCode,
  resolveTimeZone: TripTimeZoneResolver,
): TripValidationResult {
  const errors: TripValidationErrors = {};
  const origin = normalizeTripLocation(payload.origin);
  const destination = normalizeTripLocation(payload.destination);

  if (!origin) {
    errors.origin = "Origin is required.";
  } else if (!isInsideServiceArea(origin, country)) {
    errors.origin = outsideServiceAreaMessage("Origin", country);
  }

  if (!destination) {
    errors.destination = "Destination is required.";
  } else if (!isInsideServiceArea(destination, country)) {
    errors.destination = outsideServiceAreaMessage("Destination", country);
  }

  // Absent means no stops. Anything else that is not a list is a malformed
  // request, not an empty one: treating it as empty would plan a different
  // trip from the one that was sent.
  const stopsAreMalformed = payload.stops != null && !Array.isArray(payload.stops);
  const stopsInput = Array.isArray(payload.stops) ? payload.stops : [];
  const stopErrors: string[] = [];

  if (stopsAreMalformed) {
    stopErrors.push("Stops must be a list of places.");
  }

  if (stopsInput.length > MAX_STOPS) {
    stopErrors.push(`You can add up to ${MAX_STOPS} stops.`);
  }

  const stops = stopsInput.map((stop, index) => {
    const normalizedStop = normalizeTripStop(stop);
    if (!normalizedStop) {
      stopErrors[index] = `Stop is required and wait time must be ${MIN_STOP_DWELL_MINUTES}-${MAX_STOP_DWELL_MINUTES} minutes.`;
    } else if (!isInsideServiceArea(normalizedStop, country)) {
      stopErrors[index] = outsideServiceAreaMessage(`Stop ${index + 1}`, country);
    }
    return normalizedStop;
  });

  if (stopErrors.length > 0) {
    errors.stops = stopErrors;
  }

  const passengerCount = Number(payload.passengerCount);

  if (
    !Number.isInteger(passengerCount) ||
    passengerCount < MIN_PASSENGER_COUNT ||
    passengerCount > MAX_PASSENGER_COUNT
  ) {
    errors.passengerCount = `Passenger count must be between ${MIN_PASSENGER_COUNT} and ${MAX_PASSENGER_COUNT}.`;
  }

  const departureMode = payload.departureMode === "scheduled" ? "scheduled" : payload.departureMode;

  if (departureMode !== "now" && departureMode !== "scheduled") {
    errors.departureMode = "Departure mode must be leave now or scheduled.";
  }

  // The trip's zone is the origin's, because a departure time is read off a
  // clock at the pickup point.
  const timeZone = origin
    ? resolveTimeZone(origin, country)
    : getCountryConfig(country).timeZone;

  let scheduledAt: string | undefined;

  if (departureMode === "scheduled") {
    let scheduledDate: Date | null = null;

    if (typeof payload.scheduledLocal === "string" && payload.scheduledLocal) {
      const converted = localDateTimeToInstant(payload.scheduledLocal, timeZone);

      if (converted.ok) {
        scheduledDate = converted.instant;
      } else if (converted.reason === "nonexistent") {
        errors.scheduledAt =
          "That time does not exist on this date because the clocks go forward. Choose a different time.";
      } else {
        errors.scheduledAt = "Scheduled departure time is invalid.";
      }
    } else if (typeof payload.scheduledAt === "string" && payload.scheduledAt) {
      scheduledDate = parseInstant(payload.scheduledAt);

      if (!scheduledDate) {
        errors.scheduledAt = "Scheduled departure time is invalid.";
      }
    } else {
      errors.scheduledAt = "Scheduled departure time is required.";
    }

    if (scheduledDate) {
      const { max } = getScheduleWindow(now);

      if (scheduledDate <= now) {
        errors.scheduledAt = "Scheduled departure time must be in the future.";
      } else if (scheduledDate > max) {
        errors.scheduledAt = `Scheduled departure time must be within the next ${SCHEDULE_WINDOW_DAYS} days.`;
      } else {
        scheduledAt = scheduledDate.toISOString();
      }
    }
  }

  // Only true and false mean anything. Reading "false" as a yes, or an
  // unknown value as a no, would plan a different trip from the one sent.
  const canAvoidTolls = hasTollInfo(country);

  if (canAvoidTolls && payload.avoidTolls != null && typeof payload.avoidTolls !== "boolean") {
    errors.avoidTolls = "Avoid tolls must be on or off.";
  }

  let distanceMeters = 0;

  // Skip when a waypoint already failed, so a "same place" or "too short"
  // message cannot overwrite the more specific one.
  if (origin && destination && !errors.origin && !errors.destination && !errors.stops) {
    // The trip is measured along its whole itinerary, not end to end. A round
    // trip (home, market, home) ends where it starts and is still a real
    // journey, and so is one whose destination is next door to its origin by
    // way of a stop across town.
    const waypoints = [origin, ...stops.filter((stop) => stop !== null), destination];
    const legs = waypoints
      .slice(1)
      .map((waypoint, index) => calculateDistanceMeters(waypoints[index], waypoint));
    const emptyLeg = legs.indexOf(0);

    distanceMeters = legs.reduce((total, leg) => total + leg, 0);

    if (waypoints.length === 2 && emptyLeg === 0) {
      errors.destination = "Origin and destination cannot be the same.";
    } else if (emptyLeg === legs.length - 1) {
      // Two identical places in a row make a leg with nothing in it.
      errors.destination = `Destination cannot be the same place as stop ${emptyLeg}.`;
    } else if (emptyLeg !== -1) {
      const previous = emptyLeg === 0 ? "the origin" : `stop ${emptyLeg}`;
      const repeated: string[] = [];
      repeated[emptyLeg] = `Stop ${emptyLeg + 1} cannot be the same place as ${previous}.`;
      errors.stops = repeated;
    } else if (distanceMeters < MIN_TRIP_DISTANCE_METERS) {
      errors.destination = `Trip distance must be at least ${MIN_TRIP_DISTANCE_METERS} meters.`;
    }
  }

  if (Object.keys(errors).length > 0) {
    return { success: false, errors };
  }

  return {
    success: true,
    data: {
      origin: origin as TripLocation,
      destination: destination as TripLocation,
      stops: stops.filter((stop): stop is TripStop => stop !== null),
      passengerCount,
      departureMode: departureMode as DepartureMode,
      ...(scheduledAt ? { scheduledAt } : {}),
      timeZone,
      avoidTolls: canAvoidTolls && payload.avoidTolls === true,
      distanceMeters,
    },
  };
}

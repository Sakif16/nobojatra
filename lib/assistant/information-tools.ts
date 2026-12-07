import {
  COUNTRY_CONFIG,
  COUNTRY_OPTIONS,
  formatFare,
  isCountryCode,
  type CountryCode,
} from "@/lib/country-config";
import { getServerFeatures } from "@/lib/env";
import { describeTrafficUnavailable, describeWeatherUnavailable } from "@/lib/feature-messages";
import { formatLocalDateTime, formatTripDateTime, getLocalDateKey, localDateTimeToInstant } from "@/lib/trip-time";
import { isInsideServiceArea, SCHEDULE_WINDOW_DAYS } from "@/lib/trip-input";
import { resolveTripTimeZone } from "@/lib/trip-time-zone";
import { getTrafficSampleIndices, limitRoutePoints } from "@/lib/routing";
import { TrafficServiceError, type TripTrafficResult } from "@/lib/traffic-service";
import type { NormalizedWeather } from "@/lib/weather";
import { AssistantStopped, type OllamaTool, type ToolCall } from "@/lib/assistant/ollama";
import { decidePlace, findSavedPlace, isHomeOrWork, modelPlaceName, normalizePlaceQuery } from "@/lib/assistant/places";
import { askQuestion } from "@/lib/assistant/questions";
import type { ToolContext, ToolOutcome } from "@/lib/assistant/tools";
import type { AccountDetailsCard, ResolvedPlace, TrafficRouteQuery, WeatherReading } from "@/lib/assistant/types";

const ACCOUNT_SECTIONS = ["profile", "saved_places", "saved_trips", "trip_history", "recent_searches", "notifications", "reminders"] as const;
const PROFILE_FIELDS = ["all", "preferences", "name", "email", "joined"] as const;
const CONDITIONS = ["weather", "traffic", "both"] as const;
const LIST_LIMIT = 6;
const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const COUNTRY_PARAMETER = {
  type: "string",
  enum: COUNTRY_OPTIONS,
  description: "Country of the place (BD, US or UK), even if different from the user's planner. Omit only if unclear.",
};
const DAY_PARAMETER = { type: "string", description: 'A local date YYYY-MM-DD, "today", or "tomorrow".' };

export const INFORMATION_TOOLS: OllamaTool[] = [
  {
    type: "function",
    function: {
      name: "get_account",
      description: "Read the signed-in user's own profile, saved addresses (Home, Work or custom), saved trips, recent route searches, history of saved plans, reminders, or notifications.",
      parameters: {
        type: "object",
        properties: {
          section: { type: "string", enum: ACCOUNT_SECTIONS },
          field: { type: "string", enum: PROFILE_FIELDS, description: "For profile only: request the relevant field." },
          label: { type: "string", description: "For saved_places, the exact label or alias (e.g. Home, Work). For saved_trips, an optional name to match." },
          country: COUNTRY_PARAMETER,
          from: { type: "string", description: "Earliest trip-history date YYYY-MM-DD, inclusive." },
          to: { type: "string", description: "Latest trip-history date YYYY-MM-DD, inclusive." },
        },
        required: ["section"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_scheduled_trips",
      description: "List the signed-in user's upcoming scheduled trips across countries, or check a particular departure. For an up-to-date weather or traffic question about a scheduled trip, request conditions here.",
      parameters: {
        type: "object",
        properties: {
          date: DAY_PARAMETER,
          departure_time: { type: "string", description: "Optional local departure clock time HH:mm to identify a selected trip." },
          origin: { type: "string", description: "Optional origin name to match." },
          destination: { type: "string", description: "Optional destination or stop name to match." },
          country: COUNTRY_PARAMETER,
          next_only: { type: "boolean", description: "Return the earliest matching trip only, when the user asks for their next trip." },
          conditions: { type: "string", enum: CONDITIONS, description: "Fetch the latest departure weather, traffic or both for one matching trip. Omit when only asking for the trip list or details." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Get OpenWeather observations or a forecast for a named place, including saved Home or Work, in Bangladesh, the United States or the United Kingdom. Use one call per place.",
      parameters: {
        type: "object",
        properties: {
          place: { type: "string", description: "A city, neighborhood, address, landmark or saved-place label. Include a state or region for ambiguous names." },
          country: COUNTRY_PARAMETER,
          when: {
            type: "string",
            description: '"now" for current weather, "today", "tomorrow", YYYY-MM-DD for a day forecast, or YYYY-MM-DDTHH:mm for a specific local time at the place. A relative time such as tomorrowT09:00 also works. Forecasts are available up to five days out.',
          },
          presentation: {
            type: "string",
            enum: ["overview", "answer"],
            description: 'Use "overview" for a general weather request such as "weather in Gulshan" or "গুলশানের আবহাওয়া". Use "answer" for a specific question, comparison, advice, or request with other tasks.',
          },
        },
        required: ["place", "presentation"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_traffic",
      description: "Read TomTom traffic. With a place, reports current conditions on the road segment nearest that location. With origin and destination, gives a traffic-aware trip estimate without planning or saving a trip. Use current_trip for the selected route from this chat. Live coverage in NoboJatra is US and UK.",
      parameters: {
        type: "object",
        properties: {
          place: { type: "string" },
          origin: { type: "string" },
          destination: { type: "string" },
          country: COUNTRY_PARAMETER,
          current_trip: { type: "boolean" },
          presentation: {
            type: "string",
            enum: ["overview", "answer"],
            description: 'Use "overview" for a standalone traffic update between two places. Use "answer" for advice, comparisons or a request with other tasks.',
          },
          leave_at: {
            type: "string",
            description: 'For a route: "now" or a departure date and time, YYYY-MM-DDTHH:mm in the origin time zone; tomorrowT09:00 also works. With current_trip, omit this to use the trip’s planned departure.',
          },
        },
      },
    },
  },
];

function ok(data: object): ToolOutcome {
  return { content: JSON.stringify({ status: "ok", ...data }) };
}

function unavailable(message: string): ToolOutcome {
  return { content: JSON.stringify({ status: "error", message }) };
}

function details(context: ToolContext, card: Omit<AccountDetailsCard, "kind">) {
  if (card.fields.length) context.emit({ type: "card", card: { kind: "account-details", ...card } });
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 120) : "";
}

function validDay(value: string) {
  return DAY.test(value) && localDateTimeToInstant(`${value}T00:00`, "UTC").ok;
}

async function getAccount(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
  const { information } = context.deps;
  const placeName = (label: string) => modelPlaceName(label, context.savedPlaces);
  const label = text(args.label);
  const country = isCountryCode(args.country) ? args.country : context.country;

  switch (args.section) {
    case "profile": {
      const field = args.field ?? "all";
      if (!PROFILE_FIELDS.some((choice) => choice === field)) return unavailable("Choose a profile field.");
      const { name, email, emailVerified, createdAt } = information.account;
      const fields: AccountDetailsCard["fields"] = [];
      if ((field === "all" || field === "name") && name) fields.push({ label: "Name", value: name });
      if ((field === "all" || field === "email") && email) fields.push({ label: "Email", value: email });
      if ((field === "all" || field === "joined") && createdAt) {
        fields.push({ label: "Member since", value: formatTripDateTime(createdAt, COUNTRY_CONFIG[context.country].timeZone) });
      }
      details(context, { title: "Your profile", fields });

      return ok({
        fieldsShownInCard: fields.map(({ label }) => label),
        ...((field === "all" || field === "email") && typeof emailVerified === "boolean" ? { emailVerified } : {}),
        ...(field === "all" || field === "preferences" ? {
          country: COUNTRY_CONFIG[context.country].label,
          defaultPassengers: context.defaultPassengers,
          travelPriority: context.priority,
        } : {}),
      });
    }
    case "saved_places": {
      const selected = label ? findSavedPlace(label, context.savedPlaces) : null;
      const places = label ? (selected ? [selected] : []) : context.savedPlaces;
      details(context, {
        title: "Your saved places",
        fields: places.map((saved) => ({ label: saved.label, value: saved.place.label })),
      });
      return ok({ requestedLabel: label || null, savedPlaceLabelsShownInCard: places.map((saved) => saved.label) });
    }
    case "saved_trips": {
      const saved = await information.savedTrips(country);
      const matches = saved.filter((trip) => !label || normalizePlaceQuery(trip.name).includes(normalizePlaceQuery(label)));
      return ok({
        country: COUNTRY_CONFIG[country].label,
        count: matches.length,
        trips: matches.slice(0, LIST_LIMIT).map((trip) => ({
          name: trip.name,
          origin: placeName(trip.origin.label),
          destination: placeName(trip.destination.label),
          passengers: trip.passengerCount,
          stops: trip.stops.map((stop) => placeName(stop.label)),
        })),
      });
    }
    case "trip_history": {
      const from = text(args.from);
      const to = text(args.to);
      if ((from && !validDay(from)) || (to && !validDay(to)) || (from && to && from > to)) {
        return unavailable("Use a valid date range for trip history.");
      }
      const page = await information.history({ from: from || undefined, to: to || undefined });
      return ok({
        scope: "saved plans with an estimated fare",
        summary: page.summary,
        truncated: page.truncated || page.trips.length > LIST_LIMIT,
        trips: page.trips.slice(0, LIST_LIMIT).map((trip) => ({
          origin: placeName(trip.originLabel),
          destination: placeName(trip.destinationLabel),
          country: COUNTRY_CONFIG[trip.country].label,
          date: trip.tripDate ? formatTripDateTime(trip.tripDate, trip.timeZone) : null,
          vehicle: trip.vehicleDisplayName,
          fare: trip.fareLow !== null && trip.fareHigh !== null ? formatFare(trip.fareLow, trip.fareHigh, trip.country) : null,
        })),
      });
    }
    case "recent_searches": {
      const { lastSevenDays, lastSevenDaysTruncated } = await information.recentSearches(context.now);
      return ok({
        scope: "route searches from the last seven days",
        truncated: lastSevenDaysTruncated || lastSevenDays.length > LIST_LIMIT,
        searches: lastSevenDays.slice(0, LIST_LIMIT).map((trip) => ({
          origin: placeName(trip.originLabel),
          destination: placeName(trip.destinationLabel),
          searchedAt: formatTripDateTime(trip.createdAt, trip.timeZone),
          distanceKm: trip.distanceKm,
          estimatedMinutes: trip.durationMin,
        })),
      });
    }
    case "notifications": {
      const { alerts, unreadCount, hasMore } = await information.notifications();
      details(context, {
        title: "Your unread notifications",
        fields: alerts.map((alert) => ({
          label: alert.title,
          value: [alert.message, alert.weatherNote].filter(Boolean).join(" "),
        })),
      });
      return ok({ unreadCount, hasMore, countShownInCard: alerts.length });
    }
    case "reminders": {
      const reminders = (await information.reminders(context.now)).filter((reminder) => !reminder.completedAt);
      return ok({
        count: reminders.length,
        reminders: reminders.slice(0, LIST_LIMIT).map((reminder) => ({
          kind: reminder.kind,
          enabled: reminder.enabled,
          minutesBeforeDeparture: reminder.leadMinutes,
          nextDeparture: reminder.nextDepartureAt,
          weekly: reminder.weekly,
          includesWeatherNote: reminder.weatherNote,
        })),
      });
    }
    default:
      return unavailable("Choose which section of the account to check.");
  }
}

function shiftedDay(day: string, offset: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
}

/** Resolve relative dates in the location's time zone, not the planner's default. */
function resolveWhen(when: string, now: Date, timeZone: string) {
  const today = getLocalDateKey(now, timeZone);
  return when.replace(/^(today|tomorrow)(?=$|T)/, (_, day) => day === "today" ? today : shiftedDay(today, 1));
}

function weatherMetrics(reading: NormalizedWeather) {
  return {
    kind: reading.kind,
    conditions: reading.conditionDescription,
    temperatureCelsius: reading.temperatureCelsius,
    feelsLikeCelsius: reading.feelsLikeCelsius,
    humidityPercent: reading.humidityPercent,
    precipitationChancePercent: reading.precipitationChancePercent,
    precipitationMmPerHour: reading.precipitationMmPerHour,
    windKmh: reading.windKmh,
    visibilityMeters: reading.visibilityMeters,
  };
}

function weatherSummary(reading: NormalizedWeather, timeZone: string) {
  return {
    ...weatherMetrics(reading),
    time: formatTripDateTime(reading.forecastFor ?? reading.observedAt, timeZone),
  };
}

function trafficSummary(traffic: TripTrafficResult, mode: "current" | "departure_estimate") {
  const { totals } = traffic;
  return {
    mode,
    departure: formatTripDateTime(traffic.departureTime, traffic.timeZone),
    checkedAt: formatTripDateTime(new Date(traffic.checkedAt), traffic.timeZone),
    congestion: totals.congestionLevel,
    distanceKm: Math.round(totals.distanceMeters / 100) / 10,
    travelMinutes: Math.ceil(totals.durationInTrafficSec / 60),
    freeFlowMinutes: Math.ceil(totals.baselineDurationSec / 60),
    delayMinutes: Math.ceil(Math.max(0, totals.durationInTrafficSec - totals.baselineDurationSec) / 60),
  };
}

function routeTrafficReply(origin: string, destination: string, reading: ReturnType<typeof trafficSummary>, language: ToolContext["replyLanguage"]) {
  const route = `${origin.split(",")[0]} → ${destination.split(",")[0]}`;
  if (language === "bn") {
    const congestion = { low: "হালকা", moderate: "মাঝারি", high: "বেশি", severe: "তীব্র" }[reading.congestion];
    const minutes = new Intl.NumberFormat("bn").format(reading.travelMinutes);
    return reading.mode === "current"
      ? `${route} পথে এখন যানজট ${congestion}। যাত্রায় প্রায় ${minutes} মিনিট লাগতে পারে।`
      : `${route} পথে ${reading.departure}-এ যানজট ${congestion} হতে পারে। আনুমানিক যাত্রার সময় ${minutes} মিনিট।`;
  }
  const congestion = reading.congestion === "low" ? "light" : reading.congestion === "high" ? "heavy" : reading.congestion;
  return reading.mode === "current"
    ? `${route} has ${congestion} traffic right now. Estimated drive time is ${reading.travelMinutes} minutes.`
    : `${route} is expected to have ${congestion} traffic around ${reading.departure}, with an estimated drive time of ${reading.travelMinutes} minutes.`;
}

function emitTrafficRoute(
  context: ToolContext,
  origin: ResolvedPlace,
  destination: ResolvedPlace,
  result: TripTrafficResult,
  reading: ReturnType<typeof trafficSummary>,
  storedCoords?: [number, number][],
) {
  const indices = storedCoords ? getTrafficSampleIndices({ coords: storedCoords }) : null;
  if (!result.legs?.length || (indices && indices.length !== result.legs.length + 1)) return;
  const maxPoints = Math.floor(1800 / result.legs.length);
  const segments = result.legs.flatMap((leg, index) => {
    const coords = storedCoords && indices ? storedCoords.slice(indices[index], indices[index + 1] + 1) : leg.coords;
    return coords && coords.length >= 2 ? [{ coords: limitRoutePoints(coords, maxPoints), congestionLevel: leg.congestionLevel }] : [];
  });
  if (segments.length !== result.legs.length) return;
  context.emit({ type: "card", card: {
    kind: "traffic-route", origin, destination, country: result.country, segments,
    congestionLevel: reading.congestion, travelMinutes: reading.travelMinutes, checkedAt: reading.checkedAt,
    ...(reading.mode === "departure_estimate" ? { departure: reading.departure } : {}),
  } });
}

async function getScheduledTrips(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
  const date = text(args.date);
  const departureTime = text(args.departure_time);
  const origin = normalizePlaceQuery(text(args.origin));
  const destination = normalizePlaceQuery(text(args.destination));
  const country = isCountryCode(args.country) ? args.country : null;
  const conditions = CONDITIONS.find((value) => value === args.conditions);
  if (date && !validDay(date) && date !== "today" && date !== "tomorrow") return unavailable("Use a valid date for scheduled trips.");
  if (departureTime && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(departureTime)) return unavailable("Use a valid local departure time.");
  if (args.conditions !== undefined && !conditions) return unavailable("Choose weather, traffic or both for trip updates.");

  const { information } = context.deps;
  const placeName = (label: string) => modelPlaceName(label, context.savedPlaces);
  const matchesPlace = (label: string, query: string) =>
    normalizePlaceQuery(label).includes(query) || normalizePlaceQuery(placeName(label)).includes(query);
  const matched = (await information.scheduledTrips()).filter((trip) =>
    (!country || trip.country === country) &&
    (!date || getLocalDateKey(trip.scheduledAt, trip.timeZone) === resolveWhen(date, context.now, trip.timeZone)) &&
    (!departureTime || formatLocalDateTime(trip.scheduledAt, trip.timeZone).slice(11) === departureTime) &&
    (!origin || matchesPlace(trip.originLabel, origin)) &&
    (!destination || [trip.destinationLabel, ...trip.stops.map((stop) => stop.label)]
      .some((label) => matchesPlace(label, destination))),
  );
  const trips = matched.slice(0, args.next_only === true ? 1 : LIST_LIMIT);
  const summaries = trips.map((trip) => ({
    origin: placeName(trip.originLabel),
    destination: placeName(trip.destinationLabel),
    stops: trip.stops.map((stop) => ({ place: placeName(stop.label), waitMinutes: stop.dwellMinutes })),
    country: COUNTRY_CONFIG[trip.country].label,
    departure: formatTripDateTime(trip.scheduledAt, trip.timeZone),
    estimatedArrival: trip.estimatedArrivalAt ? formatTripDateTime(trip.estimatedArrivalAt, trip.timeZone) : null,
    passengers: trip.passengerCount,
    estimatedDurationMinutes: trip.durationMin,
    vehicle: trip.vehicle?.displayName ?? null,
    fareEstimate: trip.vehicle ? formatFare(trip.vehicle.fareLow, trip.vehicle.fareHigh, trip.country) : null,
    weatherWhenSaved: trip.weather ? {
      kind: trip.weather.kind ?? "current",
      temperatureCelsius: trip.weather.temperatureCelsius,
      severity: trip.weather.severityBand,
    } : null,
    trafficWhenSaved: trip.traffic?.congestionLevel ?? null,
  }));

  let updates = null;
  let updateMessage = null;
  if (conditions && trips.length > 0) {
    if (trips.length === 1) {
      const [trip] = trips;
      const data = trip.routeId ? await information.tripConditions(trip.id, trip.routeId, conditions) : null;
      const features = getServerFeatures(process.env);
      updates = {
        weather: conditions === "traffic" ? undefined : data?.weather ? weatherSummary(data.weather, trip.timeZone) : null,
        weatherUnavailableReason: conditions !== "traffic" && !data?.weather ? describeWeatherUnavailable(features) : undefined,
        traffic: conditions === "weather" ? undefined : data?.traffic ? trafficSummary(data.traffic, "departure_estimate") : null,
        trafficUnavailableReason: conditions !== "weather" && !data?.traffic
          ? describeTrafficUnavailable(trip.country, features)
          : undefined,
      };
    } else {
      updateMessage = "Ask which destination or departure the user wants checked for updates.";
      const question = askQuestion(
        context,
        "Which scheduled trip should I check?",
        summaries.map((trip) => `${trip.origin} → ${trip.destination} · ${trip.departure}`),
        { count: matched.length, trips: summaries, updates, updateMessage },
      );
      if (question) return question;
    }
  }

  return ok({ count: matched.length, trips: summaries, updates, updateMessage });
}

type LocatedPlace = { place: ResolvedPlace; country: CountryCode; label: string };
type LocationFailure = {
  ok: false;
  message: string;
  options?: string[];
  places?: { country: CountryCode; options: ResolvedPlace[] };
};
type LocationResult = { ok: true; location: LocatedPlace } | LocationFailure;

function locationFailure(result: LocationFailure, context: ToolContext) {
  return askQuestion(context, result.message, result.options) ?? unavailable(result.message);
}

function trafficLocationFailure(
  result: LocationFailure,
  context: ToolContext,
  role: "origin" | "destination",
  trip: Omit<TrafficRouteQuery, "country">,
): ToolOutcome {
  if (!result.places) return locationFailure(result, context);
  context.emit({ type: "card", card: {
    kind: "place-choice",
    question: result.message,
    role,
    query: trip[role],
    options: result.places.options,
    trafficRoute: { ...trip, country: result.places.country },
  } });
  return { content: JSON.stringify({ status: "needs_user_choice" }), stop: { reply: result.message } };
}

type SelectedTrafficPlace = { role: "origin" | "destination"; place: ResolvedPlace };

/** Resume the traffic query that produced a place choice in this chat. */
export async function resumeRouteTraffic(query: TrafficRouteQuery, selected: SelectedTrafficPlace, context: ToolContext) {
  const outcome = await getTraffic({
    origin: query.origin,
    destination: query.destination,
    country: query.country,
    leave_at: query.leaveAt,
    presentation: "overview",
  }, context, { origin: query.originPlace, [selected.role]: selected.place });
  const reply = outcome.stop?.reply ?? outcome.standaloneReply;
  if (reply !== undefined) return reply;
  const { message } = JSON.parse(outcome.content);
  return typeof message === "string" ? message : "Traffic data is unavailable right now.";
}

function trafficDeparture(when: string, now: Date, timeZone: string) {
  if (when === "now") return { mode: "now" as const };
  const target = localDateTimeToInstant(resolveWhen(when, now, timeZone), timeZone);
  if (!target.ok || target.instant < now || target.instant.getTime() > now.getTime() + SCHEDULE_WINDOW_DAYS * DAY_MS) return null;
  return { mode: "scheduled" as const, scheduledAt: target.instant.toISOString() };
}

async function locate(query: string, requestedCountry: unknown, context: ToolContext): Promise<LocationResult> {
  if (!query) return { ok: false, message: "Ask the user for a location." };
  if (requestedCountry != null && !isCountryCode(requestedCountry)) {
    return { ok: false, message: "Location lookups cover Bangladesh, the United States and the United Kingdom." };
  }
  const country = requestedCountry ?? context.country;
  const saved = findSavedPlace(query, context.savedPlaces);
  if (saved) {
    const savedCountry = COUNTRY_OPTIONS.find((market) => isInsideServiceArea(saved.place, market));
    if (!savedCountry || (requestedCountry && requestedCountry !== savedCountry)) {
      return { ok: false, message: `Your saved ${saved.label} place is outside the requested coverage area.` };
    }
    return { ok: true, location: { place: saved.place, country: savedCountry, label: saved.label } };
  }
  if (isHomeOrWork(query)) return { ok: false, message: `There is no saved "${query}" address in your profile.` };

  const search = async (market: CountryCode) => {
    if (context.signal?.aborted) throw new AssistantStopped();
    return context.deps.searchPlaces(query, market);
  };
  const found = await search(country);
  if (!found.ok) return { ok: false, message: found.message };
  let options = found.results;
  let market = country;

  // If no country was specified and the home market had no match, try the
  // other supported countries. A cross-country tie needs clarification.
  if (!options.length && !requestedCountry) {
    const matches = [];
    for (const other of COUNTRY_OPTIONS.filter((value) => value !== country)) {
      const result = await search(other);
      if (!result.ok) return { ok: false, message: result.message };
      if (result.results.length) matches.push({ country: other, options: result.results });
    }
    if (matches.length > 1) {
      return { ok: false, message: `Which country is "${query}" in?`, options: matches.map((match) => COUNTRY_CONFIG[match.country].label) };
    }
    if (matches.length === 1) {
      market = matches[0].country;
      options = matches[0].options;
    }
  }

  const resolved = decidePlace(query, options);
  if (resolved.status === "choice") {
    return {
      ok: false,
      message: `Which "${query}" do you mean?`,
      options: resolved.options.map((option) => option.label),
      places: { country: market, options: resolved.options },
    };
  }
  if (resolved.status !== "ok") {
    return { ok: false, message: `No supported location called "${query}" was found. Ask for a city, state or country to narrow it down.` };
  }
  return { ok: true, location: { place: resolved.place, country: market, label: resolved.place.label } };
}

async function getWeather(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
  const features = getServerFeatures(process.env);
  if (!features.weather) return unavailable(describeWeatherUnavailable(features));

  const found = await locate(text(args.place), args.country, context);
  if (!found.ok) return locationFailure(found, context);
  const { place, country, label } = found.location;
  const timeZone = resolveTripTimeZone(place, country);
  const when = resolveWhen(text(args.when) || "now", context.now, timeZone);
  const where = { location: label, country: COUNTRY_CONFIG[country].label, timeZone, source: "OpenWeather" };
  const now = context.now.getTime();
  const forecastLimit = now + SCHEDULE_WINDOW_DAYS * DAY_MS;
  const { information } = context.deps;
  function showWeather(reading: WeatherReading, followingReadings?: WeatherReading[]) {
    context.emit({
      type: "card",
      card: {
        kind: "weather",
        location: label,
        timeZone,
        language: context.replyLanguage ?? "en",
        reading,
        ...(followingReadings ? { followingReadings } : {}),
        map: { country, lat: place.lat, lng: place.lng },
      },
    });
  }
  function showReading(reading: NormalizedWeather, requestedTime?: string) {
    showWeather({ ...weatherMetrics(reading), at: reading.forecastFor ?? reading.observedAt });
    return {
      ...ok({ ...where, requestedTime, reading: weatherSummary(reading, timeZone), shownInCard: true }),
      standaloneReply: args.presentation === "overview" ? "" : undefined,
    };
  }
  context.emit({ type: "status", text: "Checking weather…" });

  try {
    if (when === "now") {
      return showReading(await information.currentWeather(place));
    }
    if (validDay(when)) {
      const start = localDateTimeToInstant(`${when}T00:00`, timeZone);
      const end = localDateTimeToInstant(`${shiftedDay(when, 1)}T00:00`, timeZone);
      if (!start.ok || !end.ok || end.instant.getTime() <= now || start.instant.getTime() > forecastLimit) {
        return unavailable("Weather forecasts are available for upcoming times within five days.");
      }

      const entries = await information.periodForecast(place, start.instant, end.instant, now);
      if (entries.length === 0) return unavailable("No forecast entries are available for that date.");
      const [first, ...rest] = entries.map((reading) => ({ ...weatherMetrics(reading), at: reading.forecastFor ?? reading.observedAt }));
      showWeather(first, rest);
      return ok({ ...where, localDate: when, intervalHours: 3, readings: entries.map((reading) => weatherSummary(reading, timeZone)), shownInCard: true });
    }
    if (!LOCAL_TIME.test(when)) return unavailable("Use a date or local date and time for a weather forecast.");
    const target = localDateTimeToInstant(when, timeZone);
    if (!target.ok) return unavailable("That local time is invalid. Ask the user for a different forecast time.");
    if (target.instant.getTime() < now || target.instant.getTime() > forecastLimit) {
      return unavailable("Weather forecasts are available for upcoming times within five days.");
    }
    const reading = await information.timedForecast(place, target.instant, now);
    return showReading(reading, formatTripDateTime(target.instant, timeZone));
  } catch (error) {
    if (context.signal?.aborted) throw new AssistantStopped();
    if (error instanceof Error && error.message === "No forecast is available for that departure time.") {
      return unavailable("No forecast entry is available close to that time.");
    }
    return unavailable(describeWeatherUnavailable(features));
  }
}

async function getTraffic(
  args: Record<string, unknown>,
  context: ToolContext,
  verifiedPlaces?: Partial<Record<SelectedTrafficPlace["role"], ResolvedPlace>>,
): Promise<ToolOutcome> {
  const features = getServerFeatures(process.env);
  const { information } = context.deps;
  const when = text(args.leave_at);
  context.emit({ type: "status", text: "Checking traffic…" });

  try {
    if (args.current_trip === true) {
      const trip = context.state.currentTrip;
      if (!trip) return unavailable("There is no planned route in this chat yet. Ask for an origin and a destination.");
      if (!COUNTRY_CONFIG[context.country].liveTraffic || !features.liveTraffic) {
        return unavailable(describeTrafficUnavailable(context.country, features));
      }
      const timeZone = resolveTripTimeZone(trip.origin, context.country);
      const departure = when ? trafficDeparture(when, context.now, timeZone) : undefined;
      if (departure === null) return unavailable("Choose a valid local departure time within the next five days.");
      const result = await information.tripConditions(trip.tripHistoryId, trip.routeId, "traffic", departure);
      if (!result?.traffic) return unavailable(describeTrafficUnavailable(context.country, features));
      const mode = departure?.mode === "now" || (!departure && trip.leaveAt === "now") ? "current" : "departure_estimate";
      const traffic = trafficSummary(result.traffic, mode);
      emitTrafficRoute(context, trip.origin, trip.destination, result.traffic, traffic, result.routeCoords);
      return ok({ source: "TomTom", traffic });
    }

    const query = text(args.place);
    const origin = text(args.origin);
    const destination = text(args.destination);
    if (query && (origin || destination)) return unavailable("Use a place for nearby traffic or an origin and destination for route traffic.");
    if (!query && (!origin || !destination)) return unavailable("Ask for a location or both ends of the drive.");
    if (isCountryCode(args.country) && (!COUNTRY_CONFIG[args.country].liveTraffic || !features.liveTraffic)) {
      return unavailable(describeTrafficUnavailable(args.country, features));
    }

    const locateEnd = (role: "origin" | "destination", name: string, country: unknown): Promise<LocationResult> => {
      const verified = verifiedPlaces?.[role];
      if (verified && isCountryCode(country)) {
        return Promise.resolve({ ok: true, location: { place: verified, country, label: verified.label } });
      }
      return locate(name, country, context);
    };
    const tripQuery = { origin, destination, leaveAt: when || "now" };
    const start = await locateEnd("origin", query || origin, args.country);
    if (!start.ok) return query ? locationFailure(start, context) : trafficLocationFailure(start, context, "origin", tripQuery);
    const { place, country, label } = start.location;
    if (!COUNTRY_CONFIG[country].liveTraffic || !features.liveTraffic) {
      return unavailable(describeTrafficUnavailable(country, features));
    }
    const timeZone = resolveTripTimeZone(place, country);

    if (query) {
      if (when && when !== "now") return unavailable("A single road segment only has current traffic. Ask for an origin and destination for a future drive.");
      const { checkedAt, ...traffic } = await information.roadTraffic(place, country);
      return ok({
        source: "TomTom", scope: "one nearby road segment", location: label,
        traffic, checkedAt: formatTripDateTime(new Date(checkedAt), timeZone),
      });
    }

    const end = await locateEnd("destination", destination, country);
    if (!end.ok) return trafficLocationFailure(end, context, "destination", { ...tripQuery, originPlace: place });
    if (place.lat === end.location.place.lat && place.lng === end.location.place.lng) {
      return unavailable("Choose two different places for route traffic.");
    }
    const departure = trafficDeparture(when || "now", context.now, timeZone);
    if (!departure) return unavailable("Choose a valid local departure time within the next five days.");
    const result = await information.routeTraffic([place, end.location.place], departure, country);
    const traffic = trafficSummary(result, departure.mode === "now" ? "current" : "departure_estimate");
    emitTrafficRoute(context, place, end.location.place, result, traffic);
    return {
      ...ok({ source: "TomTom", origin: label, destination: end.location.label, traffic }),
      standaloneReply: args.presentation === "overview" ? routeTrafficReply(label, end.location.label, traffic, context.replyLanguage) : undefined,
    };
  } catch (error) {
    if (context.signal?.aborted) throw new AssistantStopped();
    return unavailable(error instanceof TrafficServiceError ? error.userMessage : "Traffic data is unavailable right now.");
  }
}

export async function runInformationTool(call: ToolCall, context: ToolContext): Promise<ToolOutcome | null> {
  const args = call.arguments ?? {};
  if ((call.name === "get_account" || call.name === "get_scheduled_trips") && args.country != null && !isCountryCode(args.country)) {
    return unavailable("Choose Bangladesh, the United States or the United Kingdom.");
  }
  switch (call.name) {
    case "get_account":
      return getAccount(args, context);
    case "get_scheduled_trips":
      return getScheduledTrips(args, context);
    case "get_weather":
      return getWeather(args, context);
    case "get_traffic":
      return getTraffic(args, context);
    default:
      return null;
  }
}

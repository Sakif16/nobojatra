import { COUNTRY_CONFIG, formatFare, type CountryCode } from "@/lib/country-config";
import { describeUnavailable } from "@/lib/fare-sorting";
import { getFareSourceLabel } from "@/lib/fare-source";
import { DEFAULT_STOP_DWELL_MINUTES } from "@/lib/trip-input";
import {
  decidePlace,
  lookupPlace,
  modelPlaceName,
  normalizePlaceQuery,
  type PlaceResolution,
  type SavedPlace,
  type SearchResult,
} from "@/lib/assistant/places";
import type { OllamaTool, ToolCall } from "@/lib/assistant/ollama";
import { AssistantStopped } from "@/lib/assistant/ollama";
import type { InformationSources } from "@/lib/assistant/information-data";
import { INFORMATION_TOOLS, runInformationTool } from "@/lib/assistant/information-tools";
import { ASK_QUESTION_TOOL, askPlaceQuestion, askQuestion } from "@/lib/assistant/questions";
import { compareTripRoutes, TRIP_DECISIONS, type FareOption, type FaresBody } from "@/lib/assistant/trip-comparison";
import { findLowest, findMostComfortable } from "@/lib/ranking-core";
import { DECISION_PARAM, LOCAL_TIME, PLAN_PARAMETERS, PREFERENCES, readPreference, validatePlanArgs } from "@/lib/assistant/plan-arguments";
import type {
  AssistantEvent,
  CurrentTrip,
  PlanArgs,
  ResolvedPlace,
  RidePreference,
  RideSummary,
  TripCard,
  TripComparison,
  TripDecision,
  TripRouteSummary,
  WeatherCard,
} from "@/lib/assistant/types";

/**
 * Planning a trip records it in trip history exactly as the planner form
 * does. Saving a plan does the same as the planner's Save plan button.
 *
 * Every number the user sees — distances, times, fares, ranks — comes from the
 * app's own planning, pricing and saving, reached through `ToolDeps`. The model only gets a short
 * summary to talk about; the full detail goes to the client as a card.
 */

type EndpointResult = { status: number; body: unknown };

export type ToolDeps = {
  searchPlaces: (query: string, country?: CountryCode) => Promise<{ ok: true; results: SearchResult[] } | { ok: false; message: string }>;
  planRoutes: (payload: Record<string, unknown>) => Promise<EndpointResult>;
  getFares: (tripHistoryId: string, routeId: string) => Promise<EndpointResult>;
  savePlan: (selection: { tripHistoryId: string; routeId: string; provider: string; vehicleType: string }) => Promise<EndpointResult>;
  information: InformationSources;
};

type ToolState = {
  resolvedPlaces: Record<string, ResolvedPlace>;
  currentTrip: CurrentTrip | null;
};

export type ToolContext = {
  deps: ToolDeps;
  country: CountryCode;
  defaultPassengers: number;
  priority: string;
  savedPlaces: SavedPlace[];
  now: Date;
  state: ToolState;
  emit: (event: AssistantEvent) => void;
  replyLanguage?: WeatherCard["language"];
  signal?: AbortSignal;
};

/** `stop` always ends the turn. `standaloneReply` ends a single-tool lookup. */
export type ToolOutcome = { content: string; stop?: { reply: string }; standaloneReply?: string };

const SHOWN_RIDES = 3;

export const TOOL_DEFINITIONS: OllamaTool[] = [
  {
    type: "function",
    function: {
      name: "plan_trip",
      description: "Plan or price a new car itinerary in the planner country. Use the user's place names. Records the search in History.",
      parameters: {
        ...PLAN_PARAMETERS,
        properties: {
          ...PLAN_PARAMETERS.properties,
          presentation: { type: "string", enum: ["overview", "answer"], description: "Overview for a simple trip preview. Answer for advice or multiple tasks." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "show_route_on_map",
      description: "Open an existing trip on the planner map.",
      parameters: {
        type: "object",
        properties: { route_number: { type: "integer", minimum: 1, description: "Requested alternative. Omit to open the current route." } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_fares",
      description: "Show ride options for another route of the trip already planned, or reorder its rides. Only after plan_trip.",
      parameters: {
        type: "object",
        properties: {
          route_number: { type: "integer", minimum: 1, description: "Route number as listed (1 is the suggested route)." },
          preference: { type: "string", enum: PREFERENCES },
        },
        required: ["route_number"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "compare_trip",
      description: "Compare or recommend routes and rides for the current trip by fare, comfort, time, distance, or user priority.",
      parameters: { type: "object", properties: { decision: DECISION_PARAM } },
    },
  },
  ...INFORMATION_TOOLS,
  ASK_QUESTION_TOOL,
];

const shortName = (label: string) => label.split(",")[0]?.trim() || label;

const REMEMBERED_PLACES = 20;

/**
 * Keeps a resolved place for the rest of the chat, under what the user typed
 * and under the name the card showed. A follow-up ("make it 4 people") makes
 * the model plan again with those names; without this they were searched
 * again and could come back as a question the user had already answered.
 * The newest REMEMBERED_PLACES are kept, matching the request bound.
 */
function remember(state: ToolState, query: string, place: ResolvedPlace) {
  const keys = new Set([normalizePlaceQuery(query), normalizePlaceQuery(shortName(place.label))]);
  const entries = Object.entries(state.resolvedPlaces).filter(([key]) => !keys.has(key));
  for (const key of keys) entries.push([key, place]);
  state.resolvedPlaces = Object.fromEntries(entries.slice(-REMEMBERED_PLACES));
}

const toPlace = (value: { label: string; lat: number; lng: number }): ResolvedPlace => ({
  label: value.label,
  lat: value.lat,
  lng: value.lng,
});

function json(value: unknown) {
  return JSON.stringify(value);
}

function errorOutcome(message: string): ToolOutcome {
  return { content: json({ status: "error", message }) };
}

function finished(message: string): ToolOutcome {
  return { content: "", stop: { reply: message } };
}

/** "2026-11-17T09:00" → "Tue 17 Nov, 9:00 am", read as the wall-clock time it is. */
function formatLeaveAt(leaveAt: string) {
  if (!LOCAL_TIME.test(leaveAt)) return null;
  const [date, time] = leaveAt.split("T");
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);

  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day, hour, minute)));
}

// ── Fares → card rows ──

function orderRides(options: FareOption[], preference: RidePreference) {
  const compare: Record<RidePreference, (a: FareOption, b: FareOption) => number> = {
    best: (a, b) => (a.ranking?.rank ?? Infinity) - (b.ranking?.rank ?? Infinity) || a.fare.mid - b.fare.mid,
    cheapest: (a, b) => a.fare.mid - b.fare.mid,
    comfort: (a, b) => b.comfortScore - a.comfortScore || a.fare.mid - b.fare.mid,
    seats: (a, b) => b.maxPassengers - a.maxPassengers || a.fare.mid - b.fare.mid,
  };
  return [...options].sort(compare[preference]);
}

export function buildRides(body: FaresBody, country: CountryCode, passengers: number, preference: RidePreference) {
  const results = Array.isArray(body.results) ? body.results : [];
  const available = results.filter((option) => option.eligible && !option.weatherBlocked);
  const unavailable = results.filter((option) => !option.eligible || option.weatherBlocked);
  // The same rules as the fares page: a tiny difference isn't a win.
  const costLeads = findLowest(available.map((option) => option.fare.mid));
  const comfortLeads = findMostComfortable(available.map((option) => option.comfortScore));
  const ordered = orderRides(available, preference);

  const rides: RideSummary[] = ordered.slice(0, SHOWN_RIDES).map((option) => {
    const tags: string[] = [];
    const index = available.indexOf(option);
    if (available.length > 1 && option.ranking?.closeCall) tags.push("Close call for best overall");
    else if (available.length > 1 && option.ranking?.rank === 1) tags.push("Best overall");
    if (costLeads[index] === "clear") tags.push("Cheapest");
    else if (costLeads[index] === "among") tags.push("Among the cheapest");
    if (comfortLeads[index] === "clear") tags.push("Highest comfort rating");
    else if (comfortLeads[index] === "among") tags.push("Joint-highest comfort rating");

    return {
      provider: option.provider,
      vehicleType: option.vehicleType,
      displayName: option.displayName,
      fareText: formatFare(option.fare.low, option.fare.high, country),
      sourceLabel: getFareSourceLabel(option.fareSource),
      comfortScore: option.comfortScore,
      maxPassengers: option.maxPassengers,
      tags,
    };
  });

  const notes: string[] = [];
  const band = body.weather?.severityBand;
  if (band === "moderate" || band === "severe") {
    notes.push(`${band === "severe" ? "Severe" : "Moderate"} weather${body.weather?.kind === "forecast" ? " forecast" : ""}: some rides may be held back or cost more.`);
  }
  if (body.trafficUnavailable) notes.push("No live traffic here; times are estimates.");
  notes.push("Fares are estimates, not quotes.");

  return {
    rides,
    totalAvailable: available.length,
    unavailable: unavailable.slice(0, 4).map((option) => ({
      displayName: option.displayName,
      reason: describeUnavailable(option, passengers),
    })),
    notes,
  };
}

function firstError(body: unknown, fallback: string) {
  const value = body as { errors?: Record<string, unknown>; message?: unknown } | null;
  const errors = value?.errors ? Object.values(value.errors).flat().filter((e) => typeof e === "string") : [];
  return (errors[0] as string | undefined) ?? (typeof value?.message === "string" ? value.message : fallback);
}

/** The short version the model talks about. The card carries the rest. */
function summarize(card: TripCard, totalAvailable: number, savedPlaces: SavedPlace[]) {
  const placeName = (label: string) => modelPlaceName(label, savedPlaces);
  return json({
    status: "ok",
    from: placeName(card.origin.label),
    to: placeName(card.destination.label),
    stops: card.stops.map((stop) => placeName(stop.label)),
    passengers: card.passengers,
    departure: card.departureLabel ?? "now",
    shown_route: card.routes.findIndex((route) => route.id === card.routeId) + 1,
    routes: card.comparison ? undefined : card.routes.map((route, index) => ({ route: index + 1, km: route.distanceKm, min: route.durationMin })),
    rides_shown_in_card: card.rides.map((ride) => ({ name: ride.displayName, fare: ride.fareText, comfort: ride.comfortScore, seats: ride.maxPassengers, tags: ride.tags })),
    comparison: card.comparison,
    rides_available: totalAvailable,
    fares_unavailable: card.faresUnavailable || undefined,
    unavailable: card.unavailable.map((item) => item.displayName),
    guessed_places: card.guessedPlaces.map((guess) => ({ asked: guess.query, used: placeName(guess.chosen.label) })),
  });
}

function showTrip(
  context: ToolContext,
  trip: CurrentTrip,
  guessedPlaces: TripCard["guessedPlaces"],
  body: FaresBody | null,
  comparison?: TripComparison,
): ToolOutcome {
  const country = body?.country ?? context.country;
  const built = buildRides(body ?? {}, country, trip.passengers, trip.preference);
  const card: TripCard = {
    kind: "trip",
    tripHistoryId: trip.tripHistoryId,
    routeId: trip.routeId,
    routes: trip.routes,
    origin: trip.origin,
    destination: trip.destination,
    stops: trip.stops,
    passengers: trip.passengers,
    departureLabel: trip.leaveAt === "now" ? null : formatLeaveAt(trip.leaveAt),
    leaveAt: trip.leaveAt,
    preference: trip.preference,
    rides: built.rides,
    unavailable: built.unavailable,
    notes: built.notes,
    ...(comparison ? { comparison } : {}),
    ...(body === null ? { faresUnavailable: true } : {}),
    guessedPlaces,
  };

  context.state.currentTrip = trip;
  context.emit({ type: "card", card });
  return { content: summarize(card, built.totalAvailable, context.savedPlaces) };
}

function readFares(response: EndpointResult): FaresBody | null {
  const body = response.body as FaresBody | null;
  return response.status === 200 && body?.success !== false && Array.isArray(body?.results) ? body : null;
}

function routeFor(trip: CurrentTrip, number: unknown) {
  if (number == null) return trip.routes.find((route) => route.id === trip.routeId);
  const index = Number(number);
  return Number.isInteger(index) ? trip.routes[index - 1] : undefined;
}

function showRouteOnMap(context: ToolContext, number?: unknown): ToolOutcome {
  const trip = context.state.currentTrip;
  if (!trip) return finished("Tell me where the trip starts and ends so I can show it on the map.");
  const route = routeFor(trip, number);
  if (!route) return finished(`Choose a route from 1 to ${trip.routes.length}.`);

  context.state.currentTrip = { ...trip, routeId: route.id };
  context.emit({ type: "open-map", tripHistoryId: trip.tripHistoryId, routeId: route.id });
  return finished(`I opened route ${trip.routes.indexOf(route) + 1} on the planner map.`);
}

const savePlanCommand = /^(?:yes[,\s]+)?(?:(?:can|could|would) you )?(?:please )?(?:confirm|save)(?:\s+(.+))?$/i;
const currentTripWords = /^(?:(?:this|the|my|that|current|selected) )?(?:trip|plan|ride)$|^it$/i;
const rideKey = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

async function saveTripPlan(context: ToolContext, target: string): Promise<ToolOutcome> {
  const trip = context.state.currentTrip;
  if (!trip) return finished("Tell me where the trip starts and ends first.");

  const routeNumber = target.match(/(?:^|\s)route\s+(\d+)$/i)?.[1];
  const route = routeFor(trip, routeNumber);
  if (!route) return finished(`Choose a route from 1 to ${trip.routes.length}.`);
  const rideName = target
    .replace(/(?:^|\s+(?:on|for)\s+)route\s+\d+$/i, "")
    .replace(/^(?:(?:(?:this|the|my|that) )?(?:trip|plan|ride) |it )?(?:with|using)\s+/i, "")
    .trim();
  const explicitRide = rideName && !currentTripWords.test(rideName);

  context.emit({ type: "status", text: "Checking available rides…" });
  const response = await context.deps.getFares(trip.tripHistoryId, route.id);
  if (context.signal?.aborted) throw new AssistantStopped();
  const fares = readFares(response);
  if (!fares) return finished(firstError(response.body, "I couldn't check rides for this route."));
  const available = orderRides((fares.results ?? []).filter((ride) =>
    ride.eligible && !ride.weatherBlocked && ride.maxPassengers >= trip.passengers,
  ), trip.preference);
  if (!available.length) return finished("There are no available rides for this route.");

  const requestedKey = rideKey(rideName);
  const matches = explicitRide ? available.filter((ride) => rideKey(ride.displayName) === requestedKey) : available;
  if (matches.length !== 1) {
    const number = trip.routes.indexOf(route) + 1;
    const options = available.map((ride) => `Save ${ride.displayName} on route ${number}`);
    const question = matches.length ? "Which ride should I save with this plan?" : "That ride is unavailable on this route. Which ride should I save?";
    return askQuestion(context, question, options) ?? finished(`${question} You can say “${options[0]}”.`);
  }

  const [ride] = matches;
  context.emit({ type: "status", text: "Saving your plan…" });
  const saved = await context.deps.savePlan({ tripHistoryId: trip.tripHistoryId, routeId: route.id, provider: ride.provider, vehicleType: ride.vehicleType });
  if (saved.status !== 200 || (saved.body as { success?: boolean } | null)?.success !== true) {
    return finished(firstError(saved.body, "I couldn't save this plan."));
  }

  context.state.currentTrip = { ...trip, routeId: route.id };
  context.emit({ type: "card", card: { kind: "saved-plan", tripHistoryId: trip.tripHistoryId } });
  return finished(`I saved your plan with ${ride.displayName}.`);
}

/** A direct user request can open the map or save a plan without asking the model to act. */
export async function runTripAction(message: string, context: ToolContext): Promise<ToolOutcome | null> {
  const command = message.trim().replace(/[.!?]+$/, "");
  const show = command.match(/^(?:(?:can|could|would) you )?(?:please )?(?:show|open|display|plot)(?: me)?(?: (?:it|(?:(?:this|the|my|current|selected) )?(?:route|trip)(?: (\d+))?))? (?:on|in) (?:the )?map$/i);
  if (show) return showRouteOnMap(context, show[1]);

  const save = command.match(savePlanCommand);
  const target = save?.[1]?.trim() ?? "";
  if (save && (context.state.currentTrip || !target || currentTripWords.test(target))) return saveTripPlan(context, target);
  return null;
}

async function priceTrip(context: ToolContext, trip: CurrentTrip, guessedPlaces: TripCard["guessedPlaces"], showRouteWithoutFares = false): Promise<ToolOutcome> {
  if (context.signal?.aborted) throw new AssistantStopped();
  context.emit({ type: "status", text: "Pricing rides…" });
  const response = await context.deps.getFares(trip.tripHistoryId, trip.routeId);
  if (context.signal?.aborted) throw new AssistantStopped();
  const body = readFares(response);
  return body || showRouteWithoutFares
    ? showTrip(context, trip, guessedPlaces, body)
    : errorOutcome(firstError(response.body, "Fares could not be loaded for this trip."));
}

async function compareTrip(context: ToolContext, trip: CurrentTrip, decision: TripDecision, guessedPlaces: TripCard["guessedPlaces"] = []) {
  if (context.signal?.aborted) throw new AssistantStopped();
  context.state.currentTrip = trip;
  context.emit({ type: "status", text: "Comparing routes and rides…" });
  const responses = await Promise.allSettled(trip.routes.map(({ id }) => context.deps.getFares(trip.tripHistoryId, id)));
  if (context.signal?.aborted) throw new AssistantStopped();
  const fares = responses.map((response) => response.status === "fulfilled" ? readFares(response.value) : null);
  const country = fares.find((fare) => fare?.country)?.country ?? context.country;
  const { comparison, preferredRouteNumber, rideSort } = compareTripRoutes(trip.routes, fares, country, decision, context.priority);
  const currentIndex = trip.routes.findIndex((route) => route.id === trip.routeId);
  const selectedIndex = preferredRouteNumber ? preferredRouteNumber - 1 : Math.max(0, currentIndex);
  return showTrip(context, {
    ...trip,
    routeId: trip.routes[selectedIndex].id,
    preference: rideSort ?? trip.preference,
  }, guessedPlaces, fares[selectedIndex], comparison);
}

const plannerOpenedReply = (language: ToolContext["replyLanguage"]) =>
  language === "bn" ? "প্ল্যানারে যাত্রার পথ দেখিয়েছি।" : "I opened the route in the planner.";

async function planTrip(plan: PlanArgs, context: ToolContext, overview = false): Promise<ToolOutcome> {
  const area = COUNTRY_CONFIG[context.country].serviceAreaName;

  context.emit({ type: "status", text: "Finding places…" });

  const wanted: { role: "origin" | "destination" | "stop"; query: string }[] = [
    { role: "origin", query: plan.origin },
    ...plan.stops.map((query) => ({ role: "stop" as const, query })),
    { role: "destination", query: plan.destination },
  ];
  const resolved: ResolvedPlace[] = [];
  const guessedPlaces: TripCard["guessedPlaces"] = [];

  // Look every place up first, together, so each can then be decided with the
  // trip's other places as its neighbourhood. lib/nominatim spaces the searches.
  if (context.signal?.aborted) throw new AssistantStopped();
  const lookups = await Promise.all(wanted.map(({ query }) => lookupPlace(query, {
    resolvedPlaces: context.state.resolvedPlaces,
    savedPlaces: context.savedPlaces,
    search: context.deps.searchPlaces,
  })));
  if (context.signal?.aborted) throw new AssistantStopped();
  const failed = lookups.find((looked) => looked.status === "error");
  if (failed) return errorOutcome(failed.message);
  const tripPoints = context.state.currentTrip
    ? [context.state.currentTrip.origin, ...context.state.currentTrip.stops, context.state.currentTrip.destination]
    : [];

  for (const [index, { role, query }] of wanted.entries()) {
    const looked = lookups[index];
    const near = [
      ...tripPoints,
      ...lookups.flatMap((other, otherIndex) =>
        otherIndex === index ? [] : other.status === "known" ? [other.place] : other.status === "results" ? other.results.slice(0, 4) : []),
    ];
    const result: PlaceResolution = looked.status === "known"
      ? { status: "ok", place: looked.place, alternatives: [], guessed: false }
      : looked.status === "results"
        ? decidePlace(query, looked.results, near)
        : { status: "error", message: looked.message };

    if (result.status === "error") return errorOutcome(result.message);
    if (result.status === "none") return errorOutcome(`No place called "${query}" was found in ${area}.`);
    if (result.status === "choice") {
      const question = `Which "${query}" do you mean?`;
      context.emit({ type: "card", card: { kind: "place-choice", question, role, query, options: result.options, plan } });
      return {
        content: json({ status: "needs_user_choice", place: query }),
        stop: { reply: question },
      };
    }
    if (result.guessed) guessedPlaces.push({ query, chosen: result.place, alternatives: result.alternatives });
    resolved.push(result.place);
    remember(context.state, query, result.place);
  }

  const origin = resolved[0];
  const destination = resolved[resolved.length - 1];
  const stops = resolved.slice(1, -1);
  const passengers = plan.passengers ?? context.defaultPassengers;

  context.emit({ type: "status", text: "Planning routes…" });
  if (context.signal?.aborted) throw new AssistantStopped();
  const routed = await context.deps.planRoutes({
    origin: toPlace(origin),
    destination: toPlace(destination),
    stops: stops.map((stop) => ({ ...toPlace(stop), dwellMinutes: DEFAULT_STOP_DWELL_MINUTES })),
    passengerCount: passengers,
    departureMode: plan.leaveAt === "now" ? "now" : "scheduled",
    scheduledLocal: plan.leaveAt === "now" ? null : plan.leaveAt,
  });
  const data = (routed.body as { data?: { routes?: Array<TripRouteSummary & Record<string, unknown>>; tripHistoryId?: string | null } } | null)?.data;

  if (routed.status !== 200 || !data?.routes?.length) {
    return errorOutcome(firstError(routed.body, "No route could be found for this trip."));
  }
  if (!data.tripHistoryId) {
    return errorOutcome("The trip could not be saved to history, so its fares cannot be priced.");
  }

  const routes: TripRouteSummary[] = data.routes.map((route) => ({
    id: String(route.id),
    rank: Number(route.rank),
    distanceKm: Number(route.distanceKm),
    durationMin: Number(route.durationMin),
  }));

  const trip: CurrentTrip = {
    tripHistoryId: data.tripHistoryId,
    routeId: routes[0].id,
    routes,
    origin,
    destination,
    stops,
    passengers,
    leaveAt: plan.leaveAt,
    preference: plan.preference,
  };
  const priced = plan.decision
    ? await compareTrip(context, trip, plan.decision, guessedPlaces)
    : await priceTrip(context, trip, guessedPlaces, true);
  const routeId = context.state.currentTrip?.routeId ?? trip.routeId;
  context.emit({ type: "open-map", tripHistoryId: trip.tripHistoryId, routeId });
  return overview && !plan.decision ? { ...priced, standaloneReply: plannerOpenedReply(context.replyLanguage) } : priced;
}

export async function resumeTripPlan(
  plan: PlanArgs,
  choice: { role: "origin" | "destination" | "stop"; query: string; place?: ResolvedPlace; answer?: string },
  context: ToolContext,
) {
  const key = normalizePlaceQuery(choice.query);
  if (choice.place) remember(context.state, choice.query, choice.place);
  const answer = choice.answer;
  const updated = !answer ? plan : choice.role === "stop"
    ? { ...plan, stops: plan.stops.map((stop) => normalizePlaceQuery(stop) === key ? answer : stop) }
    : { ...plan, [choice.role]: answer };
  const outcome = await planTrip(updated, context);
  if (outcome.stop) return outcome.stop.reply;
  const { message } = JSON.parse(outcome.content);
  if (typeof message === "string") return message;
  return plannerOpenedReply(context.replyLanguage);
}

async function getFares(args: Record<string, unknown> | null, context: ToolContext): Promise<ToolOutcome> {
  const trip = context.state.currentTrip;
  if (!trip) return errorOutcome("No trip has been planned yet. Call plan_trip first.");

  const number = Number(args?.route_number);
  const route = Number.isInteger(number) ? trip.routes[number - 1] : undefined;
  if (!route) return errorOutcome(`This trip has ${trip.routes.length} route${trip.routes.length === 1 ? "" : "s"}.`);

  return priceTrip(context, {
    ...trip,
    routeId: route.id,
    preference: args?.preference === undefined ? trip.preference : readPreference(args.preference),
  }, []);
}

export async function runTool(call: ToolCall, context: ToolContext): Promise<ToolOutcome> {
  if (call.name === ASK_QUESTION_TOOL.function.name) {
    if (call.arguments?.place_area !== undefined) {
      return await askPlaceQuestion(context, call.arguments)
        ?? errorOutcome("Provide the question, named area, and trip location role in ask_question.");
    }
    return askQuestion(context, call.arguments?.question, call.arguments?.options)
      ?? errorOutcome("Provide one short question with at least two distinct answers, or ask the user to type the missing detail.");
  }
  if (call.name === "plan_trip") {
    const plan = validatePlanArgs(call.arguments);
    return plan.ok ? planTrip(plan.value, context, call.arguments?.presentation === "overview") : errorOutcome(plan.message);
  }
  if (call.name === "show_route_on_map") return showRouteOnMap(context, call.arguments?.route_number);
  if (call.name === "get_fares") return getFares(call.arguments, context);
  if (call.name === "compare_trip") {
    const trip = context.state.currentTrip;
    if (!trip) return errorOutcome("There is no trip to compare yet. Ask for an origin and destination.");
    const goal = call.arguments?.decision ?? "overview";
    const decision = TRIP_DECISIONS.find((value) => value === goal);
    return decision ? compareTrip(context, trip, decision) : errorOutcome("Choose a valid trip decision goal.");
  }
  return await runInformationTool(call, context) ?? errorOutcome(`Unknown tool "${call.name}".`);
}

export { normalizePlaceQuery };

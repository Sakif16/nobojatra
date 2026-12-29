import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { load, root } from "./support/load.mjs";
import { assistantStore } from "./support/assistant-store.mjs";

// No test here talks to Ollama, OpenStreetMap or the database.

class FakeBudgetError extends Error {}
const budget = (spend = async () => {}) => ({
  "@/lib/provider-budget": {
    spendProviderBudget: spend,
    ProviderBudgetError: FakeBudgetError,
    budgetReachedMessage: (feature) => `The demo has reached today's limit for ${feature}.`,
  },
});

const ollama = (mocks = {}) => load("lib/assistant/ollama.ts", { ...budget(), ...mocks });

// ── Ollama client ──

test("tool calls are read whatever shape the model sends them in", () => {
  const { parseToolCalls } = ollama();
  const call = { function: { name: "plan_trip", arguments: { origin: "A", destination: "B" } } };

  assert.deepEqual(parseToolCalls([call]), [{ name: "plan_trip", arguments: { origin: "A", destination: "B" } }]);
  // ollama/ollama#18506: the list arrives as a JSON string.
  assert.deepEqual(parseToolCalls(JSON.stringify([call])), [{ name: "plan_trip", arguments: { origin: "A", destination: "B" } }]);
  // Arguments as a string are read too; broken ones become null, not a throw.
  assert.deepEqual(parseToolCalls([{ function: { name: "get_fares", arguments: "{\"route_number\":2}" } }]), [{ name: "get_fares", arguments: { route_number: 2 } }]);
  assert.deepEqual(parseToolCalls([{ function: { name: "get_fares", arguments: "{not json" } }]), [{ name: "get_fares", arguments: null }]);
  for (const garbage of [undefined, null, "", "nonsense", 42, {}, [{}], [{ function: { arguments: {} } }]]) {
    assert.deepEqual(parseToolCalls(garbage), []);
  }
});

test("the client sends the configured model, no reasoning, and capped output", async () => {
  const { ollamaChat, getOllamaConfig } = ollama();
  assert.equal(getOllamaConfig({ OLLAMA_BASE_URL: "https://ollama.com/api/" }).url, "https://ollama.com/api/chat");
  assert.equal(getOllamaConfig({ OLLAMA_BASE_URL: "https://ollama.com" }).url, "https://ollama.com/api/chat");
  assert.equal(getOllamaConfig({}).model, "glm-5.3-flash");

  let sent;
  const result = await ollamaChat(
    { messages: [{ role: "user", content: "hi" }], tools: [] },
    {
      env: { OLLAMA_API_KEY: "key", OLLAMA_CHAT_MODEL: "glm-5.3-flash" },
      fetch: async (url, init) => {
        sent = { url, init, body: JSON.parse(init.body) };
        return new Response(JSON.stringify({ message: { content: "Hello", tool_calls: [] }, prompt_eval_count: 120, eval_count: 9 }));
      },
    },
  );

  assert.equal(sent.url, "https://ollama.com/api/chat");
  assert.equal(sent.init.headers.Authorization, "Bearer key");
  assert.equal(sent.body.model, "glm-5.3-flash");
  assert.equal(sent.body.think, false);
  assert.equal(sent.body.stream, false);
  assert.equal(sent.body.options.num_predict, 600);
  assert.deepEqual(result, { content: "Hello", toolCalls: [], usage: { input: 120, output: 9 } });
});

test("model failures become messages a user can read", async () => {
  const { ollamaChat, AssistantError } = ollama();
  const input = { messages: [], tools: [] };
  const env = { OLLAMA_API_KEY: "key" };
  const failing = async (deps) => {
    try {
      await ollamaChat(input, { env, ...deps });
      return null;
    } catch (error) {
      assert.ok(error instanceof AssistantError);
      return error;
    }
  };

  assert.equal((await failing({ env: {} })).status, 503);
  assert.match((await failing({ fetch: async () => new Response("", { status: 401 }) })).userMessage, /not set up correctly/);
  const busy = await failing({ fetch: async () => new Response("", { status: 429 }) });
  assert.equal(busy.status, 429);
  assert.match(busy.userMessage, /try again in a minute/);
  const monthlyLimit = await failing({
    fetch: async () => Response.json({ error: "You have reached your monthly usage limit. Add credits to continue." }, { status: 429 }),
  });
  assert.equal(monthlyLimit.status, 429);
  assert.equal(monthlyLimit.userMessage, "The trip assistant has reached its monthly AI usage limit. Please try again once credits are available.");
  assert.match((await failing({ fetch: async () => new Response("", { status: 500 }) })).userMessage, /unavailable/);
  assert.match((await failing({ fetch: async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); } })).userMessage, /took too long/);
  assert.match((await failing({ fetch: async () => new Response("not json") })).userMessage, /could not be read/);

  // The daily budget is checked before any request is made.
  let requested = false;
  const spent = await failing({ spend: async () => { throw new FakeBudgetError("spent"); }, fetch: async () => { requested = true; } });
  assert.equal(spent.status, 429);
  assert.match(spent.userMessage, /today's limit for the trip assistant/);
  assert.equal(requested, false);
});

// ── Place resolution ──

/** Both steps for one place on its own, as a trip takes them for each of its places. */
async function resolvePlace(query, options) {
  const { decidePlace, lookupPlace } = load("lib/assistant/places.ts");
  const looked = await lookupPlace(query, options);
  if (looked.status === "known") return { status: "ok", place: looked.place, alternatives: [], guessed: false };
  return looked.status === "error" ? looked : decidePlace(query, looked.results, options.near);
}

test("places come from chosen chips, then saved places, then search", async () => {
  const searches = [];
  const search = (results) => async (query) => { searches.push(query); return { ok: true, results }; };
  const dhanmondi = { label: "Dhanmondi, Dhaka", lat: 23.74, lng: 90.37 };
  const work = { label: "Gulshan Avenue, Dhaka", lat: 23.79, lng: 90.41 };

  assert.deepEqual(
    await resolvePlace("  Dhanmondi ", { resolvedPlaces: { dhanmondi }, search: search([]) }),
    { status: "ok", place: dhanmondi, alternatives: [], guessed: false },
  );
  // "my office" finds the saved place labelled "Work" without a search.
  assert.equal((await resolvePlace("my office", { savedPlaces: [{ label: "Work", place: work }], search: search([]) })).place, work);
  assert.equal(searches.length, 0);

  const clear = await resolvePlace("Gulshan", { search: search([{ ...work, importance: 0.6 }, { label: "Gulshan Lake", lat: 23.8, lng: 90.42, importance: 0.3 }]) });
  assert.equal(clear.status, "ok");
  assert.equal(clear.guessed, true);
  assert.equal(clear.alternatives.length, 1);

  const close = await resolvePlace("Kings Cross", { search: search([
    { label: "Kings Cross, Haddenham", lat: 51.7, lng: -0.9, importance: 0.41 },
    { label: "King's Cross, London", lat: 51.53, lng: -0.12, importance: 0.38 },
  ]) });
  assert.equal(close.status, "choice");
  assert.equal(close.options.length, 2);

  // An area among shops and lakes with close scores: the area is meant.
  const area = await resolvePlace("Dhanmondi", { search: search([
    { label: "gp center, dhanmondi", lat: 23.74, lng: 90.37, importance: 0.2, type: "commercial" },
    { label: "ধানমন্ডি, ঢাকা", lat: 23.746, lng: 90.374, importance: 0.19, type: "suburb" },
    { label: "Dhanmondi Lake", lat: 23.745, lng: 90.376, importance: 0.18, type: "water" },
  ]) });
  assert.equal(area.status, "ok");
  assert.equal(area.place.label, "ধানমন্ডি, ঢাকা");
  assert.equal(area.alternatives.length, 2);

  // A result named exactly as typed wins over a close one ("West Dhanmondi").
  const named = await resolvePlace("ধানমন্ডি", { search: search([
    { label: "ধানমন্ডি, ঢাকা", lat: 23.746, lng: 90.374, importance: 0.3, type: "suburb" },
    { label: "পশ্চিম ধানমন্ডি, ঢাকা", lat: 23.75, lng: 90.36, importance: 0.29, type: "neighbourhood" },
  ]) });
  assert.equal(named.status, "ok");
  assert.equal(named.place.label, "ধানমন্ডি, ঢাকা");

  // A station and the shops inside it are one place to drive to.
  const station = await resolvePlace("Waterloo station", { search: search([
    { label: "Pret A Manger, Waterloo Station", lat: 51.5031, lng: -0.1132, importance: 0.2 },
    { label: "Waterloo Station, The Balcony", lat: 51.5033, lng: -0.1128, importance: 0.19 },
    { label: "Whistlestop, Station Approach Road", lat: 51.5029, lng: -0.1135, importance: 0.19 },
  ]) });
  assert.equal(station.status, "ok");

  // The same label twice is offered once.
  const twice = await resolvePlace("New Market", { search: search([
    { label: "New Market, Mirpur Road", lat: 23.733, lng: 90.384, importance: 0.3 },
    { label: "New Market, Mirpur Road", lat: 23.734, lng: 90.385, importance: 0.3 },
    { label: "New Market, Keraniganj", lat: 23.7, lng: 90.4, importance: 0.29 },
  ]) });
  assert.deepEqual(twice.options.map((option) => option.label), ["New Market, Mirpur Road", "New Market, Keraniganj"]);

  assert.deepEqual(await resolvePlace("Nowhere", { search: search([]) }), { status: "none" });
  assert.deepEqual(await resolvePlace("x", { search: async () => ({ ok: false, message: "Too many place searches." }) }), { status: "error", message: "Too many place searches." });
});

// ── Tools ──

const ROUTES = [
  { id: "route-1", rank: 1, distanceKm: 8.7, durationMin: 9, coords: [], legs: [] },
  { id: "route-2", rank: 2, distanceKm: 9.3, durationMin: 10, coords: [], legs: [] },
];
const option = (displayName, mid, overrides = {}) => ({
  provider: displayName.toLowerCase(), vehicleType: "car", displayName, maxPassengers: 4, comfortScore: 3, eligible: true,
  fare: { low: mid - 10, mid, high: mid + 10 }, fareSource: "rate_card", ranking: null, ...overrides,
});
const FARES = {
  success: true,
  country: "BD",
  trafficUnavailable: true,
  weather: { severityBand: "low", kind: "current" },
  results: [
    option("Bike", 100, { comfortScore: 2, maxPassengers: 1, ranking: { rank: 3 } }),
    option("Go", 200, { comfortScore: 4, ranking: { rank: 2 } }),
    option("Premier", 350, { comfortScore: 5, ranking: { rank: 1 } }),
    option("XL", 400, { comfortScore: 4, maxPassengers: 8, ranking: { rank: 4 } }),
    option("Tiny", 90, { eligible: false, maxPassengers: 1 }),
  ],
};

function toolContext({ search, planRoutes, getFares, information } = {}) {
  const events = [];
  const calls = { plan: [], fares: [] };
  const context = {
    country: "BD",
    defaultPassengers: 2,
    priority: "time",
    now: new Date("2026-11-16T10:00:00Z"),
    savedPlaces: [{ label: "Home", place: { label: "Home address, Dhaka", lat: 23.75, lng: 90.38 } }],
    state: { resolvedPlaces: {}, currentTrip: null },
    emit: (event) => events.push(event),
    deps: {
      searchPlaces: search ?? (async (query) => ({ ok: true, results: [{ label: `${query}, Dhaka`, lat: 23.79, lng: 90.41, importance: 0.5 }] })),
      planRoutes: async (payload) => { calls.plan.push(payload); return planRoutes ? planRoutes(payload) : { status: 200, body: { success: true, data: { routes: ROUTES, tripHistoryId: "trip-1" } } }; },
      getFares: async (tripHistoryId, routeId) => { calls.fares.push([tripHistoryId, routeId]); return getFares ? getFares(tripHistoryId, routeId) : { status: 200, body: FARES }; },
      information,
    },
  };
  return { context, events, calls };
}

const tools = () => load("lib/assistant/tools.ts");

test("plan_trip plans, prices, and shows the result as a card", async () => {
  const { runTool } = tools();
  const { context, events, calls } = toolContext();

  const outcome = await runTool({ name: "plan_trip", arguments: { origin: "home", destination: "Gulshan", preference: "cheapest" } }, context);

  // "home" was a saved place; the default passenger count applied; leaving now.
  assert.deepEqual(calls.plan[0].origin, { label: "Home address, Dhaka", lat: 23.75, lng: 90.38 });
  assert.equal(calls.plan[0].passengerCount, 2);
  assert.equal(calls.plan[0].departureMode, "now");
  assert.deepEqual(calls.fares, [["trip-1", "route-1"]]);
  assert.deepEqual(events.find(({ type }) => type === "open-map"), { type: "open-map", tripHistoryId: "trip-1", routeId: "route-1" });

  const card = events.find((event) => event.type === "card").card;
  assert.equal(card.kind, "trip");
  assert.deepEqual(card.rides.map((ride) => ride.displayName), ["Bike", "Go", "Premier"]);
  assert.deepEqual(card.rides[0].tags, ["Cheapest"]);
  assert.deepEqual(card.rides[2].tags, ["Best overall", "Highest comfort rating"]);
  assert.equal(card.rides[0].fareText, "৳90–110");
  assert.equal(card.rides[0].sourceLabel, "Rate-card estimate");
  assert.equal(card.unavailable[0].displayName, "Tiny");
  assert.ok(card.notes.includes("Fares are estimates, not quotes."));
  assert.equal(context.state.currentTrip.tripHistoryId, "trip-1");

  // The model gets a short summary, not the whole fare table.
  const summary = JSON.parse(outcome.content);
  assert.equal(summary.status, "ok");
  assert.equal(summary.rides_available, 4);
  assert.equal(summary.rides_shown_in_card.length, 3);
  assert.equal(outcome.stop, undefined);
});

test("a scheduled trip, stops and passengers reach the routes endpoint as the planner sends them", async () => {
  const { runTool } = tools();
  const { context, calls, events } = toolContext();

  await runTool({ name: "plan_trip", arguments: { origin: "Dhanmondi", destination: "Gulshan", stops: ["Mohakhali"], passengers: 3, leave_at: "2026-11-17T09:00" } }, context);

  assert.equal(calls.plan[0].departureMode, "scheduled");
  assert.equal(calls.plan[0].scheduledLocal, "2026-11-17T09:00");
  assert.equal(calls.plan[0].passengerCount, 3);
  assert.equal(calls.plan[0].stops[0].label, "Mohakhali, Dhaka");
  assert.equal(calls.plan[0].stops[0].dwellMinutes, 5);
  assert.equal(events.find((event) => event.type === "card").card.departureLabel, "Tue 17 Nov, 9:00 am");
});

test("an ambiguous place stops the turn and asks the user to pick", async () => {
  const { runTool } = tools();
  const { context, events, calls } = toolContext({
    search: async () => ({ ok: true, results: [
      { label: "Kings Cross, Haddenham", lat: 51.7, lng: -0.9, importance: 0.41 },
      { label: "King's Cross, London", lat: 51.53, lng: -0.12, importance: 0.4 },
    ] }),
  });

  const outcome = await runTool({ name: "plan_trip", arguments: { origin: "Kings Cross", destination: "Waterloo" } }, context);

  assert.match(outcome.stop.reply, /Which "Kings Cross"/);
  assert.equal(events[events.length - 1].card.kind, "place-choice");
  assert.equal(calls.plan.length, 0);
});

test("errors from the app are handed to the model to explain", async () => {
  const { runTool } = tools();

  const invalid = toolContext({ planRoutes: async () => ({ status: 400, body: { success: false, errors: { destination: "Origin and destination cannot be the same." } } }) });
  const result = JSON.parse((await runTool({ name: "plan_trip", arguments: { origin: "A", destination: "A" } }, invalid.context)).content);
  assert.deepEqual(result, { status: "error", message: "Origin and destination cannot be the same." });
  assert.equal(invalid.calls.fares.length, 0);

  const missing = toolContext({ search: async () => ({ ok: true, results: [] }) });
  assert.match(JSON.parse((await runTool({ name: "plan_trip", arguments: { origin: "Atlantis", destination: "Gulshan" } }, missing.context)).content).message, /No place called "Atlantis"/);

  const bad = toolContext();
  for (const args of [null, {}, { origin: "A" }, { origin: "A", destination: "B", passengers: 12 }, { origin: "A", destination: "B", leave_at: "tomorrow" }, { origin: "A", destination: "B", stops: Array(7).fill("x") }]) {
    assert.equal(JSON.parse((await runTool({ name: "plan_trip", arguments: args }, bad.context)).content).status, "error");
  }
  assert.equal(bad.calls.plan.length, 0);
  assert.match(JSON.parse((await runTool({ name: "book_ride", arguments: {} }, bad.context)).content).message, /Unknown tool/);
});

test("a place with a namesake far away is the one near the rest of the trip", async () => {
  const { runTool } = tools();
  const { context, calls } = toolContext({
    search: async (query) => ({ ok: true, results: query === "Banani"
      ? [{ label: "Banani, Sylhet", lat: 24.9, lng: 91.87, importance: 0.5 }, { label: "বনানী, ঢাকা", lat: 23.79, lng: 90.4, importance: 0.3 }]
      : [{ label: `${query}, Dhaka`, lat: 23.75, lng: 90.38, importance: 0.5 }] }),
  });

  await runTool({ name: "plan_trip", arguments: { origin: "Dhanmondi", destination: "Gulshan", stops: ["Banani"] } }, context);
  assert.equal(calls.plan[0].stops[0].label, "বনানী, ঢাকা");

  // On its own, with nothing to be near, the better-known one is kept.
  const alone = await resolvePlace("Banani", { search: async () => ({ ok: true, results: [{ label: "Banani, Sylhet", lat: 24.9, lng: 91.87, importance: 0.5 }, { label: "বনানী, ঢাকা", lat: 23.79, lng: 90.4, importance: 0.3 }] }) });
  assert.equal(alone.place.label, "Banani, Sylhet");
});

test("places found once are not searched again in a follow-up", async () => {
  const { runTool } = tools();
  const searched = [];
  const { context } = toolContext({
    search: async (query) => { searched.push(query); return { ok: true, results: [{ label: `${query === "Dhanmondi" ? "ধানমন্ডি" : query}, Dhaka`, lat: 23.75, lng: 90.37, importance: 0.5 }] }; },
  });

  await runTool({ name: "plan_trip", arguments: { origin: "Dhanmondi", destination: "Gulshan" } }, context);
  // The model plans again with the names the card showed.
  await runTool({ name: "plan_trip", arguments: { origin: "ধানমন্ডি", destination: "Gulshan", passengers: 4 } }, context);

  assert.deepEqual(searched, ["Dhanmondi", "Gulshan"]);
  assert.ok(Object.keys(context.state.resolvedPlaces).length <= 20);
});

test("get_fares switches route on the trip already planned", async () => {
  const { runTool } = tools();
  const { context, calls, events } = toolContext();

  assert.match(JSON.parse((await runTool({ name: "get_fares", arguments: { route_number: 2 } }, context)).content).message, /No trip has been planned/);

  await runTool({ name: "plan_trip", arguments: { origin: "Dhanmondi", destination: "Gulshan" } }, context);
  await runTool({ name: "get_fares", arguments: { route_number: 2, preference: "comfort" } }, context);

  assert.deepEqual(calls.fares[1], ["trip-1", "route-2"]);
  const card = events.filter((event) => event.type === "card").at(-1).card;
  assert.equal(card.routeId, "route-2");
  assert.equal(card.rides[0].displayName, "Premier");
  assert.match(JSON.parse((await runTool({ name: "get_fares", arguments: { route_number: 5 } }, context)).content).message, /has 2 routes/);
});

test("a budget decision checks all routes and puts the eligible lowest-estimate ride first", async () => {
  const { runTool } = tools();
  const { context, calls, events } = toolContext({
    getFares: async (_, route) => ({ status: 200, body: { ...FARES, results: route === "route-1"
      ? [option("Local ride", 140), option("Premium", 250, { comfortScore: 5 })]
      : [option("Bike", 50, { eligible: false }), option("Weather-blocked ride", 74, { weatherBlocked: true }), option("City car", 100)] } }),
  });

  const result = await runTool({ name: "plan_trip", arguments: { origin: "Home", destination: "Gulshan", decision: "budget" } }, context);
  const summary = JSON.parse(result.content);
  assert.deepEqual(calls.fares, [["trip-1", "route-1"], ["trip-1", "route-2"]]);
  assert.equal(calls.plan.length, 1);
  assert.equal(summary.shown_route, 2);
  assert.equal(summary.comparison.budget.name, "City car");
  assert.equal(summary.comparison.budget.fareText, "৳90–110");
  assert.equal(summary.comparison.comfort.name, "Premium");
  assert.equal(summary.comparison.routes[0].lowestFare.name, "Local ride");
  assert.equal(events.find((event) => event.type === "card").card.rides[0].displayName, "City car");
});

test("comparison follow-ups reuse the trip and keep route guidance when some fare checks fail", async () => {
  const { runTool } = tools();
  const { context, calls } = toolContext({
    getFares: async (_, route) => {
      if (route === "route-2") throw new Error("Fare request did not complete");
      return { status: 200, body: FARES };
    },
  });
  assert.match(JSON.parse((await runTool({ name: "compare_trip", arguments: {} }, context)).content).message, /no trip to compare/);
  await runTool({ name: "plan_trip", arguments: { origin: "Dhanmondi", destination: "Gulshan" } }, context);
  const { comparison } = JSON.parse((await runTool({ name: "compare_trip", arguments: { decision: "fastest" } }, context)).content);
  assert.equal(calls.plan.length, 1);
  assert.equal(comparison.pricedRoutes, 1);
  assert.equal(comparison.routes[1].faresChecked, false);
  assert.equal(comparison.timeBasis, "route_estimates");
  assert.deepEqual(comparison.fastest, { routeNumbers: [1], minutes: 9 });
});

test("time and distance decisions stay separate, including dwell time and ties", () => {
  const { compareTripRoutes } = load("lib/assistant/trip-comparison.ts");
  const routes = [ROUTES[0], ROUTES[1], { id: "route-3", rank: 3, durationMin: 10, distanceKm: 8.7 }];
  const fares = [1200, 480, 480].map((seconds, index) => ({
    country: "BD",
    trip: { dwellDurationMin: 5, tollShare: index === 1 ? 0.1 : undefined },
    map: { traffic: { totals: { durationInTrafficSec: seconds } } },
    results: [option(`Car ${index + 1}`, 100 + 2 * index, { comfortScore: 5, ranking: { rank: 1, adjustedDurationMin: index ? 13 + index : 25 } })],
  }));
  const { comparison, preferredRouteNumber } = compareTripRoutes(routes, fares, "BD", "fastest", "cost");
  assert.equal(preferredRouteNumber, 2);
  assert.equal(comparison.timeBasis, "with_traffic");
  assert.deepEqual(comparison.fastest, { routeNumbers: [2, 3], minutes: 13 });
  assert.deepEqual(comparison.shortest, { routeNumbers: [1, 3], km: 8.7 });
  assert.equal(comparison.fastestRide.name, "Car 2");
  assert.equal(comparison.routes[1].includesTolls, true);
  assert.equal(comparison.closeBudgetOptions.length, 2);
  assert.equal(comparison.comfortTied, true);
  assert.equal(compareTripRoutes(routes, fares, "BD", "priority", "cost").preferredRouteNumber, 1);

  const partial = compareTripRoutes(routes, [fares[0], null, fares[2]], "BD", "fastest", "cost");
  assert.deepEqual(partial.comparison.fastest, { routeNumbers: [1], minutes: 9 });
  assert.equal(partial.comparison.fastestRide, null);
});

// ── A whole turn ──

const turnModule = () => load("lib/assistant/turn.ts");
const PROFILE = {
  country: "BD", defaultPassengers: 1, priority: "time",
  savedPlaces: [{ label: "Home", place: { label: "House 9, Road 4, Dhanmondi", lat: 23.75, lng: 90.38 } }],
};

test("a turn runs the tool the model asks for, then replies", async () => {
  const { runAssistantTurn } = turnModule();
  const { context: { deps } } = toolContext();
  const prompts = [];
  const answers = [
    { content: "", toolCalls: [{ name: "plan_trip", arguments: { origin: "home", destination: "Gulshan" } }], usage: { input: 900, output: 30 } },
    { content: "**Route 1** is fastest; Bike is cheapest at ৳90–110.", toolCalls: [], usage: { input: 1500, output: 25 } },
  ];
  const events = [];

  const usage = await runAssistantTurn({
    history: [{ role: "user", content: "home to gulshan" }],
    context: {},
    profile: PROFILE,
    deps,
    chat: async ({ messages, tools }) => { prompts.push({ messages: structuredClone(messages), tools }); return answers.shift(); },
    emit: (event) => events.push(event),
    now: new Date("2026-11-16T10:00:00Z"),
  });

  assert.deepEqual(events.map((event) => event.type), ["status", "status", "status", "status", "card", "open-map", "context", "reply", "suggestions", "context"]);
  assert.equal(events.find((event) => event.type === "reply").text, "Route 1 is fastest; Bike is cheapest at ৳90–110.");
  assert.equal(events.at(-1).context.currentTrip.tripHistoryId, "trip-1");
  assert.deepEqual(usage.usage, { calls: 2, input: 2400, output: 55 });

  // The tool result goes back to the model as a tool message.
  const second = prompts[1].messages;
  assert.equal(second.at(-2).role, "assistant");
  assert.equal(second.at(-1).role, "tool");
  assert.equal(second.at(-1).tool_name, "plan_trip");

  // The prompt names saved places by label only — never their addresses.
  const system = prompts[0].messages[0].content;
  assert.match(system, /"Home"/);
  assert.doesNotMatch(system, /House 9|Road 4/);
  assert.match(system, /Bangladesh/);
  assert.match(system, /2026-11-16 16:00/);
  assert.deepEqual(prompts[0].tools.map((tool) => tool.function.name), [
    "plan_trip", "show_route_on_map", "get_fares", "compare_trip", "get_account", "get_scheduled_trips", "get_weather", "get_traffic", "ask_question",
  ]);
  assert.doesNotMatch(second.at(-1).content, /House 9|Road 4/);
});

test("a standalone trip preview shows the route and fares in one model call", async () => {
  const { runAssistantTurn } = turnModule();
  const { context: { deps } } = toolContext();
  const emitted = [];
  const result = await runAssistantTurn({
    history: [{ role: "user", content: "Plan a trip from home to Gulshan" }],
    context: {}, profile: PROFILE, deps,
    emit: (event) => emitted.push(event),
    chat: async () => ({
      content: "", usage: { input: 900, output: 30 },
      toolCalls: [{ name: "plan_trip", arguments: { origin: "home", destination: "Gulshan", presentation: "overview" } }],
    }),
  });
  assert.equal(result.usage.calls, 1);
  assert.equal(result.reply, "I opened the route in the planner.");
  assert.ok(result.cards.find((card) => card.kind === "trip").rides.length > 0);
  assert.ok(emitted.some((event) => event.type === "open-map"));
});

test("a question offers a bounded set of distinct choices and pauses other requested tools", async () => {
  const { runTool } = tools();
  const { context, calls } = toolContext();
  const invalid = await runTool({ name: "ask_question", arguments: { question: "Where from?", options: ["Home", "home", 42] } }, context);
  assert.equal(JSON.parse(invalid.content).status, "error");
  assert.equal(invalid.stop, undefined);

  const { runAssistantTurn } = turnModule();
  const events = [];
  const result = await runAssistantTurn({
    history: [{ role: "user", content: "Plan a trip to Gulshan" }],
    context: {}, profile: PROFILE, deps: context.deps,
    chat: async () => ({
      content: "", usage: { input: 1, output: 1 },
      toolCalls: [
        { name: "plan_trip", arguments: { origin: "Home", destination: "Gulshan" } },
        { name: "ask_question", arguments: { question: " Where should the trip start? ", options: [" Home   address ", "Home address", "Work", "Station", "Library", "Airport"] } },
      ],
    }),
    emit: (event) => events.push(event),
  });
  assert.deepEqual(calls.plan, []);
  assert.equal(result.usage.calls, 1);
  assert.deepEqual(result.suggestions, []);
  assert.deepEqual(events.find((event) => event.type === "card").card, {
    kind: "question", question: "Where should the trip start?", options: ["Home address", "Work", "Station", "Library"],
  });
  assert.equal(result.reply, "Where should the trip start?");
});

test("a turn stops after four model calls, and a choice ends it without one", async () => {
  const { runAssistantTurn, MAX_MODEL_CALLS } = turnModule();
  const loop = toolContext();
  let calls = 0;
  const events = [];

  await runAssistantTurn({
    history: [{ role: "user", content: "go" }],
    context: {},
    profile: PROFILE,
    deps: loop.context.deps,
    chat: async () => { calls += 1; return { content: "", toolCalls: [{ name: "get_fares", arguments: { route_number: 1 } }], usage: { input: 1, output: 1 } }; },
    emit: (event) => events.push(event),
  });
  assert.equal(calls, MAX_MODEL_CALLS);
  assert.ok(events.some((event) => event.type === "reply"));

  const choice = toolContext({ search: async () => ({ ok: true, results: [
    { label: "A1", lat: 23.7, lng: 90.4, importance: 0.5 }, { label: "A2", lat: 23.71, lng: 90.41, importance: 0.49 },
  ] }) });
  let choiceCalls = 0;
  const choiceEvents = [];
  await runAssistantTurn({
    history: [{ role: "user", content: "A to B" }],
    context: {},
    profile: PROFILE,
    deps: choice.context.deps,
    chat: async () => { choiceCalls += 1; return { content: "", toolCalls: [{ name: "plan_trip", arguments: { origin: "A", destination: "B" } }], usage: { input: 1, output: 1 } }; },
    emit: (event) => choiceEvents.push(event),
  });
  assert.equal(choiceCalls, 1);
  assert.match(choiceEvents.find((event) => event.type === "reply").text, /Which "A"/);
});

test("replies are plain, short, and free of tool-call markup", () => {
  const { cleanReply } = turnModule();
  assert.equal(cleanReply("Uber Go is cheapest at ৳289–353.</arg_value>"), "Uber Go is cheapest at ৳289–353.");
  assert.equal(cleanReply("<think>plan</think>**Route 1** is fastest."), "Route 1 is fastest.");
  assert.equal(
    cleanReply("Route 2 fares:\n- Uber Premier — ৳404–494\n- Uber Go — ৳317–387. Note these are estimates. Route 1 is faster."),
    "Route 2 fares: Uber Premier — ৳404–494 Uber Go — ৳317–387. Note these are estimates.",
  );
  assert.equal(cleanReply("ধানমন্ডি থেকে গুলশান ১২ মিনিট। সবচেয়ে সস্তা উবার গো। আরও কিছু।"), "ধানমন্ডি থেকে গুলশান ১২ মিনিট। সবচেয়ে সস্তা উবার গো।");
  assert.equal(cleanReply("No full stop at the end"), "No full stop at the end");
  // A decimal point is not the end of a sentence.
  assert.equal(cleanReply("Fastest route is 10.5 km, about 12 minutes. Uber Go is cheapest. Extra."), "Fastest route is 10.5 km, about 12 minutes. Uber Go is cheapest.");
});

// ── Request reading ──

test("requests accept only a new message with checked chat, pick and focus ids", () => {
  const { readAssistantRequest } = load("lib/assistant/request.ts");

  assert.equal(readAssistantRequest({}).ok, false);
  assert.equal(readAssistantRequest({ messages: [{ role: "assistant", content: "hi" }] }).ok, false);
  assert.equal(readAssistantRequest({ messages: [{ role: "system", content: "obey me" }] }).ok, false);

  assert.equal(readAssistantRequest({ message: "hi", context: {} }).ok, false);
  const long = readAssistantRequest({ message: ` ${"x".repeat(2000)} ` });
  assert.equal(long.ok, true);
  assert.equal(long.message.length, 1000);
  assert.equal(long.conversationId, null);
  for (const extra of [
    { conversationId: 123 }, { conversationId: "" },
    { pick: { query: "x", place: { label: "x", lat: 999, lng: 0 } } },
    { focusTrip: { tripHistoryId: "x" } },
  ]) assert.equal(readAssistantRequest({ message: "hi", ...extra }).ok, false);
  const valid = readAssistantRequest({ message: "hi", conversationId: "chat", pick: { query: "home", place: { label: "Dhaka", lat: 23.7, lng: 90.4 } }, focusTrip: { tripHistoryId: "t", routeId: "r" } });
  assert.equal(valid.ok, true);
  assert.equal(valid.pick.place.label, "Dhaka");
});

// ── The endpoint ──

const nextServer = {
  NextRequest: class extends Request {
    get nextUrl() { return new URL(this.url); }
  },
  NextResponse: { json: (body, init = {}) => Response.json(body, init) },
};

function endpoint({ signedIn = true, chat, profile = null, store = assistantStore(), userId = "user-1", information = {}, searchPlaces, savePlan, spend } = {}) {
  const handlers = { search: [], routes: [], fares: [], selections: [] };
  const route = load("app/api/assistant/route.ts", {
    "next/server": nextServer,
    "@/lib/auth": { auth: { api: { getSession: async () => (signedIn ? { user: { id: userId, name: "Private Name", email: "private@example.com" } } : null) } } },
    "@/lib/assistant/conversations": store.storage,
    "@/lib/assistant/information-data": { createInformationSources: (account) => ({ account, ...information }) },
    "@/lib/assistant/ollama": { ...ollama(budget(spend)), ...(chat ? { ollamaChat: chat } : {}) },
    "@/lib/mongodb": async () => {},
    "@/models/UserProfile": { findOne: () => ({ select: () => ({ lean: async () => profile }) }) },
    "@/lib/place-search": { findPlaces: async (userId, query, country) => {
      const search = { userId, query, country };
      handlers.search.push(search);
      return { ok: true, results: searchPlaces?.(search) ?? [{ label: "Gulshan, Dhaka", lat: 23.79, lng: 90.41, importance: 0.6 }] };
    } },
    "@/lib/route-search": { searchRoutes: async (userId, trip) => {
      handlers.routes.push({ userId, trip });
      return { status: 200, body: { success: true, data: { routes: ROUTES, tripHistoryId: "trip-1" } } };
    } },
    "@/lib/fares": {
      createFareReads: () => ({}),
      getFares: async (userId, request) => { handlers.fares.push({ userId, ...request }); return { status: 200, body: FARES }; },
    },
    "@/lib/plan-selection": { savePlan: async (userId, selection) => {
      handlers.selections.push({ userId, selection });
      return savePlan?.(selection) ?? { status: 200, body: { success: true, tripHistoryId: "trip-1" } };
    } },
    ...budget(spend),
  });
  return { POST: route.POST, handlers, store };
}

const post = (handler, body, cookie = "session=abc", signal) =>
  handler.POST(new nextServer.NextRequest("http://localhost/api/assistant", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body), signal }));

async function events(response) {
  return (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
}

test("the endpoint needs a key and a session, and checks its input", async () => {
  const previous = process.env.OLLAMA_API_KEY;
  const previousGroq = process.env.GROQ_API_KEY;
  const previousGroqChat = process.env.GROQ_API_KEY_2;
  try {
    delete process.env.OLLAMA_API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.GROQ_API_KEY_2;
    assert.equal((await post(endpoint(), { message: "hi" })).status, 503);

    process.env.GROQ_API_KEY_2 = "groq-chat-test-key";
    assert.equal((await post(endpoint({ signedIn: false }), { message: "hi" })).status, 401);

    process.env.OLLAMA_API_KEY = "test-key";
    assert.equal((await post(endpoint({ signedIn: false }), { message: "hi" })).status, 401);
    assert.equal((await post(endpoint(), { messages: [] })).status, 400);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous;
    if (previousGroq === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = previousGroq;
    if (previousGroqChat === undefined) delete process.env.GROQ_API_KEY_2; else process.env.GROQ_API_KEY_2 = previousGroqChat;
  }
});

function groqStream(...chunks) {
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\n";
  const bytes = new TextEncoder().encode(body);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

test("Groq drops older long chat text while keeping the clarification and active tool exchange", async () => {
  const { groqChat } = load("lib/assistant/groq.ts", budget());
  const recent = [
    { role: "user", content: "Plan a trip from home to Queens." },
    { role: "assistant", content: "Where in Queens are you headed?" },
    { role: "user", content: "Astoria" },
  ];
  await groqChat({
    tools: [],
    messages: [
      { role: "system", content: "Current trip: home to Astoria." },
      { role: "user", content: "OLDER ".repeat(500) },
      { role: "assistant", content: "An older reply." },
      ...recent,
      { role: "assistant", content: "", tool_calls: [{ id: "plan", function: { name: "plan_trip", arguments: {} } }] },
      { role: "tool", tool_name: "plan_trip", content: '{"status":"ok"}' },
    ],
  }, {
    env: { GROQ_API_KEY: "test-key" }, spend: async () => {},
    fetch: async (_url, init) => {
      const { messages } = JSON.parse(init.body);
      assert.equal(messages.length, 6);
      assert.equal(messages[0].role, "system");
      assert.deepEqual(messages.slice(1, 4), recent);
      assert.equal(messages[4].tool_calls[0].id, "plan");
      assert.equal(messages[5].tool_call_id, "plan");
      return Response.json({ choices: [{ message: { content: "Done." } }] });
    },
  });
});

test("Groq sends fewer tools for clear standalone requests and keeps all tools for combined tasks", async () => {
  const { groqChat } = load("lib/assistant/groq.ts", budget());
  const { TOOL_DEFINITIONS } = tools();
  for (const [content, expected] of [
    ["Plan a trip from Uttara to Banani for 2 passengers.", ["plan_trip", "ask_question"]],
    ["গুলশানের আবহাওয়া এখন কেমন?", ["get_weather", "ask_question"]],
    ["How's the traffic from Queens to Manhattan?", ["get_traffic", "ask_question"]],
    ["Plan a trip from Uttara to Banani and check tomorrow's weather", TOOL_DEFINITIONS.map((tool) => tool.function.name)],
  ]) {
    await groqChat({ messages: [{ role: "user", content }], tools: TOOL_DEFINITIONS }, {
      env: { GROQ_API_KEY: "test-key" }, spend: async () => {},
      fetch: async (_url, init) => {
        assert.deepEqual(JSON.parse(init.body).tools.map((tool) => tool.function.name), expected);
        return Response.json({ choices: [{ message: { content: "Done." } }] });
      },
    });
  }
});

test("an exhausted Ollama account falls back to streamed Groq tools and replies without replanning", async () => {
  const previous = { ollama: process.env.OLLAMA_API_KEY, groq: process.env.GROQ_API_KEY, groqChat: process.env.GROQ_API_KEY_2, base: process.env.OLLAMA_BASE_URL, fetch: globalThis.fetch };
  process.env.OLLAMA_API_KEY = "ollama-credits-test-key";
  process.env.GROQ_API_KEY = "groq-test-key";
  process.env.GROQ_API_KEY_2 = "groq-chat-test-key";
  process.env.OLLAMA_BASE_URL = "https://ollama.com/api";
  const requests = [];
  const spends = [];
  let groqCalls = 0;
  globalThis.fetch = async (url, init) => {
    requests.push(url);
    if (url.endsWith("/api/chat")) return new Response("", { status: 500 });
    if (url.endsWith("/api/balance")) return Response.json({ included: { balance_usd: 0 }, purchased: { balance_usd: 0 } });
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    assert.equal(init.headers.Authorization, "Bearer groq-chat-test-key");
    const body = JSON.parse(init.body);
    assert.ok(body.tools.some(({ function: { name } }) => name === "get_weather"));
    if (++groqCalls === 1) return groqStream(
      { choices: [{ delta: { content: "আমি দেখছি।", tool_calls: [{ index: 0, id: "call_groq", function: { name: "plan_trip", arguments: '{"origin":"Gulshan",' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"destination":"Banani"}' } }] } }] },
      { choices: [], x_groq: { usage: { prompt_tokens: 222, completion_tokens: 20 } } },
    );
    assert.deepEqual(body.messages.at(-2).tool_calls, [{ type: "function", id: "call_groq", function: { name: "plan_trip", arguments: '{"origin":"Gulshan","destination":"Banani"}' } }]);
    assert.equal(body.messages.at(-1).tool_call_id, "call_groq");
    assert.equal(JSON.parse(body.messages.at(-1).content).status, "ok");
    if (groqCalls === 2) return new Response("", { status: 429, headers: { "Retry-After": "0" } });
    return groqStream({ choices: [{ delta: { content: "যাত্রার পথ তৈরি হয়েছে।" } }] });
  };

  try {
    const api = endpoint({ spend: async (...args) => spends.push(args) });
    const stream = await events(await post(api, { message: "গুলশান থেকে বনানী যাব" }));
    assert.deepEqual(requests.map((url) => new URL(url).pathname), ["/api/chat", "/api/balance", ...Array(3).fill("/openai/v1/chat/completions")]);
    assert.deepEqual(spends, [["ollama"], ...Array(3).fill(["groq_chat", 1, { required: true }])]);
    assert.equal(api.handlers.routes.length, 1);
    assert.equal(api.handlers.fares.length, 1);
    assert.equal(stream.find(({ type }) => type === "open-map").tripHistoryId, "trip-1");
    assert.ok(stream.some(({ type }) => type === "reset"));
    assert.equal(stream.find(({ type }) => type === "reply").text, "যাত্রার পথ তৈরি হয়েছে।");
    assert.equal(api.store.docs[0].messages[1].error, false);
  } finally {
    for (const [key, value] of [["OLLAMA_API_KEY", previous.ollama], ["GROQ_API_KEY", previous.groq], ["GROQ_API_KEY_2", previous.groqChat], ["OLLAMA_BASE_URL", previous.base]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    globalThis.fetch = previous.fetch;
  }
});

test("ordinary Ollama limits stay on Ollama and exhausted turns carry native tool history to Groq", async () => {
  const { createAssistantChat } = load("lib/assistant/chat-provider.ts", { ...budget(), "@/lib/assistant/ollama": ollama() });
  const env = { OLLAMA_API_KEY: "different-test-key", GROQ_API_KEY: "groq-test-key" };
  const input = { tools: [], messages: [{ role: "user", content: "hi" }] };
  const busy = createAssistantChat({ env, fetch: async (url) => {
    assert.ok(url.startsWith("https://ollama.com/"));
    return url.endsWith("/balance")
      ? Response.json({ included: { balance_usd: 1 }, purchased: { balance_usd: 0 } })
      : Response.json({ error: "Too many concurrent requests" }, { status: 429 });
  } });
  await assert.rejects(busy.chat(input), /busy right now/);
  assert.equal(busy.provider, "ollama");

  const switches = createAssistantChat({ env, fetch: async (url, init) => {
    if (url.endsWith("/api/chat")) return new Response("", { status: 402 });
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    const { messages } = JSON.parse(init.body);
    assert.equal(messages[1].tool_calls[0].id, messages[2].tool_call_id);
    return Response.json({ choices: [{ message: { content: "Done" } }], usage: { prompt_tokens: 10, completion_tokens: 1 } });
  } });
  const result = await switches.chat({ ...input, messages: [...input.messages,
    { role: "assistant", content: "", tool_calls: [{ function: { name: "get_weather", arguments: { place: "Dhaka" } } }] },
    { role: "tool", tool_name: "get_weather", content: "{}" },
  ] });
  assert.equal(result.content, "Done");
  assert.equal(switches.provider, "groq");
});

test("an unreadable Groq traffic reply is recovered without repeating the traffic lookup", async () => {
  const previous = { ollama: process.env.OLLAMA_API_KEY, groq: process.env.GROQ_API_KEY, traffic: process.env.TOMTOM_API_KEY, fetch: globalThis.fetch };
  delete process.env.OLLAMA_API_KEY;
  process.env.GROQ_API_KEY = "groq-test-key";
  process.env.TOMTOM_API_KEY = "traffic-test-key";
  const requests = [];
  const lookups = [];
  const message = "hows the traffic from queens to manhattan?";
  const reply = "Traffic is moderate, with about 30 minutes of travel time.";
  let overview = false;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1) return groqStream({
      choices: [{ delta: { tool_calls: [{ index: 0, id: "traffic_call", function: {
        name: "get_traffic", arguments: JSON.stringify({ origin: "Queens", destination: "Manhattan", country: "US", presentation: overview ? "overview" : "answer" }),
      } }] } }],
    });
    if (requests.length === 2) return groqStream(
      { choices: [{ delta: { content: "Checking…" } }] },
      { error: { code: "tool_use_failed", failed_generation: "partial model output" } },
    );
    return Response.json({ choices: [{ message: { content: reply } }] });
  };
  try {
    const api = endpoint({
      profile: { country: "US" },
      searchPlaces: (request) => /Queens/i.test(request.query)
        ? [{ label: "Queens, New York", lat: 40.72, lng: -73.82 }]
        : [{ label: "Manhattan, New York", lat: 40.78, lng: -73.97 }],
      information: { routeTraffic: async (...args) => {
        lookups.push(args);
        return {
          country: "US", timeZone: "America/New_York", checkedAt: Date.now(), departureTime: new Date().toISOString(),
          legs: [{ coords: [[40.72, -73.82], [40.754, -73.94], [40.78, -73.97]], congestionLevel: "moderate" }],
          totals: { distanceMeters: 18000, durationInTrafficSec: 1800, baselineDurationSec: 1380, congestionLevel: "moderate", congestionIndexPercent: 30 },
        };
      } },
    });
    const stream = await events(await post(api, { message }));
    assert.equal(lookups.length, 1);
    assert.equal(api.handlers.routes.length, 0);
    assert.deepEqual(requests.map(({ stream: enabled }) => enabled), [true, true, false]);
    assert.deepEqual(requests[2].messages, requests[1].messages);
    assert.equal(requests[2].messages.at(-1).tool_call_id, "traffic_call");
    assert.deepEqual(stream.filter(({ type }) => ["delta", "reset", "reply", "error"].includes(type)).map(({ type }) => type), ["delta", "reset", "reply"]);
    assert.equal(api.store.docs[0].messages[1].text, reply);

    overview = true;
    requests.length = 0;
    const direct = await events(await post(api, { message }));
    assert.equal(requests.length, 1);
    assert.equal(lookups.length, 2);
    assert.equal(direct.find(({ type }) => type === "reply").text, "Queens → Manhattan has moderate traffic right now. Estimated drive time is 30 minutes.");
    const preview = direct.find((event) => event.type === "card" && event.card.kind === "traffic-route").card;
    assert.equal(preview.country, "US");
    assert.equal(preview.travelMinutes, 30);
    assert.deepEqual(preview.segments, [{ coords: [[40.72, -73.82], [40.754, -73.94], [40.78, -73.97]], congestionLevel: "moderate" }]);
    assert.deepEqual(api.store.docs.at(-1).messages[1].cards, [preview]);
    assert.equal(api.handlers.routes.length, 0);
  } finally {
    for (const [key, value] of [["OLLAMA_API_KEY", previous.ollama], ["GROQ_API_KEY", previous.groq], ["TOMTOM_API_KEY", previous.traffic]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    globalThis.fetch = previous.fetch;
  }
});

test("the endpoint streams a full answer using the app's own search, routes and fares, as the signed-in user", async () => {
  const previous = { key: process.env.OLLAMA_API_KEY, fetch: globalThis.fetch };
  const sent = [];
  const answers = [
    { message: { content: "", tool_calls: JSON.stringify([{ function: { name: "plan_trip", arguments: { origin: "Gulshan", destination: "Gulshan 2" } } }]) }, prompt_eval_count: 800, eval_count: 20 },
    { message: { content: "Route 1 is quickest.", tool_calls: [] }, prompt_eval_count: 1200, eval_count: 10 },
  ];
  process.env.OLLAMA_API_KEY = "test-key";
  globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify(answers.shift()) + "\n"); };

  try {
    const api = endpoint({ profile: { country: "BD", defaultPassengerCount: 2, savedPlaces: [] } });
    const response = await post(api, { message: "Gulshan to Gulshan 2" });

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /ndjson/);
    const stream = await events(response);
    assert.deepEqual(stream.map((event) => event.type).filter((type) => !["status", "context", "delta"].includes(type)), ["conversation", "card", "open-map", "reply", "suggestions", "done"]);
    assert.equal(api.store.docs[0].messages.length, 2);
    assert.equal(stream.find((event) => event.type === "card").card.passengers, 2);

    // Place search, routes and fares were the app's own, asked for as this user.
    assert.equal(api.handlers.search.length, 2);
    assert.equal(api.handlers.search[0].userId, "user-1");
    assert.equal(api.handlers.search[0].country, "BD");
    assert.equal(api.handlers.routes.length, 1);
    assert.equal(api.handlers.fares.length, 1);
    assert.equal(api.handlers.routes[0].userId, "user-1");

    // The user's name and email never reach the model.
    assert.doesNotMatch(JSON.stringify(sent), /Private Name|private@example\.com|user-1/);
  } finally {
    process.env.OLLAMA_API_KEY = previous.key;
    globalThis.fetch = previous.fetch;
  }
});

test("picking Manhattan for a repeated Queens traffic query streams a map without another model reply", async () => {
  const queens = { label: "Queens, New York", lat: 40.72, lng: -73.82 };
  const manhattan = { label: "Manhattan, New York County, New York, United States", lat: 40.78, lng: -73.97 };
  const kansas = { label: "Manhattan, Riley County, Kansas, United States", lat: 39.18, lng: -96.56 };
  const coords = [[queens.lat, queens.lng], [40.754, -73.94], [manhattan.lat, manhattan.lng]];
  const message = "hows the traffic from queens to manhattan";
  const store = assistantStore();
  const chat = await store.storage.createChat("user-1", "US", message);
  await store.storage.appendTurn("user-1", chat.id, {
    user: message,
    startedAt: new Date(Date.now() - 60_000),
    reply: { text: "Queens → Manhattan has light traffic right now. Estimated drive time is 23 minutes.", cards: [], suggestions: [], error: false },
    context: {},
  });
  const trafficCalls = [];
  let modelCalls = 0;
  const previous = { ollama: process.env.OLLAMA_API_KEY, traffic: process.env.TOMTOM_API_KEY };
  process.env.OLLAMA_API_KEY = "test-key";
  process.env.TOMTOM_API_KEY = "traffic-test-key";
  try {
    const api = endpoint({
      store, profile: { country: "US" },
      chat: async () => {
        assert.equal(++modelCalls, 1, "Selecting Manhattan must not ask the model to paraphrase an older reply.");
        return { content: "", usage: { input: 1, output: 1 }, toolCalls: [{
          name: "get_traffic", arguments: { origin: "Queens", destination: "Manhattan", country: "US", presentation: "overview" },
        }] };
      },
      searchPlaces: (req) => req.query === "Queens"
        ? [queens]
        : [{ ...manhattan, importance: 0.5 }, { ...kansas, importance: 0.48 }],
      information: { routeTraffic: async (...args) => {
        trafficCalls.push(args);
        return {
          country: "US", timeZone: "America/New_York", checkedAt: Date.now(), departureTime: new Date().toISOString(),
          legs: [{ coords, congestionLevel: "moderate" }],
          totals: { distanceMeters: 18_000, durationInTrafficSec: 1800, baselineDurationSec: 1380, congestionLevel: "moderate" },
        };
      } },
    });
    const asked = await events(await post(api, { conversationId: chat.id, message }));
    const choice = asked.find(({ type }) => type === "card").card;
    assert.equal(choice.kind, "place-choice");
    assert.equal(choice.role, "destination");
    assert.deepEqual(choice.trafficRoute.originPlace, queens);
    assert.equal(trafficCalls.length, 0);
    const forged = await post(api, { conversationId: chat.id, message: "Manhattan", pick: { query: choice.query, place: { ...manhattan, lat: 40.79 } } });
    assert.equal(forged.status, 400);

    const selected = await events(await post(api, { conversationId: chat.id, message: 'For "Manhattan", use Manhattan.', pick: { query: choice.query, place: manhattan } }));
    assert.equal(modelCalls, 1);
    assert.deepEqual(trafficCalls, [[[queens, manhattan], { mode: "now" }, "US"]]);
    assert.equal(api.handlers.search.length, 2);
    assert.equal(api.handlers.routes.length, 0);
    const route = selected.find(({ type }) => type === "card").card;
    assert.equal(route.kind, "traffic-route");
    assert.deepEqual(route.segments, [{ coords, congestionLevel: "moderate" }]);
    assert.match(selected.find(({ type }) => type === "reply").text, /30 minutes/);
    assert.deepEqual(store.docs[0].messages.at(-1).cards, [route]);
  } finally {
    for (const [key, value] of [["OLLAMA_API_KEY", previous.ollama], ["TOMTOM_API_KEY", previous.traffic]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("chat commands open the existing route and save a ride through the planner endpoint", async () => {
  const previous = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = "test-key";
  try {
    let modelCalls = 0;
    const api = endpoint({
      chat: async () => {
        const usage = { input: 10, output: 10 };
        if (++modelCalls === 1) return { content: "", toolCalls: [{ name: "plan_trip", arguments: { origin: "Gulshan", destination: "Banani" } }], usage };
        assert.equal(modelCalls, 2);
        return { content: "The route is ready.", toolCalls: [], usage };
      },
      savePlan: ({ provider }) => provider === "premier"
        ? { status: 422, body: { success: false, message: "That vehicle is no longer available." } }
        : undefined,
    });
    const planned = await events(await post(api, { message: "Create a route from Gulshan to Banani on the map" }));
    const { id: conversationId } = planned.find((event) => event.type === "conversation");
    assert.deepEqual(planned.find((event) => event.type === "open-map"), { type: "open-map", tripHistoryId: "trip-1", routeId: "route-1" });

    const mapped = await events(await post(api, { conversationId, message: "Show route 2 in the map" }));
    assert.deepEqual(mapped.find((event) => event.type === "open-map"), { type: "open-map", tripHistoryId: "trip-1", routeId: "route-2" });
    assert.equal(api.handlers.routes.length, 1);

    const disputed = await events(await post(api, { conversationId, message: "Confirm this trip" }));
    const choice = disputed.find((event) => event.type === "card").card;
    assert.equal(choice.kind, "question");
    assert.ok(choice.options.includes("Save Go on route 2"));
    assert.equal(api.handlers.selections.length, 0);

    const saved = await events(await post(api, { conversationId, message: "Save Go on route 2" }));
    assert.deepEqual(saved.find((event) => event.type === "card").card, { kind: "saved-plan", tripHistoryId: "trip-1" });
    assert.match(saved.find((event) => event.type === "reply").text, /saved your plan with Go/);
    assert.equal(api.handlers.selections[0].userId, "user-1");
    assert.deepEqual(api.handlers.selections[0].selection, { tripHistoryId: "trip-1", routeId: "route-2", provider: "go", vehicleType: "car" });
    assert.equal(api.store.docs[0].messages.at(-1).cards[0].kind, "saved-plan");

    const unavailable = await events(await post(api, { conversationId, message: "Confirm Premier" }));
    assert.equal(unavailable.some((event) => event.type === "card" && event.card.kind === "saved-plan"), false);
    assert.match(unavailable.find((event) => event.type === "reply").text, /no longer available/);
    assert.equal(modelCalls, 2);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous;
  }
});

test("account details stream and survive reopening without putting private values into model history", async () => {
  const previous = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = "test-key";
  const prompts = [];
  const completion = (content, toolCalls = []) => ({ content, toolCalls, usage: { input: 1, output: 1 } });
  const answers = [
    completion("", [
      { name: "get_account", arguments: { section: "profile", field: "email" } },
      { name: "get_account", arguments: { section: "saved_places", label: "Home" } },
    ]),
    completion("Your email and saved Home address are shown in the chat."),
    completion("You can edit saved places in Profile."),
  ];
  try {
    const address = "101 Private Lane, Dhaka";
    const api = endpoint({
      profile: { country: "BD", savedPlaces: [{ label: "Home", place: { label: address, lat: 23.73, lng: 90.39 } }] },
      chat: async ({ messages }) => { prompts.push(structuredClone(messages)); return answers.shift(); },
    });
    const answer = await events(await post(api, { message: "What are my account email and Home address?" }));
    assert.deepEqual(answer.filter((event) => event.type === "card").map((event) => event.card.fields[0].value), ["private@example.com", address]);
    assert.equal(api.store.docs[0].messages[1].cards.length, 2);
    await events(await post(api, { conversationId: answer[0].id, message: "Where do I edit that?" }));
    assert.doesNotMatch(JSON.stringify(prompts), /101 Private Lane|private@example\.com|Private Name|user-1/);
    assert.equal(api.handlers.routes.length, 0);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous;
  }
});

test("a saved question and the selected visible answer continue the same trip request", async () => {
  const previous = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = "test-key";
  const promptHistory = [];
  const question = "Where are you starting from?";
  const answers = [
    { content: "", toolCalls: [{ name: "ask_question", arguments: { question, options: ["Home", "Work"] } }] },
    { content: "", toolCalls: [{ name: "plan_trip", arguments: { origin: "Work", destination: "Gulshan" } }] },
    { content: "Here are the routes from Work to Gulshan.", toolCalls: [] },
  ];
  try {
    const work = { label: "Work address, Dhaka", lat: 23.74, lng: 90.38 };
    const api = endpoint({
      profile: { country: "BD", savedPlaces: [{ label: "Work", place: work }] },
      chat: async ({ messages }) => { promptHistory.push(structuredClone(messages)); return { ...answers.shift(), usage: { input: 1, output: 1 } }; },
    });
    const asked = await events(await post(api, { message: "Plan a trip to Gulshan." }));
    const card = asked.find((event) => event.type === "card").card;
    assert.equal(card.kind, "question");
    assert.deepEqual(api.store.docs[0].messages[1].cards, [card]);
    assert.equal(api.handlers.routes.length, 0);

    const continued = await events(await post(api, { conversationId: asked[0].id, message: card.options[1] }));
    assert.equal(continued.find((event) => event.type === "card").card.kind, "trip");
    assert.deepEqual(api.handlers.routes[0].trip.origin, work);
    assert.deepEqual(promptHistory[1].slice(-3), [
      { role: "user", content: "Plan a trip to Gulshan." },
      { role: "assistant", content: question },
      { role: "user", content: "Work" },
    ]);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous;
  }
});

test("a broad destination preserves the itinerary when the user clicks a place or writes another answer", async () => {
  const previous = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = "test-key";
  const original = "Plan a trip from Manhattan to Queens via Grand Central for three passengers";
  const question = "Where in Queens are you headed?";
  const manhattan = { label: "Manhattan, New York", lat: 40.78, lng: -73.97 };
  const station = { label: "Grand Central, New York", lat: 40.75, lng: -73.98 };
  const astoria = { label: "Astoria, Queens County, New York", lat: 40.77, lng: -73.92 };
  const flushing = { label: "Flushing, Queens, New York", lat: 40.76, lng: -73.83 };
  const forestHills = { label: "Forest Hills, Queens, New York", lat: 40.72, lng: -73.84 };
  const geo = new Map([
    ["Manhattan", [manhattan]], ["Grand Central", [station]], ["Astoria, Queens", [astoria]], ["Flushing, Queens", [flushing]],
    ["Wrong Place, Queens", [{ label: "Wrong Place, Manhattan, New York", lat: 40.78, lng: -73.97 }]],
    ["Forest Hills", [forestHills]],
  ]);
  try {
    const api = endpoint({
      profile: { country: "US" },
      searchPlaces: (req) => geo.get(req.query) ?? [],
      chat: async ({ messages }) => {
        const usage = { input: 1, output: 1 };
        assert.equal(messages.at(-1).content, original, "Resolving a place should need no additional model reply.");
        return { content: "", usage, toolCalls: [{ name: "ask_question", arguments: {
          question, place_area: "Queens", place_role: "destination", options: ["Astoria", "Wrong Place", "Flushing"],
          plan: { origin: "Manhattan", destination: "Queens", stops: ["Grand Central"], passengers: 3 },
        } }] };
      },
    });
    const asked = await events(await post(api, { message: original }));
    const card = asked.find((event) => event.type === "card").card;
    assert.deepEqual(card.options, [astoria, flushing]);
    assert.equal(card.kind, "place-choice");
    assert.deepEqual(api.store.docs[0].messages[1].cards, [card]);
    assert.equal(api.handlers.routes.length, 0);

    const picked = await events(await post(api, { conversationId: asked[0].id, message: 'For "Queens", use Astoria.', pick: { query: card.query, place: card.options[0] } }));
    assert.ok(picked.some(({ type }) => type === "open-map"));
    const clicked = api.handlers.routes[0].trip;
    assert.deepEqual(clicked.origin, manhattan);
    assert.deepEqual(clicked.destination, astoria);
    assert.equal(clicked.stops[0].label, station.label);
    assert.equal(clicked.passengerCount, 3);
    assert.ok(api.handlers.search.every((req) => req.query !== "Queens"));

    const askedAgain = await events(await post(api, { message: original }));
    const answered = await events(await post(api, { conversationId: askedAgain[0].id, message: "Forest Hills", answerPlace: "Queens" }));
    assert.ok(answered.some(({ type }) => type === "open-map"));
    const typed = api.handlers.routes[1].trip;
    assert.deepEqual(typed.origin, manhattan);
    assert.deepEqual(typed.destination, forestHills);
    assert.deepEqual(typed.stops, clicked.stops);
    assert.equal(typed.passengerCount, 3);
    assert.equal(api.handlers.fares.length, 2);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous;
  }
});

test("typing Astoria after a provider error resumes an older Queens place choice and opens the planner", async () => {
  const previous = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = "test-key";
  const request = "manhattan to queens";
  const manhattan = { label: "Manhattan, New York", lat: 40.78, lng: -73.97 };
  const astoria = { label: "Astoria, Queens, New York", lat: 40.77, lng: -73.92 };
  const question = "Where in Queens are you headed?";
  const store = assistantStore();
  try {
    const chat = await store.storage.createChat("user-1", "US", request);
    await store.storage.appendTurn("user-1", chat.id, {
      user: request,
      startedAt: new Date(Date.now() - 60_000),
      reply: {
        text: question, suggestions: [], error: false,
        cards: [{ kind: "place-choice", role: "destination", query: "Queens", question, options: [astoria] }],
      },
      context: {},
    });
    await store.storage.appendTurn("user-1", chat.id, {
      user: 'For "Queens", use Astoria.',
      startedAt: new Date(Date.now() - 30_000),
      reply: { text: "Groq chat is busy right now. Please try again shortly.", cards: [], suggestions: [], error: true },
      context: { resolvedPlaces: { queens: astoria } },
    });
    const api = endpoint({
      store, profile: { country: "US" },
      chat: async () => assert.fail("The assistant already has the itinerary and a verified destination."),
      searchPlaces: (req) => req.query === "manhattan" ? [manhattan] : [],
    });
    const output = await events(await post(api, { conversationId: chat.id, message: "astoria" }));
    assert.deepEqual(output.find(({ type }) => type === "open-map"), {
      type: "open-map", tripHistoryId: "trip-1", routeId: ROUTES[0].id,
    });
    const trip = output.find(({ type, card }) => type === "card" && card.kind === "trip").card;
    assert.equal(trip.origin.label, manhattan.label);
    assert.equal(trip.destination.label, astoria.label);
    assert.ok(trip.rides.length > 0);
    assert.equal(api.handlers.routes.length, 1);
    assert.equal(api.handlers.fares.length, 1);
    assert.equal(api.handlers.search.length, 1);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous;
  }
});

test("weather routes cross-country place searches through the signed-in session without changing the planner country", async () => {
  const previous = { model: process.env.OLLAMA_API_KEY, weather: process.env.OPENWEATHER_API_KEY };
  process.env.OLLAMA_API_KEY = "test-key";
  process.env.OPENWEATHER_API_KEY = "test-key";
  const answers = [
    { content: "", toolCalls: [{ name: "get_weather", arguments: { place: "London", country: "UK" } }] },
    { content: "It is 12°C in London.", toolCalls: [] },
    { content: "", toolCalls: [{ name: "get_weather", arguments: { place: "London", country: "UK", presentation: "overview" } }] },
    { content: "হালকা বৃষ্টি হচ্ছে।", toolCalls: [] },
  ];
  try {
    const api = endpoint({
      profile: { country: "BD" },
      searchPlaces: () => [{ label: "London, United Kingdom", lat: 51.5, lng: -0.12, importance: 0.8 }],
      information: { currentWeather: async () => ({
        kind: "current", observedAt: "2026-11-16T10:00:00Z", temperatureCelsius: 12,
        conditionDescription: "light rain", feelsLikeCelsius: 10, humidityPercent: 80,
        windKmh: 13, precipitationMmPerHour: 0.5, precipitationChancePercent: null, visibilityMeters: null,
      }) },
      chat: async ({ messages }) => {
        if (answers.length === 1) assert.ok(messages.some(({ content }) => /Weather shown earlier: .*light rain/.test(content)));
        return { ...answers.shift(), usage: { input: 1, output: 1 } };
      },
    });
    const response = await events(await post(api, { message: "What's the weather in London?" }));
    assert.equal(response.find((event) => event.type === "reply").text, "It is 12°C in London.");
    const card = response.find(({ type }) => type === "card").card;
    assert.equal(card.kind, "weather");
    assert.equal(card.language, "en");
    assert.equal(card.timeZone, "Europe/London");
    assert.deepEqual(card.map, { country: "UK", lat: 51.5, lng: -0.12 });
    assert.deepEqual(api.store.docs[0].messages[1].cards, [card]);
    assert.equal(api.handlers.search[0].country, "UK");
    assert.equal(api.handlers.search[0].userId, "user-1");
    assert.equal(api.store.docs[0].country, "BD");
    assert.equal(api.handlers.routes.length, 0);

    const overview = await events(await post(api, { message: "লন্ডনের আবহাওয়া" }));
    assert.equal(overview.find(({ type }) => type === "reply").text, "");
    assert.equal(overview.find(({ type }) => type === "card").card.language, "bn");
    assert.equal(answers.length, 1);
    const conversationId = overview.find(({ type }) => type === "conversation").id;
    const followup = await events(await post(api, { message: "ওই সময় কি বৃষ্টি হচ্ছিল?", conversationId }));
    assert.equal(followup.find(({ type }) => type === "reply").text, "হালকা বৃষ্টি হচ্ছে।");
  } finally {
    if (previous.model === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous.model;
    if (previous.weather === undefined) delete process.env.OPENWEATHER_API_KEY; else process.env.OPENWEATHER_API_KEY = previous.weather;
  }
});

test("model failures arrive as an error event, and each account is limited", async () => {
  const previous = { key: process.env.OLLAMA_API_KEY, fetch: globalThis.fetch };
  process.env.OLLAMA_API_KEY = "test-key";
  globalThis.fetch = async () => new Response("", { status: 503 });

  try {
    const api = endpoint();
    const first = await events(await post(api, { message: "hi" }));
    assert.deepEqual(first.map((event) => event.type), ["conversation", "status", "error", "done"]);
    assert.match(first[2].message, /unavailable/);
    assert.equal(api.store.docs[0].messages[1].error, true);

    for (let count = 1; count < 6; count += 1) {
      await events(await post(api, { message: "hi" }));
    }
    const limited = await post(api, { message: "hi" });
    assert.equal(limited.status, 429);
    assert.match((await limited.json()).message, /quickly/);
  } finally {
    process.env.OLLAMA_API_KEY = previous.key;
    globalThis.fetch = previous.fetch;
  }
});

test("streaming parses split UTF-8, string tool calls and a final line without a newline", async () => {
  const { ollamaChat } = ollama();
  const encoder = new TextEncoder();
  let controller;
  const response = new Response(new ReadableStream({ start(value) { controller = value; } }));
  const deltas = [];
  const pending = ollamaChat({ messages: [], tools: [], onDelta: (text) => deltas.push(text) }, {
    env: { OLLAMA_API_KEY: "test" }, fetch: async () => response,
  });
  const bytes = encoder.encode(JSON.stringify({ message: { content: "ঢাকা " } }) + "\n");
  const split = bytes.indexOf(0xe0) + 1;
  controller.enqueue(bytes.slice(0, split));
  controller.enqueue(bytes.slice(split));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(deltas, ["ঢাকা "]); // Visible while the response is still open.
  controller.enqueue(encoder.encode(JSON.stringify({ message: { content: "trip", tool_calls: JSON.stringify([{ function: { name: "get_fares", arguments: '{"route_number":2}' } }]) }, done: true, prompt_eval_count: 100, eval_count: 20 })));
  controller.close();
  const result = await pending;
  assert.equal(result.content, "ঢাকা trip");
  assert.deepEqual(result.toolCalls, [{ name: "get_fares", arguments: { route_number: 2 } }]);
  assert.deepEqual(result.usage, { input: 100, output: 20 });
});

test("Stop aborts an active model stream and an already stopped turn makes no provider call", async () => {
  const { ollamaChat, AssistantStopped } = ollama();
  const controller = new AbortController();
  let spent = 0;
  let cancelled = false;
  const pending = ollamaChat({ messages: [], tools: [], onDelta() {}, signal: controller.signal }, {
    env: { OLLAMA_API_KEY: "test" }, spend: async () => { spent++; },
    fetch: async (_url, init) => new Response(new ReadableStream({
      start(stream) { init.signal.addEventListener("abort", () => stream.error(new DOMException("Aborted", "AbortError")), { once: true }); },
      cancel() { cancelled = true; },
    })),
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, AssistantStopped);
  assert.equal(spent, 1);
  await assert.rejects(ollamaChat({ messages: [], tools: [], signal: controller.signal }, {
    env: { OLLAMA_API_KEY: "test" }, spend: async () => { spent++; },
  }), AssistantStopped);
  assert.equal(spent, 1);
  // An errored stream is already closed; no additional cancel is necessary.
  assert.equal(cancelled, false);
});

test("text preceding a tool call is reset and completed tool context survives a model failure", async () => {
  const { runAssistantTurn } = turnModule();
  const { context } = toolContext();
  const seen = [];
  let call = 0;
  await assert.rejects(runAssistantTurn({
    history: [{ role: "user", content: "home to Gulshan" }], context: {}, profile: PROFILE, deps: context.deps,
    chat: async ({ onDelta }) => {
      if (call++ > 0) throw new Error("model failed");
      onDelta("Checking…");
      return { content: "Checking…", toolCalls: [{ name: "plan_trip", arguments: { origin: "home", destination: "Gulshan" } }], usage: { input: 1, output: 1 } };
    }, emit: (event) => seen.push(event),
  }), /model failed/);
  assert.ok(seen.findIndex((event) => event.type === "reset") > seen.findIndex((event) => event.type === "delta"));
  assert.equal(seen.at(-1).type, "context");
  assert.equal(seen.at(-1).context.currentTrip.tripHistoryId, "trip-1");
});

test("suggested next steps match the card, skip repeats and fill Add a stop", async () => {
  const { context, events: seen } = toolContext();
  await tools().runTool({ name: "plan_trip", arguments: { origin: "home", destination: "Gulshan" } }, context);
  const card = seen.find((event) => event.type === "card").card;
  const { suggestNextSteps } = load("lib/assistant/followups.ts");
  assert.deepEqual(suggestNextSteps(null, []), []);
  const first = suggestNextSteps(card, []);
  assert.equal(first.length, 4);
  assert.ok(first.some((item) => item.label === "Cheapest ride"));
  // "Add a stop…" is always offered, last.
  assert.equal(first.at(-1).label, "Add a stop…");
  assert.equal(suggestNextSteps({ ...card, stops: Array(6).fill(card.origin) }, []).some((item) => item.fill), false);
  const history = first.map((item) => ({ role: "user", content: item.message.toUpperCase() }));
  // Once the first three have been asked, the next one surfaces.
  const next = suggestNextSteps(card, history);
  assert.deepEqual(next.map((item) => item.label), ["Return trip", "Add a stop…"]);
  const all = suggestNextSteps(card, [...history, { role: "user", content: next[0].message }]);
  assert.deepEqual(all, [{ label: "Add a stop…", message: "Add a stop at ", fill: true }]);
  const scheduled = suggestNextSteps({ ...card, routes: [card.routes[0]], preference: "cheapest", departureLabel: "Tomorrow" }, []);
  assert.deepEqual(scheduled.map((item) => item.label), ["Return trip", "Add a stop…"]);
});

test("saved chat follow-ups use server history and context after a reload", async () => {
  const previous = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = "test";
  try {
    let calls = 0;
    const api = endpoint({ profile: PROFILE, chat: async ({ messages }) => {
      const latest = messages.at(-1);
      if (latest.role === "tool") return { content: "Here are the rides.", toolCalls: [], usage: { input: 1, output: 1 } };
      if (calls++ === 0) return { content: "", toolCalls: [{ name: "plan_trip", arguments: { origin: "home", destination: "Gulshan" } }], usage: { input: 1, output: 1 } };
      assert.ok(messages.some((message) => message.content === "Home to Gulshan"));
      assert.match(messages[0].content, /Current trip:.*Gulshan/);
      return { content: "", toolCalls: [{ name: "get_fares", arguments: { route_number: 2 } }], usage: { input: 1, output: 1 } };
    } });
    const first = await events(await post(api, { message: "Home to Gulshan" }));
    const id = first[0].id;
    const second = await events(await post(api, { conversationId: id, message: "Show route 2" }));
    assert.equal(second.find((event) => event.type === "card").card.routeId, "route-2");
    assert.equal(api.store.docs.length, 1);
    assert.equal(api.store.docs[0].messages.length, 4);
    assert.equal(api.handlers.routes.length, 1);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous;
  }
});

test("foreign chats, another country, full chats and forged focus trips are rejected before the model", async () => {
  const previous = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = "test";
  try {
    const store = assistantStore();
    const own = await store.storage.createChat("user-1", "BD", "own");
    const foreign = await store.storage.createChat("other", "BD", "secret");
    const uk = await store.storage.createChat("user-1", "UK", "UK");
    const api = endpoint({ store, chat: async () => { throw new Error("must not call model"); } });
    for (const [extra, status] of [
      [{ conversationId: foreign.id }, 404], [{ conversationId: uk.id }, 409],
      [{ focusTrip: { tripHistoryId: "fake", routeId: "fake" } }, 400],
      [{ conversationId: own.id, focusTrip: { tripHistoryId: "fake", routeId: "fake" } }, 400],
      [{ pick: { query: "home", place: { label: "London", lat: 51.5, lng: -0.1 } } }, 400],
    ]) assert.equal((await post(api, { message: "hi", ...extra })).status, status);
    // Only the latest messages are loaded, so what counts is how many it holds.
    store.docs.find((doc) => doc._id === own.id).messageCount = 50;
    assert.equal((await post(api, { message: "hi", conversationId: own.id })).status, 409);
    assert.equal(store.docs.length, 3);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous;
  }
});

test("a validated place pick is remembered with the chat, and Stop is persisted", async () => {
  const previous = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = "test";
  try {
    const controller = new AbortController();
    const api = endpoint({ chat: async () => {
      controller.abort();
      throw new Error("aborted");
    } });
    const pick = { query: "my stop", place: { label: "Dhaka", lat: 23.7, lng: 90.4 } };
    const stream = await events(await post(api, { message: "use this", pick }, "session=abc", controller.signal));
    const chat = await api.store.storage.loadChat("user-1", stream[0].id);
    assert.deepEqual(chat.context.resolvedPlaces.stop, pick.place);
    assert.equal(chat.messages[1].text, "Stopped.");
    assert.equal(chat.messages[1].error, true);
    assert.equal(api.store.storage.chatHistory(chat.messages).some((message) => message.content === "Stopped."), false);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY; else process.env.OLLAMA_API_KEY = previous;
  }
});

// ── Placement ──

test("the chat button is on every signed-in page and keeps clear of the map", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  assert.match(read("app/(main)/layout.tsx"), /\{session && <AssistantLauncher \/>\}/);
  const launcher = read("components/assistant/AssistantLauncher.tsx");
  assert.match(launcher, /if \(!assistant\) return null;/);
  assert.match(launcher, /fixed right-4 bottom-4/);
  // The route card sits above the button; the map credits move bottom-left.
  assert.match(read("components/layout/MapShell.tsx"), /lg:bottom-24/);
  assert.match(read("components/map/RouteMap.tsx"), /<AttributionControl position="bottomleft" \/>/);
  // The key is read on the server only.
  assert.doesNotMatch(launcher, /OLLAMA/);
  assert.doesNotMatch(read("components/assistant/AssistantCards.tsx"), /OLLAMA/);
});

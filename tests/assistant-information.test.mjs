import assert from "node:assert/strict";
import test from "node:test";

import { load } from "./support/load.mjs";

const features = { weather: true, liveTraffic: true };
const { runTool } = load("lib/assistant/tools.ts", {
  "@/lib/env": { getServerFeatures: () => features },
});
const HOME = { label: "Home", place: { label: "221B Private Street, Dhaka", lat: 23.75, lng: 90.38 } };
const LONDON = { label: "London, England, United Kingdom", lat: 51.5072, lng: -0.1276 };
const LA = { label: "Los Angeles, California, United States", lat: 34.0522, lng: -118.2437 };
const READING = {
  kind: "current", forecastFor: null, observedAt: "2026-11-16T00:10:00Z",
  conditionDescription: "broken clouds", temperatureCelsius: 14, feelsLikeCelsius: 13,
  humidityPercent: 76, windKmh: 6, precipitationChancePercent: null,
  precipitationMmPerHour: 0, visibilityMeters: 10_000,
};

function context(information = {}, searchPlaces = async () => ({ ok: true, results: [] }), replyLanguage) {
  const events = [];
  return {
    events,
    run: async (name, args) => JSON.parse((await runTool({ name, arguments: args }, {
      country: "BD",
      now: new Date("2026-11-16T00:30:00Z"),
      defaultPassengers: 2,
      priority: "time",
      savedPlaces: [HOME],
      replyLanguage,
      state: { resolvedPlaces: {}, currentTrip: null },
      emit: (event) => events.push(event),
      deps: {
        searchPlaces,
        planRoutes: () => assert.fail("An information request must not create a trip"),
        getFares: () => assert.fail("An information request must not price a trip"),
        information: { account: { name: "Private Name", email: "private@example.com", emailVerified: true }, ...information },
      },
    })).content),
  };
}

test("profile identity and saved addresses are shown to the user without entering model results", async () => {
  const { run, events } = context();
  const account = await run("get_account", { section: "profile", field: "email" });
  assert.deepEqual(account, { status: "ok", fieldsShownInCard: ["Email"], emailVerified: true });
  assert.deepEqual(events[0].card.fields, [{ label: "Email", value: "private@example.com" }]);

  const home = await run("get_account", { section: "saved_places", label: "my house" });
  assert.deepEqual(home.savedPlaceLabelsShownInCard, ["Home"]);
  assert.deepEqual(events[1].card.fields, [{ label: "Home", value: HOME.place.label }]);
  assert.doesNotMatch(JSON.stringify([account, home]), /Private Name|221B|private@example\.com/);
  assert.deepEqual((await run("get_account", { section: "saved_places", label: "work" })).savedPlaceLabelsShownInCard, []);
  assert.equal(events.length, 2);

  const prefs = await run("get_account", { section: "profile", field: "preferences" });
  assert.equal(prefs.defaultPassengers, 2);
  assert.equal(prefs.travelPriority, "time");
});

test("account prompts distinguish saved itineraries, past plans, route searches, reminders and notifications", async () => {
  const date = "2026-11-16T00:10:00Z";
  const planned = {
    originLabel: HOME.place.label, destinationLabel: "Gulshan", country: "BD", timeZone: "Asia/Dhaka",
    tripDate: date, vehicleDisplayName: "UberX", fareLow: 180, fareHigh: 220,
  };
  const readHistory = [];
  const { run, events } = context({
    savedTrips: async () => [
      { name: "Daily commute", origin: HOME.place, destination: { label: "Gulshan" }, passengerCount: 2, stops: [] },
      { name: "Airport pickup", origin: HOME.place, destination: { label: "Airport" }, passengerCount: 1, stops: [] },
    ],
    history: async (range) => {
      readHistory.push(range);
      return { summary: { count: 1 }, trips: [planned], truncated: false };
    },
    recentSearches: async () => ({
      lastSevenDays: [{ ...planned, createdAt: date, distanceKm: 7, durationMin: 20 }],
      lastSevenDaysTruncated: false,
    }),
    reminders: async () => [
      { kind: "trip", enabled: true, leadMinutes: 15, nextDepartureAt: date, weekly: false, weatherNote: true },
      { kind: "trip", enabled: true, leadMinutes: 30, completedAt: date },
    ],
    notifications: async () => ({
      alerts: [{ title: "Departure soon", message: "Your scheduled trip is coming up.", weatherNote: "Rain expected." }],
      unreadCount: 1, hasMore: false,
    }),
  });

  const saved = await run("get_account", { section: "saved_trips", label: "commute" });
  assert.equal(saved.count, 1);
  assert.equal(saved.trips[0].name, "Daily commute");
  assert.equal(saved.trips[0].origin, "Home");
  assert.equal((await run("get_account", { section: "trip_history", from: "2026-11-20", to: "2026-11-16" })).status, "error");
  assert.deepEqual(readHistory, []);
  const history = await run("get_account", { section: "trip_history", from: "2026-11-01", to: "2026-11-16" });
  assert.deepEqual(readHistory, [{ from: "2026-11-01", to: "2026-11-16" }]);
  assert.equal(history.trips[0].vehicle, "UberX");
  assert.match(history.trips[0].fare, /180.*220/);
  const searches = await run("get_account", { section: "recent_searches" });
  assert.equal(searches.searches[0].estimatedMinutes, 20);
  assert.equal("fare" in searches.searches[0], false);
  const reminders = await run("get_account", { section: "reminders" });
  assert.equal(reminders.count, 1);
  assert.equal(reminders.reminders[0].minutesBeforeDeparture, 15);
  const notifications = await run("get_account", { section: "notifications" });
  assert.equal(notifications.unreadCount, 1);
  assert.equal(events.at(-1).card.fields[0].value, "Your scheduled trip is coming up. Rain expected.");
  assert.doesNotMatch(JSON.stringify({ saved, history, searches, notifications }), /221B Private Street|Rain expected/);
});

test("weather can resolve a saved place or a location in another country", async () => {
  const calls = [];
  const { run, events } = context(
    { currentWeather: async (point) => { calls.push(point.label); return READING; } },
    async (query, country) => {
      calls.push([query, country]);
      return { ok: true, results: country === "UK" ? [LONDON] : [] };
    },
    "bn",
  );

  const home = await run("get_weather", { place: "home" });
  assert.equal(home.location, "Home");
  assert.equal(home.reading.humidityPercent, 76);
  assert.equal(home.shownInCard, true);
  assert.deepEqual(events.find(({ type }) => type === "card").card, {
    kind: "weather", location: "Home", timeZone: "Asia/Dhaka", language: "bn",
    map: { country: "BD", lat: HOME.place.lat, lng: HOME.place.lng },
    reading: {
      kind: "current", at: READING.observedAt, conditions: "broken clouds", temperatureCelsius: 14,
      feelsLikeCelsius: 13, humidityPercent: 76, windKmh: 6, precipitationChancePercent: null,
      precipitationMmPerHour: 0, visibilityMeters: 10_000,
    },
  });
  assert.doesNotMatch(JSON.stringify(home), /221B/);
  assert.match((await run("get_weather", { place: "work" })).message, /no saved "work"/i);
  const london = await run("get_weather", { place: "London", country: "UK" });
  assert.equal(london.country, "United Kingdom");
  assert.equal(london.reading.kind, "current");
  assert.deepEqual(calls, [HOME.place.label, ["London", "UK"], LONDON.label]);
});

test("ambiguous weather locations are offered as choices before reading weather", async () => {
  const places = [
    { label: "Springfield, Massachusetts, United States", lat: 42.1, lng: -72.58, importance: 0.5 },
    { label: "Springfield, Illinois, United States", lat: 39.8, lng: -89.64, importance: 0.49 },
  ];
  const { run, events } = context(
    { currentWeather: () => assert.fail("An ambiguous place must be chosen first") },
    async () => ({ ok: true, results: places }),
  );
  assert.equal((await run("get_weather", { place: "Springfield", country: "US" })).status, "needs_user_choice");
  assert.deepEqual(events[0].card, {
    kind: "question", question: 'Which "Springfield" do you mean?', options: places.map((place) => place.label),
  });
});

test("relative forecasts use the target's local day and timed forecasts preserve the requested time", async () => {
  const calls = [];
  const forecast = { ...READING, kind: "forecast", forecastFor: "2026-11-16T17:00:00Z", precipitationChancePercent: 65 };
  const laterForecast = { ...forecast, forecastFor: "2026-11-16T20:00:00Z", precipitationChancePercent: 30 };
  const { run, events } = context({
    periodForecast: async (_, start, end) => {
      calls.push([start.toISOString(), end.toISOString()]);
      return [forecast, laterForecast];
    },
    timedForecast: async (_, at) => { calls.push(at.toISOString()); return forecast; },
  }, async (_, country) => ({ ok: true, results: country === "US" ? [LA] : [] }));

  const day = await run("get_weather", { place: "Los Angeles", when: "tomorrow" });
  assert.equal(day.localDate, "2026-11-16");
  assert.equal(day.timeZone, "America/Los_Angeles");
  assert.equal(day.readings[0].precipitationChancePercent, 65);
  const dayCard = events.find(({ type }) => type === "card").card;
  assert.equal(dayCard.reading.at, forecast.forecastFor);
  assert.equal(dayCard.followingReadings[0].at, laterForecast.forecastFor);
  assert.deepEqual(dayCard.map, { country: "US", lat: LA.lat, lng: LA.lng });
  assert.deepEqual(calls[0], ["2026-11-16T08:00:00.000Z", "2026-11-17T08:00:00.000Z"]);

  const timed = await run("get_weather", { place: "Los Angeles", country: "US", when: "tomorrowT09:00" });
  assert.equal(calls[1], "2026-11-16T17:00:00.000Z");
  assert.match(timed.reading.time, /9:00/);
  const card = events.findLast(({ type }) => type === "card").card;
  assert.equal(card.language, "en");
  assert.equal(card.timeZone, "America/Los_Angeles");
  assert.equal(card.reading.kind, "forecast");
  assert.equal(card.reading.at, forecast.forecastFor);
  assert.equal(card.reading.precipitationChancePercent, 65);
  assert.match((await run("get_weather", { place: "Los Angeles", country: "US", when: "2026-11-30" })).message, /five days/);
  assert.equal(calls.length, 2);
});

function routeReading(departureTime, timeZone = "Europe/London") {
  return {
    departureTime, timeZone,
    checkedAt: Date.parse("2026-11-16T00:30:00Z"),
    totals: { congestionLevel: "moderate", distanceMeters: 6000, durationInTrafficSec: 900, baselineDurationSec: 600 },
  };
}

test("scheduled updates choose from upcoming owned trips, distinguish saved readings, and avoid extra live lookups", async () => {
  const trip = {
    id: "owned-trip", routeId: "stored-route", country: "US", timeZone: "America/Los_Angeles",
    originLabel: "Downtown, Los Angeles", destinationLabel: "Hollywood, Los Angeles",
    scheduledAt: "2026-11-16T17:00:00Z", estimatedArrivalAt: null, stops: [], passengerCount: 1, durationMin: 20,
    vehicle: null, weather: { kind: "forecast", temperatureCelsius: 10, severityBand: "low" }, traffic: null,
  };
  const calls = [];
  const { run, events } = context({
    scheduledTrips: async () => [trip, { ...trip, id: "other-trip", scheduledAt: "2026-11-16T20:00:00Z" }],
    tripConditions: async (...args) => {
      calls.push(args);
      return {
        weather: { ...READING, kind: "forecast", forecastFor: trip.scheduledAt },
        traffic: routeReading(trip.scheduledAt, trip.timeZone),
      };
    },
  });

  const list = await run("get_scheduled_trips", { date: "tomorrow", conditions: "both" });
  assert.equal(list.count, 2);
  assert.match(list.updateMessage, /which destination/);
  assert.deepEqual(calls, []);
  assert.equal(events[0].card.kind, "question");
  assert.match(events[0].card.options[0], /Hollywood.*9:00/);
  assert.match(events[0].card.options[1], /Hollywood.*12:00/);
  const updated = await run("get_scheduled_trips", { date: "tomorrow", departure_time: "09:00", destination: "Hollywood", conditions: "both" });
  assert.deepEqual(calls, [["owned-trip", "stored-route", "both"]]);
  assert.equal(updated.trips[0].weatherWhenSaved.temperatureCelsius, 10);
  assert.equal(updated.updates.weather.temperatureCelsius, 14);
  assert.equal(updated.updates.traffic.mode, "departure_estimate");
  assert.equal(updated.updates.traffic.delayMinutes, 5);
  assert.doesNotMatch(JSON.stringify(updated), /owned-trip|stored-route/);
});

test("traffic reports nearby segments and scheduled route estimates without implying BD live coverage", async () => {
  const calls = [];
  const { run } = context({
    roadTraffic: async (point, country) => {
      calls.push([country, point.label]);
      return { currentSpeedKmh: 30, freeFlowSpeedKmh: 50, roadClosed: false, checkedAt: Date.parse(READING.observedAt) };
    },
    routeTraffic: async (_, departure, country) => {
      calls.push([country, departure]);
      return routeReading(departure.scheduledAt);
    },
  }, async (query) => ({ ok: true, results: [query === "London" ? LONDON : { ...LONDON, label: "Greenwich, London", lng: 0.0 }] }));

  assert.match((await run("get_traffic", { place: "Dhaka", country: "BD" })).message, /Bangladesh/);
  assert.deepEqual(calls, []);
  const point = await run("get_traffic", { place: "London", country: "UK" });
  assert.equal(point.scope, "one nearby road segment");
  assert.equal(point.traffic.currentSpeedKmh, 30);
  assert.match((await run("get_traffic", { place: "London", country: "UK", leave_at: "tomorrowT09:00" })).message, /current traffic/);

  const trip = await run("get_traffic", { origin: "London", destination: "Greenwich", country: "UK", leave_at: "tomorrowT09:00" });
  assert.equal(trip.traffic.mode, "departure_estimate");
  assert.deepEqual(calls, [["UK", LONDON.label], ["UK", { mode: "scheduled", scheduledAt: "2026-11-17T09:00:00.000Z" }]]);
});

test("unavailable traffic and weather use a readable error without an invented map result", async () => {
  const lookupUnavailable = async () => { throw new Error("fixture unavailable"); };
  const { run, events } = context(
    { currentWeather: lookupUnavailable, routeTraffic: lookupUnavailable },
    async (query) => ({ ok: true, results: [query === "London" ? LONDON : { ...LONDON, label: "Greenwich", lng: 0.0 }] }),
  );
  const traffic = await run("get_traffic", { origin: "London", destination: "Greenwich", country: "UK", presentation: "overview" });
  const weather = await run("get_weather", { place: "London", country: "UK", presentation: "overview" });
  assert.equal(traffic.status, "error");
  assert.match(traffic.message, /traffic data is unavailable/i);
  assert.equal(weather.status, "error");
  assert.match(weather.message, /weather/i);
  assert.equal(events.some(({ type }) => type === "card"), false);
});

test("account readers and a selected trip lookup use only the authenticated owner's id", async () => {
  const calls = [];
  const track = (name, result) => async (...args) => { calls.push([name, ...args]); return result; };
  const { createInformationSources } = load("lib/assistant/information-data.ts", {
    "@/lib/alerts": { listAlerts: track("alerts", {}) },
    "@/lib/reminders": { listReminders: track("reminders", []) },
    "@/lib/saved-trips": { listSavedTrips: track("saved", []) },
    "@/lib/trip-history": {
      getScheduledTrips: track("scheduled", []), getTripHistoryPage: track("history", {}), getTripHistoryActivityData: track("searches", {}),
    },
    "@/lib/fare-trip-context": { loadFareTripContext: track("trip", { ok: false }) },
  });
  const sources = createInformationSources({ id: "signed-in", name: "Private", email: "private@example.com" }, new AbortController().signal);
  await sources.scheduledTrips();
  await sources.savedTrips("UK");
  await sources.history({ from: "2026-11-16" });
  await sources.recentSearches(new Date("2026-11-16T00:00:00Z"));
  await sources.notifications();
  await sources.reminders(new Date("2026-11-16T00:00:00Z"));
  assert.equal(await sources.tripConditions("some-trip", "some-route", "both"), null);
  assert.deepEqual(calls.map(([name, owner]) => [name, owner]), [
    ["scheduled", "signed-in"], ["saved", "signed-in"], ["history", "signed-in"],
    ["searches", "signed-in"], ["alerts", "signed-in"], ["reminders", "signed-in"], ["trip", "signed-in"],
  ]);
  assert.deepEqual(calls.find(([name]) => name === "reminders").at(-1), { cleanup: false });
  assert.equal("id" in sources.account, false);
});
